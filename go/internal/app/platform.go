package app

import (
	"net/http"
	"strings"
	"sync"
	"time"

	"rd/internal/core"
)

// The platform dashboard is for the people who run RD, not client teams. Its
// token has its own issuer and the super-admin flag is checked on every request.

const platformIssuer = "support-platform/platform"

type Operator struct {
	UserID string `json:"userId"`
	Email  string `json:"email"`
	Name   string `json:"name"`
}

type OperatorHandler func(w http.ResponseWriter, r *http.Request, op *Operator) (any, error)

func (a *App) platform(status int, h OperatorHandler) http.HandlerFunc {
	return core.Serve(status, func(w http.ResponseWriter, r *http.Request) (any, error) {
		tok := core.Bearer(r)
		claims, ok := core.VerifyHS256(a.Cfg.AgentJWTSecret, tok, platformIssuer)
		sub, _ := claims["sub"].(string)
		if tok == "" || !ok || !core.IsUUID(sub) {
			return nil, core.Fail(401, "unauthorized")
		}
		op := &Operator{}
		err := a.DB.Global(r.Context(), func(tx *core.Tx) error {
			return tx.QueryRow(`select id::text, email, name from users where id = $1 and is_super_admin`, sub).Scan(&op.UserID, &op.Email, &op.Name)
		})
		if core.NoRows(err) {
			return nil, core.Fail(401, "unauthorized")
		}
		if err != nil {
			return nil, err
		}
		return h(w, r, op)
	})
}

var (
	dummyOnce sync.Once
	dummyHash string
)

// slowDummy spends the same time on unknown emails as on wrong passwords.
func slowDummy() *string {
	dummyOnce.Do(func() { dummyHash, _ = core.HashPassword(core.RandomToken("", 16)) })
	return &dummyHash
}

func (a *App) routesPlatform(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/platform/login", core.Serve(200, a.platformLogin))
	mux.HandleFunc("GET /v1/platform/me", a.platform(200, func(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) { return op, nil }))
	mux.HandleFunc("GET /v1/platform/accounts", a.platform(200, a.platformAccounts))
	mux.HandleFunc("DELETE /v1/platform/accounts/{userId}", a.platform(200, a.platformDeleteAccount))
	mux.HandleFunc("GET /v1/platform/workspaces", a.platform(200, a.platformWorkspaces))
	mux.HandleFunc("POST /v1/platform/workspaces", a.platform(201, a.platformCreateWorkspace))
	mux.HandleFunc("PATCH /v1/platform/workspaces/{id}", a.platform(200, a.platformRenameWorkspace))
	mux.HandleFunc("GET /v1/platform/workspaces/{id}/team", a.platform(200, a.platformTeam))
	mux.HandleFunc("GET /v1/platform/workspaces/{id}/activity", a.platform(200, a.platformActivity))
	mux.HandleFunc("POST /v1/platform/workspaces/{id}/invitations", a.platform(201, a.platformInvite))
	mux.HandleFunc("DELETE /v1/platform/workspaces/{id}/invitations/{invitationId}", a.platform(200, a.platformRevokeInvitation))
	mux.HandleFunc("PATCH /v1/platform/workspaces/{id}/members/{userId}", a.platform(200, a.platformChangeRole))
	mux.HandleFunc("DELETE /v1/platform/workspaces/{id}/members/{userId}", a.platform(200, a.platformRemoveMember))
}

func (a *App) platformLogin(w http.ResponseWriter, r *http.Request) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	email := in.Str("email", core.StrOpt{Required: true, Email: true, Max: 320})
	pw := in.Str("password", core.StrOpt{Required: true, Max: 200})
	if err := in.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	// 10 tries per address and per IP every 15 minutes.
	tries, err := a.Store.Incr(ctx, "platform-login:email:"+strings.ToLower(*email), 15*time.Minute)
	if err != nil {
		return nil, err
	}
	if ip := a.ip(r); ip != "" {
		n, err := a.Store.Incr(ctx, "platform-login:ip:"+ip, 15*time.Minute)
		if err != nil {
			return nil, err
		}
		tries = max(tries, n)
	}
	if tries > 10 {
		return nil, core.Fail(429, "too_many_attempts")
	}
	var id, em, name string
	var hash *string
	var super bool
	err = a.DB.Global(ctx, func(tx *core.Tx) error {
		return tx.QueryRow(`select id::text, email, name, password_hash, is_super_admin from users where lower(email) = lower($1)`, *email).
			Scan(&id, &em, &name, &hash, &super)
	})
	found := err == nil
	if err != nil && !core.NoRows(err) {
		return nil, err
	}
	if !found || hash == nil {
		hash = slowDummy()
	}
	ok := core.VerifyPassword(*pw, hash)
	if !found || !ok || !super {
		return nil, core.Fail(401, "invalid_credentials")
	}
	tok := core.SignHS256(a.Cfg.AgentJWTSecret, platformIssuer, id, 8*time.Hour, nil)
	return map[string]any{"token": tok, "user": map[string]any{"id": id, "email": em, "name": name}}, nil
}

