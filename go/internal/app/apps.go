package app

import (
	"encoding/json"
	"net/http"
	"regexp"
	"time"

	"rd/internal/core"
)

const maxActiveKeys = 2

// A host, optionally with a port or a leading wildcard: example.com, *.example.com, localhost:4000
var domainRe = regexp.MustCompile(`(?i)^(\*\.)?[a-z0-9.-]+(:\d{1,5})?$`)

func (a *App) routesApps(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/apps", a.agent(200, a.listApps))
	mux.HandleFunc("POST /v1/apps", a.agent(201, a.createApp))
	mux.HandleFunc("PATCH /v1/apps/{id}", a.agent(200, a.updateApp))
	mux.HandleFunc("POST /v1/apps/{id}/keys", a.agent(201, a.createKey))
	mux.HandleFunc("DELETE /v1/apps/{id}/keys/{kid}", a.agent(200, a.revokeKey))
}

func domainsField(in *core.In, required bool) ([]string, bool) {
	if !in.Has("allowedDomains") {
		if required {
			return []string{}, true
		}
		return nil, false
	}
	list, ok := in.Raw("allowedDomains").([]any)
	if !ok {
		in.Fail("allowedDomains", "Expected array")
		return nil, false
	}
	if len(list) > 50 {
		in.Fail("allowedDomains", "Array must contain at most 50 element(s)")
	}
	out := []string{}
	for _, v := range list {
		s, ok := v.(string)
		if !ok || !domainRe.MatchString(s) {
			in.Fail("allowedDomains", "must be a host such as example.com or *.example.com")
			continue
		}
		out = append(out, s)
	}
	return out, true
}

func (a *App) createApp(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	name := in.Str("name", core.StrOpt{Required: true, Min: 1, Max: 200})
	platform := in.Str("platform", core.StrOpt{Enum: []string{"web", "ios", "android"}, Default: core.Ptr("web")})
	domains, _ := domainsField(in, true)
	req := in.Bool("requireIdentity", false)
	if err := in.Err(); err != nil {
		return nil, err
	}
	requireIdentity := req != nil && *req
	ip := a.ip(r)
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		appID := core.UUIDv7()
		// New chats from a driver app start in the Quality group (else Captain), others in Customer, when those groups exist.
		if _, err := tx.Exec(`insert into apps (id, workspace_id, name, platform, widget_key, allowed_domains, require_identity, default_group_id)
		  values ($1, $2, $3, $4, $5, $6, $7, (select id from chat_groups where lower(name) = any(case when $3 ~* '(captain|driver|كابتن|سائق)' then array['quality group', 'captain'] else array['customer'] end)
		    order by lower(name) = 'captain' limit 1))`,
			appID, ag.WorkspaceID, *name, *platform, core.RandomToken("wk_", 16), domains, requireIdentity); err != nil {
			return err
		}
		if err := audit(tx, AuditEntry{WorkspaceID: ag.WorkspaceID, ActorUserID: ag.UserID, Action: "app.created", TargetType: "app", TargetID: appID, IP: ip}); err != nil {
			return err
		}
		key, err := a.insertKey(tx, ag, appID, ip)
		if err != nil {
			return err
		}
		app, err := getApp(tx, appID)
		if err != nil {
			return err
		}
		out = map[string]any{"app": app, "signingKey": key}
		return nil
	})
	return out, err
}

func (a *App) listApps(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	out := []map[string]any{}
	err := a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		rows, err := tx.Query(`select id::text from apps order by created_at`)
		if err != nil {
			return err
		}
		ids, err := collectStrings(rows)
		if err != nil {
			return err
		}
		for _, id := range ids {
			app, err := getApp(tx, id)
			if err != nil {
				return err
			}
			out = append(out, app)
		}
		return nil
	})
	return out, err
}

