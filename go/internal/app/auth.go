package app

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"time"

	"rd/internal/core"
)

const verifyIssuer = "support-platform/verify-email"

var defaultContactReasons = []string{"Technical problem", "Account or sign-in issue", "General question"}

func addDefaultContactReasons(tx *core.Tx, ws string) error {
	for _, name := range defaultContactReasons {
		if _, err := tx.Exec(`insert into contact_reasons (id, workspace_id, name) values ($1, $2, $3)`, core.UUIDv7(), ws, name); err != nil {
			return err
		}
	}
	// A new workspace also starts with these chat groups, listed in this order.
	for i, name := range []string{"Captain", "Customer", "Quality Group", "Emergency Group", "Payment Group"} {
		if _, err := tx.Exec(`insert into chat_groups (id, workspace_id, name, created_at) values ($1, $2, $3, now() + $4 * interval '1 millisecond')`, core.UUIDv7(), ws, name, i); err != nil {
			return err
		}
	}
	return nil
}

var nonSlug = regexp.MustCompile(`[^a-z0-9]+`)

func slugify(name string) string {
	base := strings.Trim(nonSlug.ReplaceAllString(strings.ToLower(name), "-"), "-")
	if len(base) > 40 {
		base = base[:40]
	}
	if base == "" {
		base = "workspace"
	}
	suffix := strings.ToLower(nonSlug.ReplaceAllString(strings.ToLower(core.RandomToken("", 4)), ""))
	if len(suffix) > 5 {
		suffix = suffix[:5]
	}
	return base + "-" + suffix
}

type membership struct {
	WorkspaceID, Role, Name string
}