func (a *App) platformWorkspaces(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) {
	out := []map[string]any{}
	err := a.DB.Global(r.Context(), func(tx *core.Tx) error {
		rows, err := core.Rows(tx, `select * from platform_workspaces()`)
		for _, x := range rows {
			out = append(out, map[string]any{"id": x["id"], "name": x["name"], "createdAt": x["created_at"],
				"members": x["members"], "admins": x["admins"], "agents": x["agents"], "available": x["available"],
				"pendingInvites": x["pending_invites"], "apps": x["apps"],
				"openConversations": x["open_conversations"], "unassigned": x["unassigned"], "lastMessageAt": x["last_message_at"]})
		}
		return err
	})
	return out, err
}

func (a *App) platformAccounts(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) {
	out := []map[string]any{}
	err := a.DB.Global(r.Context(), func(tx *core.Tx) error {
		rows, err := core.Rows(tx, `select * from platform_accounts()`)
		for _, x := range rows {
			out = append(out, map[string]any{"id": x["id"], "name": x["name"], "email": x["email"], "createdAt": x["created_at"],
				"platformAdmin": x["is_platform_admin"], "memberships": x["memberships"]})
		}
		return err
	})
	return out, err
}

// platformDeleteAccount: the account leaves every workspace and its sign-in,
// name and email are erased. The row stays because history refers to it.
func (a *App) platformDeleteAccount(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) {
	userID, err := core.UUIDParam(r, "userId")
	if err != nil {
		return nil, err
	}
	if userID == op.UserID {
		return nil, core.Fail(400, "cannot_delete_self")
	}
	ctx := r.Context()
	var name, email string
	var wss []string
	err = a.DB.Global(ctx, func(tx *core.Tx) error {
		err := tx.QueryRow(`select name, email from users where id = $1 and deleted_at is null`, userID).Scan(&name, &email)
		if core.NoRows(err) {
			return core.Fail(404, "not_found")
		}
		if err != nil {
			return err
		}
		rows, err := tx.Query(`select workspace_id::text from lookup_user_workspaces($1)`, userID)
		if err != nil {
			return err
		}
		wss, err = collectStrings(rows)
		return err
	})
	if err != nil {
		return nil, err
	}
	ip := a.ip(r)
	for _, ws := range wss {
		err := a.DB.Tenant(ctx, ws, func(tx *core.Tx) error {
			var role string
			err := tx.QueryRow(`select role::text from workspace_members where user_id = $1 and deleted_at is null for update`, userID).Scan(&role)
			if core.NoRows(err) {
				return nil
			}
			if err != nil {
				return err
			}
			if _, err := a.releaseMember(tx, ws, op.UserID, userID, role, ip, "system"); err != nil {
				return err
			}
			return audit(tx, AuditEntry{WorkspaceID: ws, ActorUserID: op.UserID, Action: "account.deleted", TargetType: "user", TargetID: userID, IP: ip,
				Data: map[string]any{"name": name, "email": email, "role": role, "by": "platform"}})
		})
		if err != nil {
			return nil, err
		}
	}
	err = a.DB.Global(ctx, func(tx *core.Tx) error {
		_, err := tx.Exec(`update users set name = 'Deleted user', email = 'deleted-' || id || '@deleted.invalid', password_hash = null,
		    email_verified_at = null, is_super_admin = false, deleted_at = now(), updated_at = now()
		  where id = $1 and deleted_at is null`, userID)
		return err
	})
	return map[string]any{"deleted": userID, "workspacesLeft": len(wss)}, err
}

func workspaceName(r *http.Request) (string, error) {
	in, err := core.Body(r)
	if err != nil {
		return "", err
	}
	name := in.Str("name", core.StrOpt{Required: true, Trim: true, Min: 1, Max: 200})
	if err := in.Err(); err != nil {
		return "", err
	}
	return *name, nil
}