func (a *App) updateApp(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	name := in.Str("name", core.StrOpt{Min: 1, Max: 200})
	domains, hasDomains := domainsField(in, false)
	req := in.Bool("requireIdentity", false)
	if err := in.Err(); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	patch := map[string]any{}
	if name != nil {
		patch["name"] = *name
	}
	var domainsArg any
	if hasDomains {
		patch["allowedDomains"] = domains
		domainsArg = domains
	}
	if req != nil {
		patch["requireIdentity"] = *req
	}
	ip := a.ip(r)
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		tag, err := tx.Exec(`update apps set name = coalesce($2, name), allowed_domains = coalesce($3::text[], allowed_domains),
		    require_identity = coalesce($4, require_identity), updated_at = now() where id = $1`, id, name, domainsArg, req)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return core.Fail(404, "not_found")
		}
		if err := audit(tx, AuditEntry{WorkspaceID: ag.WorkspaceID, ActorUserID: ag.UserID, Action: "app.updated", TargetType: "app", TargetID: id, IP: ip, Data: patch}); err != nil {
			return err
		}
		out, err = getApp(tx, id)
		return err
	})
	return out, err
}

func (a *App) createKey(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	ip := a.ip(r)
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		// Lock the app row so two concurrent rotations cannot exceed the limit.
		var one string
		err := tx.QueryRow(`select id::text from apps where id = $1 for update`, id).Scan(&one)
		if core.NoRows(err) {
			return core.Fail(404, "not_found")
		}
		if err != nil {
			return err
		}
		var n int
		if err := tx.QueryRow(`select count(*)::int from app_signing_keys where app_id = $1 and revoked_at is null`, id).Scan(&n); err != nil {
			return err
		}
		if n >= maxActiveKeys {
			return core.Fail(409, "too_many_active_keys")
		}
		out, err = a.insertKey(tx, ag, id, ip)
		return err
	})
	return out, err
}

// revokeKey also ends every widget session the key started.
func (a *App) revokeKey(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	kid := r.PathValue("kid")
	ip := a.ip(r)
	var sessions []string
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		var keyID string
		err := tx.QueryRow(`update app_signing_keys set revoked_at = now() where app_id = $1 and kid = $2 and revoked_at is null returning id::text`, id, kid).Scan(&keyID)
		if core.NoRows(err) {
			return core.Fail(404, "not_found")
		}
		if err != nil {
			return err
		}
		rows, err := tx.Query(`update widget_sessions set revoked_at = now() where signing_key_id = $1 and revoked_at is null returning id::text`, keyID)
		if err != nil {
			return err
		}
		if sessions, err = collectStrings(rows); err != nil {
			return err
		}
		tx.After(func() { a.disconnectSessions(sessions) })
		return audit(tx, AuditEntry{WorkspaceID: ag.WorkspaceID, ActorUserID: ag.UserID, Action: "app.key_revoked", TargetType: "app", TargetID: id, IP: ip,
			Data: map[string]any{"kid": kid, "sessionsRevoked": len(sessions)}})
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"revoked": kid, "sessionsRevoked": len(sessions)}, nil
}

func (a *App) insertKey(tx *core.Tx, ag *Agent, appID, ip string) (map[string]any, error) {
	kid := core.RandomToken("kid_", 9)
	secret := core.RandomToken("sk_live_", 32)
	enc, err := core.EncryptSecret(a.Cfg.SecretEncryptionKey, secret)
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(`insert into app_signing_keys (id, workspace_id, app_id, kid, secret_enc, created_by) values ($1, $2, $3, $4, $5, $6)`,
		core.UUIDv7(), ag.WorkspaceID, appID, kid, enc, ag.UserID); err != nil {
		return nil, err
	}
	if err := audit(tx, AuditEntry{WorkspaceID: ag.WorkspaceID, ActorUserID: ag.UserID, Action: "app.key_created", TargetType: "app", TargetID: appID, IP: ip,
		Data: map[string]any{"kid": kid}}); err != nil {
		return nil, err
	}
	// The secret is shown once and never again.
	return map[string]any{"kid": kid, "secret": secret}, nil
}

func getApp(tx *core.Tx, appID string) (map[string]any, error) {
	var id, name, platform, key string
	var domains []string
	var req bool
	var created time.Time
	err := tx.QueryRow(`select id::text, name, platform::text, widget_key, allowed_domains, require_identity, created_at from apps where id = $1`, appID).
		Scan(&id, &name, &platform, &key, &domains, &req, &created)
	if core.NoRows(err) {
		return nil, core.Fail(404, "not_found")
	}
	if err != nil {
		return nil, err
	}
	keys, err := core.Rows(tx, `select kid, created_at, last_used_at, revoked_at from app_signing_keys where app_id = $1 order by created_at`, appID)
	if err != nil {
		return nil, err
	}
	if domains == nil {
		domains = []string{}
	}
	return map[string]any{"id": id, "name": name, "platform": platform, "widgetKey": key, "allowedDomains": domains,
		"requireIdentity": req, "createdAt": core.JSTime(created), "keys": keys}, nil
}