func lookupMemberships(tx *core.Tx, userID string) ([]membership, error) {
	rows, err := tx.Query(`select workspace_id::text, role::text, workspace_name from lookup_user_workspaces($1)`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []membership
	for rows.Next() {
		var m membership
		if err := rows.Scan(&m.WorkspaceID, &m.Role, &m.Name); err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func workspacesJSON(ms []membership) []map[string]any {
	out := make([]map[string]any, len(ms))
	for i, m := range ms {
		out[i] = map[string]any{"id": m.WorkspaceID, "name": m.Name, "role": m.Role}
	}
	return out
}

var passwordOpt = core.StrOpt{Required: true, Min: 10, Max: 200}

func (a *App) routesAuth(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/auth/signup", core.Serve(201, a.signup))
	mux.HandleFunc("POST /v1/auth/login", core.Serve(200, a.login))
	mux.HandleFunc("POST /v1/auth/switch-workspace", a.agent(200, a.switchWorkspace))
	mux.HandleFunc("GET /v1/me/workspaces", a.agent(200, a.myWorkspaces))
	mux.HandleFunc("POST /v1/auth/verify-email", core.Serve(200, a.verifyEmail))
	mux.HandleFunc("POST /v1/auth/accept-invite", core.Serve(200, a.acceptInvite))
	mux.HandleFunc("POST /v1/invitations", a.agent(201, a.invite))
	mux.HandleFunc("GET /v1/members", a.agent(200, a.members))
	mux.HandleFunc("DELETE /v1/members/{userId}", a.agent(200, a.removeMember))
	mux.HandleFunc("PATCH /v1/members/{userId}", a.agent(200, a.changeRole))
	mux.HandleFunc("GET /v1/me", a.agent(200, func(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) { return ag, nil }))
	mux.HandleFunc("POST /v1/me/availability", a.agent(200, a.setAvailability))
}

func (a *App) signup(w http.ResponseWriter, r *http.Request) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	email := in.Str("email", core.StrOpt{Required: true, Email: true, Max: 320})
	name := in.Str("name", core.StrOpt{Required: true, Min: 1, Max: 200})
	pw := in.Str("password", passwordOpt)
	wsName := in.Str("workspaceName", core.StrOpt{Required: true, Min: 1, Max: 200})
	if err := in.Err(); err != nil {
		return nil, err
	}
	userID, wsID := core.UUIDv7(), core.UUIDv7()
	hash, err := core.HashPassword(*pw)
	if err != nil {
		return nil, err
	}
	ip := a.ip(r)
	err = a.DB.Tenant(r.Context(), wsID, func(tx *core.Tx) error {
		var one int
		err := tx.QueryRow(`select 1 from users where lower(email) = lower($1)`, *email).Scan(&one)
		if err == nil {
			return core.Fail(409, "email_taken")
		}
		if !core.NoRows(err) {
			return err
		}
		for _, q := range []struct {
			sql  string
			args []any
		}{
			{`insert into users (id, email, name, password_hash) values ($1, $2, $3, $4)`, []any{userID, *email, *name, hash}},
			{`insert into workspaces (id, name, slug) values ($1, $2, $3)`, []any{wsID, *wsName, slugify(*wsName)}},
			{`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'owner')`, []any{wsID, userID}},
			{`insert into workspace_counters (workspace_id) values ($1)`, []any{wsID}},
		} {
			if _, err := tx.Exec(q.sql, q.args...); err != nil {
				if core.IsUniqueViolation(err) {
					return core.Fail(409, "email_taken")
				}
				return err
			}
		}
		if err := addDefaultContactReasons(tx, wsID); err != nil {
			return err
		}
		if err := audit(tx, AuditEntry{WorkspaceID: wsID, ActorUserID: userID, Action: "workspace.created", TargetType: "workspace", TargetID: wsID, IP: ip}); err != nil {
			return err
		}
		to := *email
		tx.After(func() { a.sendVerification(userID, to) })
		return nil
	})
	if err != nil {
		return nil, err
	}
	ag := Agent{UserID: userID, WorkspaceID: wsID, Role: "owner"}
	return map[string]any{"token": a.SignAgentToken(ag), "user": map[string]any{"id": userID, "email": *email, "name": *name}, "workspaceId": wsID, "role": "owner"}, nil
}

func (a *App) login(w http.ResponseWriter, r *http.Request) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	email := in.Str("email", core.StrOpt{Required: true, Email: true})
	pw := in.Str("password", core.StrOpt{Required: true})
	wsID := in.Str("workspaceId", core.StrOpt{UUID: true})
	if err := in.Err(); err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Global(r.Context(), func(tx *core.Tx) error {
		var id, em, name string
		var hash *string
		err := tx.QueryRow(`select id::text, email, name, password_hash from users where lower(email) = lower($1)`, *email).Scan(&id, &em, &name, &hash)
		if err != nil && !core.NoRows(err) {
			return err
		}
		if err != nil || !core.VerifyPassword(*pw, hash) {
			return core.Fail(401, "invalid_credentials")
		}
		ms, err := lookupMemberships(tx, id)
		if err != nil {
			return err
		}
		var chosen *membership
		for i := range ms {
			if wsID == nil || ms[i].WorkspaceID == strings.ToLower(*wsID) {
				chosen = &ms[i]
				break
			}
		}
		if chosen == nil {
			return core.Fail(403, "no_workspace")
		}
		ag := Agent{UserID: id, WorkspaceID: chosen.WorkspaceID, Role: chosen.Role}
		out = map[string]any{"token": a.SignAgentToken(ag), "user": map[string]any{"id": id, "email": em, "name": name},
			"workspaceId": ag.WorkspaceID, "role": ag.Role, "workspaces": workspacesJSON(ms)}
		return nil
	})
	return out, err
}

// switchWorkspace: a new token for another of the person's workspaces, no password.
func (a *App) switchWorkspace(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	wsID := in.Str("workspaceId", core.StrOpt{Required: true, UUID: true})
	if err := in.Err(); err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Global(r.Context(), func(tx *core.Tx) error {
		ms, err := lookupMemberships(tx, ag.UserID)
		if err != nil {
			return err
		}
		var chosen *membership
		for i := range ms {
			if ms[i].WorkspaceID == strings.ToLower(*wsID) {
				chosen = &ms[i]
			}
		}
		if chosen == nil {
			return core.Fail(403, "no_workspace")
		}
		var id, em, name string
		err = tx.QueryRow(`select id::text, email, name from users where id = $1 and deleted_at is null`, ag.UserID).Scan(&id, &em, &name)
		if core.NoRows(err) {
			return core.Fail(401, "unauthorized")
		}
		if err != nil {
			return err
		}
		next := Agent{UserID: id, WorkspaceID: chosen.WorkspaceID, Role: chosen.Role}
		out = map[string]any{"token": a.SignAgentToken(next), "user": map[string]any{"id": id, "email": em, "name": name},
			"workspaceId": next.WorkspaceID, "role": next.Role, "workspaces": workspacesJSON(ms)}
		return nil
	})
	return out, err
}

func (a *App) myWorkspaces(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	out := []map[string]any{}
	err := a.DB.Global(r.Context(), func(tx *core.Tx) error {
		ms, err := lookupMemberships(tx, ag.UserID)
		if err != nil {
			return err
		}
		counts := map[string]int{}
		rows, err := tx.Query(`select workspace_id::text, open_mine from member_open_counts($1)`, ag.UserID)
		if err != nil {
			return err
		}
		for rows.Next() {
			var ws string
			var n int
			if err := rows.Scan(&ws, &n); err != nil {
				rows.Close()
				return err
			}
			counts[ws] = n
		}
		rows.Close()
		for _, m := range ms {
			out = append(out, map[string]any{"id": m.WorkspaceID, "name": m.Name, "role": m.Role,
				"current": m.WorkspaceID == ag.WorkspaceID, "openMine": counts[m.WorkspaceID]})
		}
		return nil
	})
	return out, err
}

func (a *App) sendVerification(userID, email string) {
	tok := core.SignHS256(a.Cfg.AgentJWTSecret, verifyIssuer, userID, 48*time.Hour, nil)
	a.Mail.Send(Mail{To: email, Subject: "Verify your email", Text: "Confirm your email address: " + a.Cfg.PublicURL + "/inbox#verify=" + tok})
}

func (a *App) verifyEmail(w http.ResponseWriter, r *http.Request) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	tok := in.Str("token", core.StrOpt{Required: true})
	if err := in.Err(); err != nil {
		return nil, err
	}
	c, ok := core.VerifyHS256(a.Cfg.AgentJWTSecret, *tok, verifyIssuer)
	sub, _ := c["sub"].(string)
	if !ok || !core.IsUUID(sub) {
		return nil, core.Fail(400, "invalid_token")
	}
	err = a.DB.Global(r.Context(), func(tx *core.Tx) error {
		_, err := tx.Exec(`update users set email_verified_at = coalesce(email_verified_at, now()) where id = $1`, sub)
		return err
	})
	return map[string]any{"verified": true}, err
}

