package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"rd/internal/core"
)

const (
	maxTokenLifetime = 600
	maxClockSkew     = 60
	maxAttrsBytes    = 4096
	// New guests with no guest token can only be told apart by address, so they
	// keep the Node limit; identified drivers are limited per identity instead.
	guestIPSessionsPerMinute = 30
)

// WidgetCtx is a resolved widget session.
type WidgetCtx struct {
	SessionID, WorkspaceID, AppID, CustomerID string
}

// SessionRequest is POST /v1/widget/session.
type SessionRequest struct {
	WidgetKey     string
	IdentityToken string
	GuestToken    string
	Context       map[string]string
	Profile       struct{ Name, Email, Username *string }
	Origin        string
	IP            string
	UserAgent     string
}

type appLookup struct {
	WorkspaceID, AppID, Platform string
	AllowedDomains               []string
	RequireIdentity              bool
}

type verifiedIdentity struct {
	KeyID, Sub  string
	Name, Email *string
	Attrs       map[string]any
}

// checkFailed is audited with its detail; the widget sees only the code.
type checkFailed struct {
	status       int
	code, detail string
}

func (e *checkFailed) Error() string { return e.code }

func (a *App) lookupApp(ctx context.Context, widgetKey string) (*appLookup, error) {
	var app appLookup
	err := a.DB.App.QueryRow(ctx, `select workspace_id::text, app_id::text, platform::text, allowed_domains, require_identity
	  from lookup_app_by_widget_key($1)`, widgetKey).Scan(&app.WorkspaceID, &app.AppID, &app.Platform, &app.AllowedDomains, &app.RequireIdentity)
	if core.NoRows(err) {
		return nil, nil
	}
	return &app, err
}

// CreateSession implements the identity token flow: the host app's backend
// signs a short-lived HS256 JWT; only that signature decides who the customer is.
func (a *App) CreateSession(ctx context.Context, req *SessionRequest) (map[string]any, error) {
	app, err := a.lookupApp(ctx, req.WidgetKey)
	if err != nil {
		return nil, err
	}
	if app == nil {
		return nil, core.Fail(404, "app_not_found")
	}
	out, err := a.createSession(ctx, app, req)
	var cf *checkFailed
	if errors.As(err, &cf) {
		aerr := a.DB.Tenant(ctx, app.WorkspaceID, func(tx *core.Tx) error {
			return audit(tx, AuditEntry{WorkspaceID: app.WorkspaceID, Action: "widget.session_rejected", TargetType: "app", TargetID: app.AppID,
				IP: req.IP, Data: map[string]any{"code": cf.code, "detail": cf.detail}})
		})
		if aerr != nil {
			log.Printf("could not audit rejection: %v", aerr)
		}
		return nil, core.Fail(cf.status, cf.code)
	}
	return out, err
}

func (a *App) createSession(ctx context.Context, app *appLookup, req *SessionRequest) (map[string]any, error) {
	// Origin (web only; mobile apps send none).
	if app.Platform == "web" && !originAllowed(req.Origin, app.AllowedDomains) {
		o := req.Origin
		if o == "" {
			o = "(none)"
		}
		return nil, &checkFailed{403, "origin_not_allowed", "origin " + o}
	}
	// Rate limits. The address gets a high ceiling (carrier NAT puts many drivers
	// behind one); the app has a configurable cap.
	minute := time.Now().Unix() / 60
	byIP, err := a.Store.Incr(ctx, fmt.Sprintf("rl:ip:%s:%d", req.IP, minute), 70*time.Second)
	if err != nil {
		return nil, err
	}
	byApp, err := a.Store.Incr(ctx, fmt.Sprintf("rl:app:%s:%d", app.AppID, minute), 70*time.Second)
	if err != nil {
		return nil, err
	}
	if byIP > a.Cfg.IPSessionsPerMinute || byApp > a.Cfg.AppSessionsPerMinute {
		return nil, &checkFailed{429, "rate_limited", fmt.Sprintf("ip=%d app=%d", byIP, byApp)}
	}

	var identity *verifiedIdentity
	if req.IdentityToken != "" {
		identity, err = a.verifyIdentityToken(ctx, app, req.WidgetKey, req.IdentityToken)
		if err != nil {
			return nil, err
		}
		// Per driver: the verified sub, per app.
		n, err := a.Store.Incr(ctx, fmt.Sprintf("rl:sub:%s:%s:%d", app.AppID, core.SHA256(identity.Sub), minute), 70*time.Second)
		if err != nil {
			return nil, err
		}
		if n > a.Cfg.SubSessionsPerMinute {
			return nil, &checkFailed{429, "rate_limited", fmt.Sprintf("sub=%d", n)}
		}
	} else if app.RequireIdentity {
		return nil, &checkFailed{401, "identity_required", "no identity token"}
	} else {
		key := fmt.Sprintf("rl:guestip:%s:%d", req.IP, minute)
		limit := int64(guestIPSessionsPerMinute)
		if req.GuestToken != "" {
			key = fmt.Sprintf("rl:guest:%s:%d", core.SHA256(req.GuestToken), minute)
			limit = a.Cfg.SubSessionsPerMinute
		}
		n, err := a.Store.Incr(ctx, key, 70*time.Second)
		if err != nil {
			return nil, err
		}
		if n > limit {
			return nil, &checkFailed{429, "rate_limited", fmt.Sprintf("guest=%d", n)}
		}
	}

	var out map[string]any
	err = a.DB.Tenant(ctx, app.WorkspaceID, func(tx *core.Tx) (err error) {
		out, err = a.openSession(tx, app, identity, req)
		return
	})
	return out, err
}