func (a *App) platformCreateWorkspace(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) {
	name, err := workspaceName(r)
	if err != nil {
		return nil, err
	}
	id := core.UUIDv7()
	err = a.DB.Tenant(r.Context(), id, func(tx *core.Tx) error {
		if _, err := tx.Exec(`insert into workspaces (id, name, slug) values ($1, $2, $3)`, id, name, slugify(name)); err != nil {
			return err
		}
		if _, err := tx.Exec(`insert into workspace_counters (workspace_id) values ($1)`, id); err != nil {
			return err
		}
		if err := addDefaultContactReasons(tx, id); err != nil {
			return err
		}
		return audit(tx, AuditEntry{WorkspaceID: id, ActorUserID: op.UserID, Action: "workspace.created", TargetType: "workspace", TargetID: id, IP: a.ip(r),
			Data: map[string]any{"by": "platform"}})
	})
	return map[string]any{"id": id, "name": name}, err
}

func (a *App) platformRenameWorkspace(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) {
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	name, err := workspaceName(r)
	if err != nil {
		return nil, err
	}
	err = a.DB.Tenant(r.Context(), id, func(tx *core.Tx) error {
		var before string
		err := tx.QueryRow(`select name from workspaces for update`).Scan(&before)
		if core.NoRows(err) {
			return core.Fail(404, "not_found")
		}
		if err != nil || before == name {
			return err
		}
		if _, err := tx.Exec(`update workspaces set name = $1, updated_at = now()`, name); err != nil {
			return err
		}
		return audit(tx, AuditEntry{WorkspaceID: id, ActorUserID: op.UserID, Action: "workspace.renamed", TargetType: "workspace", TargetID: id, IP: a.ip(r),
			Data: map[string]any{"from": before, "to": name, "by": "platform"}})
	})
	return map[string]any{"id": id, "name": name}, err
}

func (a *App) platformTeam(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) {
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), id, func(tx *core.Tx) error {
		ws, err := core.Row(tx, `select id, name, created_at from workspaces`)
		if err != nil {
			return err
		}
		if ws == nil {
			return core.Fail(404, "not_found")
		}
		// open_count is the running number of open conversations assigned to the member.
		members, err := core.Rows(tx, `select u.id, u.name, u.email, m.role::text as role, m.is_available, m.created_at, m.open_count
		  from workspace_members m join users u on u.id = m.user_id
		  where m.deleted_at is null
		  order by case m.role when 'owner' then 0 when 'admin' then 1 else 2 end, u.name`)
		if err != nil {
			return err
		}
		invs, err := core.Rows(tx, `select id, email, role::text as role, created_at, expires_at from invitations
		  where accepted_at is null and expires_at > now() order by created_at desc`)
		if err != nil {
			return err
		}
		ms := make([]map[string]any, len(members))
		for i, m := range members {
			ms[i] = map[string]any{"id": m["id"], "name": m["name"], "email": m["email"], "role": m["role"], "available": m["is_available"],
				"openConversations": m["open_count"], "joinedAt": m["created_at"]}
		}
		is := make([]map[string]any, len(invs))
		for i, x := range invs {
			is[i] = map[string]any{"id": x["id"], "email": x["email"], "role": x["role"], "createdAt": x["created_at"], "expiresAt": x["expires_at"]}
		}
		out = map[string]any{"workspace": map[string]any{"id": ws["id"], "name": ws["name"], "createdAt": ws["created_at"]}, "members": ms, "invitations": is}
		return nil
	})
	return out, err
}

func (a *App) platformActivity(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) {
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	out := []map[string]any{}
	err = a.DB.Tenant(r.Context(), id, func(tx *core.Tx) error {
		rows, err := core.Rows(tx, `select a.id, a.action, a.data, a.created_at, a.target_type,
		    actor.name as actor_name, actor.is_super_admin as actor_is_platform, target.name as target_name, target.email as target_email
		  from audit_logs a
		  left join users actor on actor.id = a.actor_user_id
		  left join users target on a.target_type = 'user' and target.id = a.target_id
		  order by a.created_at desc limit 100`)
		for _, x := range rows {
			data, _ := x["data"].(map[string]any)
			if data == nil {
				data = map[string]any{}
			}
			var actor, target any
			if x["actor_name"] != nil {
				p, _ := x["actor_is_platform"].(bool)
				actor = map[string]any{"name": x["actor_name"], "platform": p || data["by"] == "platform"}
			}
			if x["target_name"] != nil {
				target = map[string]any{"name": x["target_name"], "email": x["target_email"]}
			}
			d := map[string]any{}
			for _, k := range []string{"name", "email", "role", "from", "to", "fields", "conversationsUnassigned"} {
				if v, ok := data[k]; ok {
					d[k] = v
				}
			}
			out = append(out, map[string]any{"id": x["id"], "action": x["action"], "at": x["created_at"], "actor": actor, "target": target, "data": d})
		}
		return err
	})
	return out, err
}