func (a *App) invite(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	email := in.Str("email", core.StrOpt{Required: true, Email: true})
	role := in.Str("role", core.StrOpt{Required: true, Enum: []string{"admin", "agent"}})
	if err := in.Err(); err != nil {
		return nil, err
	}
	tok := core.RandomToken("inv_", 32)
	id := core.UUIDv7()
	inviteURL := a.Cfg.PublicURL + "/inbox#invite=" + tok
	ip := a.ip(r)
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		if _, err := tx.Exec(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at)
		  values ($1, $2, $3, $4, $5, $6, now() + interval '7 days')`, id, ag.WorkspaceID, *email, *role, core.SHA256(tok), ag.UserID); err != nil {
			return err
		}
		to := *email
		tx.After(func() {
			a.Mail.Send(Mail{To: to, Subject: "You are invited to a support workspace", Text: "Join here: " + inviteURL})
		})
		return audit(tx, AuditEntry{WorkspaceID: ag.WorkspaceID, ActorUserID: ag.UserID, Action: "member.invited", TargetType: "invitation", TargetID: id, IP: ip,
			Data: map[string]any{"email": *email, "role": *role}})
	})
	if err != nil {
		return nil, err
	}
	// The inviting admin gets the link once, to send it themselves.
	out := map[string]any{"invitationId": id, "inviteUrl": inviteURL, "expiresInDays": 7}
	if !a.Cfg.IsProd {
		out["devToken"] = tok
	}
	return out, nil
}

func (a *App) acceptInvite(w http.ResponseWriter, r *http.Request) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	tok := in.Str("token", core.StrOpt{Required: true})
	name := in.Str("name", core.StrOpt{Required: true, Min: 1, Max: 200})
	pw := in.Str("password", passwordOpt)
	if err := in.Err(); err != nil {
		return nil, err
	}
	var invID, wsID, email, role string
	err = a.DB.Global(r.Context(), func(tx *core.Tx) error {
		return tx.QueryRow(`select invitation_id::text, workspace_id::text, email, role::text from lookup_invitation($1)`, core.SHA256(*tok)).
			Scan(&invID, &wsID, &email, &role)
	})
	if core.NoRows(err) {
		return nil, core.Fail(400, "invalid_invitation")
	}
	if err != nil {
		return nil, err
	}
	ip := a.ip(r)
	var out map[string]any
	err = a.DB.Tenant(r.Context(), wsID, func(tx *core.Tx) error {
		tag, err := tx.Exec(`update invitations set accepted_at = now() where id = $1 and accepted_at is null`, invID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return core.Fail(400, "invalid_invitation")
		}
		var userID string
		var hash *string
		err = tx.QueryRow(`select id::text, password_hash from users where lower(email) = lower($1)`, email).Scan(&userID, &hash)
		if err == nil {
			if !core.VerifyPassword(*pw, hash) {
				return core.Fail(401, "invalid_credentials")
			}
		} else if core.NoRows(err) {
			userID = core.UUIDv7()
			h, err := core.HashPassword(*pw)
			if err != nil {
				return err
			}
			// The invite link reached this inbox, so the address is verified.
			if _, err := tx.Exec(`insert into users (id, email, name, password_hash, email_verified_at) values ($1, $2, $3, $4, now())`, userID, email, *name, h); err != nil {
				return err
			}
		} else {
			return err
		}
		if _, err := tx.Exec(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, $3)
		  on conflict (workspace_id, user_id) do update set deleted_at = null, role = excluded.role`, wsID, userID, role); err != nil {
			return err
		}
		if err := audit(tx, AuditEntry{WorkspaceID: wsID, ActorUserID: userID, Action: "member.joined", TargetType: "user", TargetID: userID, IP: ip}); err != nil {
			return err
		}
		ag := Agent{UserID: userID, WorkspaceID: wsID, Role: role}
		out = map[string]any{"token": a.SignAgentToken(ag), "workspaceId": wsID, "role": role, "user": map[string]any{"id": userID, "email": email}}
		return nil
	})
	return out, err
}