func (a *App) verifyIdentityToken(ctx context.Context, app *appLookup, widgetKey, token string) (*verifiedIdentity, error) {
	invalid := func(detail string) error { return &checkFailed{401, "token_invalid", detail} }
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, invalid("not a JWT")
	}
	var header struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}
	hb, err := jwt.NewParser().DecodeSegment(parts[0])
	if err != nil || json.Unmarshal(hb, &header) != nil {
		return nil, invalid("not a JWT")
	}
	if header.Alg != "HS256" {
		return nil, invalid("alg " + header.Alg)
	}
	if header.Kid == "" {
		return nil, invalid("missing kid")
	}
	var keyID string
	var secretEnc []byte
	err = a.DB.Tenant(ctx, app.WorkspaceID, func(tx *core.Tx) error {
		return tx.QueryRow(`select id::text, secret_enc from app_signing_keys where kid = $1 and app_id = $2 and revoked_at is null`,
			header.Kid, app.AppID).Scan(&keyID, &secretEnc)
	})
	if core.NoRows(err) {
		return nil, invalid("unknown or revoked kid " + header.Kid)
	}
	if err != nil {
		return nil, err
	}
	secret, err := core.DecryptSecret(a.Cfg.SecretEncryptionKey, secretEnc)
	if err != nil {
		return nil, err
	}
	claims := jwt.MapClaims{}
	_, err = jwt.ParseWithClaims(token, claims, func(*jwt.Token) (any, error) { return []byte(secret), nil },
		jwt.WithValidMethods([]string{"HS256"}), jwt.WithAudience(widgetKey), jwt.WithLeeway(5*time.Second))
	if err != nil {
		if errors.Is(err, jwt.ErrTokenExpired) {
			return nil, &checkFailed{401, "token_expired", "exp passed"}
		}
		return nil, invalid(err.Error())
	}
	now := float64(time.Now().Unix())
	iat, ok1 := claims["iat"].(float64)
	exp, ok2 := claims["exp"].(float64)
	if !ok1 || !ok2 {
		return nil, invalid("iat and exp required")
	}
	if iat > now+maxClockSkew {
		return nil, &checkFailed{401, "token_expired", "iat in the future"}
	}
	if exp-iat > maxTokenLifetime {
		return nil, &checkFailed{401, "token_expired", "lifetime over 10 minutes"}
	}
	sub, _ := claims["sub"].(string)
	if sub == "" || len(sub) > 255 {
		return nil, invalid("bad sub")
	}
	jti, _ := claims["jti"].(string)
	if jti == "" || len(jti) > 200 {
		return nil, invalid("missing jti")
	}
	var attrs map[string]any
	if m, ok := claims["attrs"].(map[string]any); ok {
		attrs = m
		if b, _ := json.Marshal(attrs); len(b) > maxAttrsBytes {
			return nil, invalid("attrs over 4 KB")
		}
	}
	// Replay: each jti works once, until the token would have expired anyway.
	fresh, err := a.Store.Claim(ctx, "jti:"+app.AppID+":"+jti, time.Duration(exp-now+maxClockSkew)*time.Second)
	if err != nil {
		return nil, err
	}
	if !fresh {
		return nil, &checkFailed{401, "token_reused", "jti " + jti}
	}
	id := &verifiedIdentity{KeyID: keyID, Sub: sub, Attrs: attrs}
	if s, ok := claims["name"].(string); ok {
		s = truncate(s, 200)
		id.Name = &s
	}
	if s, ok := claims["email"].(string); ok {
		s = truncate(s, 320)
		id.Email = &s
	}
	return id, nil
}