// ------------------------------------------------------------------ customers

func (a *App) routesCustomers(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/customers/{id}", a.agent(200, a.getCustomer))
	mux.HandleFunc("PATCH /v1/customers/{id}", a.agent(200, a.updateCustomer))
}

const customerCols = `id, kind::text as kind, external_id, name, email, attributes, last_seen_at, created_at`

func toCustomer(c map[string]any) map[string]any {
	return map[string]any{"id": c["id"], "kind": c["kind"], "externalId": c["external_id"], "name": c["name"], "email": c["email"],
		"attributes": c["attributes"], "lastSeenAt": c["last_seen_at"], "createdAt": c["created_at"]}
}

func (a *App) getCustomer(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	var out any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		c, err := core.Row(tx, `select `+customerCols+` from customers where id = $1`, id)
		if err != nil {
			return err
		}
		if c == nil {
			return core.Fail(404, "not_found")
		}
		out = toCustomer(c)
		return nil
	})
	return out, err
}

var phoneRe = regexp.MustCompile(`^\+?[0-9 ()-]{4,30}$`)

// updateCustomer: name, email, phone and properties. Properties are merged; one set to null is removed.
func (a *App) updateCustomer(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	name := in.Str("name", core.StrOpt{Trim: true, Max: 200, Nullable: true})
	email := in.Str("email", core.StrOpt{Trim: true, Email: true, Max: 320, Nullable: true})
	phone := in.Str("phone", core.StrOpt{Trim: true, Pattern: phoneRe, PatMsg: "phone number", Nullable: true})
	props := map[string]any{}
	if in.Has("attributes") {
		attrs, ok := in.Raw("attributes").(map[string]any)
		if !ok {
			in.Fail("attributes", "Expected object")
		}
		for k, v := range attrs {
			if len([]rune(k)) > 50 {
				in.Fail("attributes."+k, "String must contain at most 50 character(s)")
				continue
			}
			switch x := v.(type) {
			case string:
				if len([]rune(x)) > 500 {
					in.Fail("attributes."+k, "String must contain at most 500 character(s)")
				}
			case json.Number, bool, nil:
			default:
				in.Fail("attributes."+k, "Invalid input")
			}
			props[k] = v
		}
	}
	if err := in.Err(); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	if in.Has("phone") {
		if phone == nil {
			props["phone"] = nil
		} else {
			props["phone"] = *phone
		}
	}
	removed := []string{}
	set := map[string]any{}
	for k, v := range props {
		if v == nil {
			removed = append(removed, k)
		} else {
			set[k] = v
		}
	}
	setJSON, _ := json.Marshal(set)
	if len(setJSON) > 8192 {
		return nil, core.Fail(400, "attributes_too_large")
	}
	fields := []string{}
	for _, k := range []string{"name", "email", "phone", "attributes"} {
		if in.Has(k) {
			fields = append(fields, k)
		}
	}
	ip := a.ip(r)
	var out any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		c, err := core.Row(tx, `update customers set
		    name = case when $2 then $3 else name end,
		    email = case when $4 then $5 else email end,
		    attributes = (attributes || $6::jsonb) - $7::text[],
		    updated_at = now()
		  where id = $1 returning `+customerCols, id, in.Has("name"), name, in.Has("email"), email, string(setJSON), removed)
		if err != nil {
			return err
		}
		if c == nil {
			return core.Fail(404, "not_found")
		}
		if err := audit(tx, AuditEntry{WorkspaceID: ag.WorkspaceID, ActorUserID: ag.UserID, Action: "customer.updated", TargetType: "customer", TargetID: id, IP: ip,
			Data: map[string]any{"fields": fields}}); err != nil {
			return err
		}
		out = toCustomer(c)
		return nil
	})
	return out, err
}