var teamRoles = []string{"admin", "agent"}

func (a *App) platformInvite(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) {
	ws, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	email := in.Str("email", core.StrOpt{Required: true, Trim: true, Email: true, Max: 320})
	role := in.Str("role", core.StrOpt{Required: true, Enum: teamRoles})
	if err := in.Err(); err != nil {
		return nil, err
	}
	token := core.RandomToken("inv_", 32)
	id := core.UUIDv7()
	err = a.DB.Tenant(r.Context(), ws, func(tx *core.Tx) error {
		ok, err := exists(tx, `select 1 from workspaces`)
		if err != nil {
			return err
		}
		if !ok {
			return core.Fail(404, "not_found")
		}
		member, err := exists(tx, `select 1 from workspace_members m join users u on u.id = m.user_id where lower(u.email) = lower($1) and m.deleted_at is null`, *email)
		if err != nil {
			return err
		}
		if member {
			return core.Fail(409, "already_a_member")
		}
		if _, err := tx.Exec(`delete from invitations where lower(email) = lower($1) and accepted_at is null`, *email); err != nil {
			return err
		}
		if _, err := tx.Exec(`insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at)
		  values ($1, $2, $3, $4, $5, $6, now() + interval '7 days')`, id, ws, *email, *role, core.SHA256(token), op.UserID); err != nil {
			return err
		}
		return audit(tx, AuditEntry{WorkspaceID: ws, ActorUserID: op.UserID, Action: "member.invited", TargetType: "invitation", TargetID: id, IP: a.ip(r),
			Data: map[string]any{"email": *email, "role": *role, "by": "platform"}})
	})
	return map[string]any{"invitationId": id, "inviteUrl": a.Cfg.PublicURL + "/inbox#invite=" + token, "expiresInDays": 7}, err
}

func (a *App) platformRevokeInvitation(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) {
	ws, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	inv, err := core.UUIDParam(r, "invitationId")
	if err != nil {
		return nil, err
	}
	err = a.DB.Tenant(r.Context(), ws, func(tx *core.Tx) error {
		var email string
		err := tx.QueryRow(`delete from invitations where id = $1 and accepted_at is null returning email`, inv).Scan(&email)
		if core.NoRows(err) {
			return core.Fail(404, "not_found")
		}
		if err != nil {
			return err
		}
		return audit(tx, AuditEntry{WorkspaceID: ws, ActorUserID: op.UserID, Action: "invitation.revoked", TargetType: "invitation", TargetID: inv, IP: a.ip(r),
			Data: map[string]any{"email": email, "by": "platform"}})
	})
	return map[string]any{"revoked": inv}, err
}

func lockMemberRole(tx *core.Tx, userID string) (string, error) {
	var role string
	err := tx.QueryRow(`select role::text from workspace_members where user_id = $1 and deleted_at is null for update`, userID).Scan(&role)
	if core.NoRows(err) {
		return "", core.Fail(404, "not_found")
	}
	return role, err
}

func (a *App) platformChangeRole(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) {
	ws, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	userID, err := core.UUIDParam(r, "userId")
	if err != nil {
		return nil, err
	}
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	role := in.Str("role", core.StrOpt{Required: true, Enum: teamRoles})
	if err := in.Err(); err != nil {
		return nil, err
	}
	err = a.DB.Tenant(r.Context(), ws, func(tx *core.Tx) error {
		from, err := lockMemberRole(tx, userID)
		if err != nil {
			return err
		}
		if from == "owner" {
			return core.Fail(403, "cannot_change_owner")
		}
		if _, err := tx.Exec(`update workspace_members set role = $2 where user_id = $1`, userID, *role); err != nil {
			return err
		}
		return audit(tx, AuditEntry{WorkspaceID: ws, ActorUserID: op.UserID, Action: "member.role_changed", TargetType: "user", TargetID: userID, IP: a.ip(r),
			Data: map[string]any{"from": from, "to": *role, "by": "platform"}})
	})
	return map[string]any{"userId": userID, "role": deref(role)}, err
}

func (a *App) platformRemoveMember(w http.ResponseWriter, r *http.Request, op *Operator) (any, error) {
	ws, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	userID, err := core.UUIDParam(r, "userId")
	if err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ws, func(tx *core.Tx) error {
		role, err := lockMemberRole(tx, userID)
		if err != nil {
			return err
		}
		if role == "owner" {
			return core.Fail(403, "cannot_remove_owner")
		}
		out, err = a.releaseMember(tx, ws, op.UserID, userID, role, a.ip(r), "system")
		return err
	})
	return out, err
}