func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) > n {
		return string(r[:n])
	}
	return s
}

type customerRow struct {
	ID, Kind    string
	Name, Email *string
}

func (a *App) openSession(tx *core.Tx, app *appLookup, identity *verifiedIdentity, req *SessionRequest) (map[string]any, error) {
	var cust customerRow
	var newGuest string
	scan := func(row interface{ Scan(...any) error }) error {
		return row.Scan(&cust.ID, &cust.Kind, &cust.Name, &cust.Email)
	}
	if identity != nil {
		attrs, _ := json.Marshal(orEmpty(identity.Attrs))
		err := scan(tx.QueryRow(`insert into customers (id, workspace_id, kind, external_id, name, email, attributes, first_app_id, last_seen_at)
		  values ($1, $2, 'identified', $3, $4, $5, $6, $7, now())
		  on conflict (workspace_id, external_id) where external_id is not null do update set
		    name = coalesce(excluded.name, customers.name),
		    email = coalesce(excluded.email, customers.email),
		    attributes = customers.attributes || excluded.attributes,
		    last_seen_at = now(), updated_at = now()
		  returning id::text, kind::text, name, email`,
			core.UUIDv7(), app.WorkspaceID, identity.Sub, identity.Name, identity.Email, string(attrs), app.AppID))
		if err != nil {
			return nil, err
		}
		if req.GuestToken != "" {
			if err := a.mergeGuest(tx, app.WorkspaceID, req.GuestToken, cust.ID, req.IP); err != nil {
				return nil, err
			}
		}
	} else {
		found := false
		if req.GuestToken != "" {
			err := scan(tx.QueryRow(`update customers set last_seen_at = now()
			  where guest_token_hash = $1 and kind = 'guest' and merged_into_id is null
			  returning id::text, kind::text, name, email`, core.SHA256(req.GuestToken)))
			if err != nil && !core.NoRows(err) {
				return nil, err
			}
			found = err == nil
		}
		if !found {
			newGuest = core.RandomToken("gt_", 32)
			if err := scan(tx.QueryRow(`insert into customers (id, workspace_id, kind, guest_token_hash, first_app_id, last_seen_at)
			  values ($1, $2, 'guest', $3, $4, now()) returning id::text, kind::text, name, email`,
				core.UUIDv7(), app.WorkspaceID, core.SHA256(newGuest), app.AppID)); err != nil {
				return nil, err
			}
		}
		// The website named its signed-in user. This only labels this browser's own
		// guest; agents see it as not verified. A signed identity token wins.
		p := req.Profile
		if p.Name != nil || p.Email != nil || p.Username != nil {
			extra := map[string]any{}
			if p.Username != nil {
				extra["username"] = *p.Username
			}
			b, _ := json.Marshal(extra)
			if err := scan(tx.QueryRow(`update customers set name = coalesce($2, name), email = coalesce($3, email),
			    attributes = attributes || $4::jsonb, updated_at = now()
			  where id = $1 returning id::text, kind::text, name, email`, cust.ID, p.Name, p.Email, string(b))); err != nil {
				return nil, err
			}
		}
	}
	if len(req.Context) > 0 {
		b, _ := json.Marshal(req.Context)
		if _, err := tx.Exec(`update customers set attributes = attributes || $2::jsonb where id = $1`, cust.ID, string(b)); err != nil {
			return nil, err
		}
	}

	sessionToken := core.RandomToken("ws_", 32)
	var keyID any
	if identity != nil {
		keyID = identity.KeyID
	}
	var ua any
	if req.UserAgent != "" {
		ua = truncate(req.UserAgent, 500)
	}
	var expires time.Time
	if err := tx.QueryRow(`insert into widget_sessions (id, workspace_id, app_id, customer_id, signing_key_id, token_hash, user_agent, ip_address, expires_at)
	  values ($1, $2, $3, $4, $5, $6, $7, $8::inet, now() + make_interval(hours => $9)) returning expires_at`,
		core.UUIDv7(), app.WorkspaceID, app.AppID, cust.ID, keyID, core.SHA256(sessionToken), ua, nilIfEmpty(req.IP), a.Cfg.WidgetSessionHours).Scan(&expires); err != nil {
		return nil, err
	}
	if identity != nil {
		if _, err := tx.Exec(`update app_signing_keys set last_used_at = now() where id = $1`, identity.KeyID); err != nil {
			return nil, err
		}
	}
	out := map[string]any{
		"sessionToken": sessionToken,
		"expiresAt":    core.JSTime(expires),
		"customer":     map[string]any{"id": cust.ID, "kind": cust.Kind, "name": core.S(cust.Name), "email": core.S(cust.Email)},
	}
	if newGuest != "" {
		out["guestToken"] = newGuest
	}
	return out, nil
}