func (a *App) members(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	var out []map[string]any
	err := a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) (err error) {
		out, err = core.Rows(tx, `select u.id, u.name, u.email, m.role::text as role, m.is_available
		  from workspace_members m join users u on u.id = m.user_id where m.deleted_at is null order by m.created_at`)
		return
	})
	return out, err
}

// removeMember: only someone below your own role, never the owner. Their open
// conversations go back to the queue, and their inbox connections are cut.
func (a *App) removeMember(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "admin"); err != nil {
		return nil, err
	}
	userID, err := core.UUIDParam(r, "userId")
	if err != nil {
		return nil, err
	}
	var out any
	ip := a.ip(r)
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		var role string
		err := tx.QueryRow(`select role::text from workspace_members where user_id = $1 and deleted_at is null for update`, userID).Scan(&role)
		if core.NoRows(err) {
			return core.Fail(404, "not_found")
		}
		if err != nil {
			return err
		}
		if userID == ag.UserID {
			return core.Fail(400, "cannot_remove_self")
		}
		if role == "owner" || rank[role] >= rank[ag.Role] {
			return core.Fail(403, "forbidden")
		}
		out, err = a.releaseMember(tx, ag.WorkspaceID, ag.UserID, userID, role, ip, "agent")
		return err
	})
	return out, err
}

// releaseMember takes someone out of a workspace: their open conversations go
// back to the queue (and are redistributed), their connections are cut.
func (a *App) releaseMember(tx *core.Tx, ws, actorID, userID, role, ip, actorType string) (map[string]any, error) {
	if _, err := tx.Exec(`update workspace_members set deleted_at = now(), is_available = false where user_id = $1`, userID); err != nil {
		return nil, err
	}
	rows, err := tx.Query(`update conversations set assignee_id = null, updated_at = now()
	  where assignee_id = $1 and status in ('open', 'pending') returning `+convCols, userID)
	if err != nil {
		return nil, err
	}
	released, err := scanConvs(rows)
	if err != nil {
		return nil, err
	}
	var actor any
	if actorType == "agent" {
		actor = actorID
	}
	data, _ := json.Marshal(map[string]any{"assigneeId": nil, "previousAssigneeId": userID, "reason": "member_removed"})
	for _, c := range released {
		if _, err := tx.Exec(`insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, kind, data)
		  values ($1, $2, $3, $4, $5, 'assigned', $6)`, core.UUIDv7(), ws, c.ID, actorType, actor, string(data)); err != nil {
			return nil, err
		}
		c := c
		tx.After(func() { a.conversationUpdated(c, true) })
	}
	if err := audit(tx, AuditEntry{WorkspaceID: ws, ActorUserID: actorID, Action: "member.removed", TargetType: "user", TargetID: userID, IP: ip,
		Data: map[string]any{"role": role, "conversationsUnassigned": len(released)}}); err != nil {
		return nil, err
	}
	tx.After(func() { a.disconnectAgent(ws, userID) })
	if err := a.fillQueue(tx, ws); err != nil {
		return nil, err
	}
	return map[string]any{"removed": userID, "conversationsUnassigned": len(released)}, nil
}

// changeRole: only the owner, only between admin and agent.
func (a *App) changeRole(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	if err := requireRole(ag, "owner"); err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	role := in.Str("role", core.StrOpt{Required: true, Enum: []string{"admin", "agent"}})
	if err := in.Err(); err != nil {
		return nil, err
	}
	userID, err := core.UUIDParam(r, "userId")
	if err != nil {
		return nil, err
	}
	ip := a.ip(r)
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		var from string
		err := tx.QueryRow(`select role::text from workspace_members where user_id = $1 and deleted_at is null for update`, userID).Scan(&from)
		if core.NoRows(err) {
			return core.Fail(404, "not_found")
		}
		if err != nil {
			return err
		}
		if from == "owner" {
			return core.Fail(403, "forbidden")
		}
		if _, err := tx.Exec(`update workspace_members set role = $2 where user_id = $1`, userID, *role); err != nil {
			return err
		}
		return audit(tx, AuditEntry{WorkspaceID: ag.WorkspaceID, ActorUserID: ag.UserID, Action: "member.role_changed", TargetType: "user", TargetID: userID, IP: ip,
			Data: map[string]any{"from": from, "to": *role}})
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"userId": userID, "role": *role}, nil
}

func (a *App) setAvailability(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	avail := in.Bool("available", true)
	if err := in.Err(); err != nil {
		return nil, err
	}
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		if _, err := tx.Exec(`update workspace_members set is_available = $1 where user_id = $2`, *avail, ag.UserID); err != nil {
			return err
		}
		// Coming back picks up conversations that waited while everyone was away or full.
		if *avail {
			return a.fillQueue(tx, ag.WorkspaceID)
		}
		return nil
	})
	return map[string]any{"available": *avail}, err
}

var _ = context.Background