func orEmpty(m map[string]any) map[string]any {
	if m == nil {
		return map[string]any{}
	}
	return m
}

// mergeGuest moves a guest's conversations and tickets to the identified
// customer: only a guest, only once, and only with its token in the same request
// as a valid identity token.
func (a *App) mergeGuest(tx *core.Tx, ws, guestToken, targetID, ip string) error {
	var guestID string
	err := tx.QueryRow(`select id::text from customers where guest_token_hash = $1 and kind = 'guest' and merged_into_id is null for update`,
		core.SHA256(guestToken)).Scan(&guestID)
	if core.NoRows(err) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, q := range []string{
		`update conversations set customer_id = $2, updated_at = now() where customer_id = $1`,
		`update tickets set customer_id = $2, updated_at = now() where customer_id = $1`,
		`update messages set sender_customer_id = $2 where sender_customer_id = $1`,
		`update message_keys set customer_id = $2 where customer_id = $1`,
	} {
		if _, err := tx.Exec(q, guestID, targetID); err != nil {
			return err
		}
	}
	rows, err := tx.Query(`update widget_sessions set revoked_at = now() where customer_id = $1 and revoked_at is null returning id::text`, guestID)
	if err != nil {
		return err
	}
	sessions, err := collectStrings(rows)
	if err != nil {
		return err
	}
	if _, err := tx.Exec(`update customers set merged_into_id = $2, guest_token_hash = null, updated_at = now() where id = $1`, guestID, targetID); err != nil {
		return err
	}
	if err := audit(tx, AuditEntry{WorkspaceID: ws, Action: "customer.merged", TargetType: "customer", TargetID: targetID, IP: ip, Data: map[string]any{"guestId": guestID}}); err != nil {
		return err
	}
	tx.After(func() { a.disconnectSessions(sessions) })
	return nil
}

func (a *App) resolveSession(ctx context.Context, token string) (*WidgetCtx, error) {
	var w WidgetCtx
	err := a.DB.App.QueryRow(ctx, `select session_id::text, workspace_id::text, app_id::text, customer_id::text from lookup_widget_session($1)`,
		core.SHA256(token)).Scan(&w.SessionID, &w.WorkspaceID, &w.AppID, &w.CustomerID)
	if core.NoRows(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &w, nil
}

// originAllowed: "example.com" (exact host, any port), "*.example.com"
// (subdomains only), "localhost:4000" (host and port must both match).
func originAllowed(origin string, allowed []string) bool {
	if origin == "" {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		return false
	}
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	for _, entry := range allowed {
		e := strings.ToLower(entry)
		pattern, wantPort, hasPort := strings.Cut(e, ":")
		if hasPort {
			if _, err := strconv.Atoi(wantPort); err != nil || wantPort != port {
				continue
			}
		}
		if strings.HasPrefix(pattern, "*.") {
			if strings.HasSuffix(host, "."+pattern[2:]) {
				return true
			}
			continue
		}
		if host == pattern {
			return true
		}
	}
	return false
}

func collectStrings(rows interface {
	Next() bool
	Scan(...any) error
	Err() error
	Close()
}) ([]string, error) {
	defer rows.Close()
	var out []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}
