package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// Mirrors src/test/security.test.ts.

func TestEveryTenantTableHasForcedRLS(t *testing.T) {
	// Run maintenance first so the month partitions it creates are checked too.
	if err := env.app.Maintain(context.Background()); err != nil {
		t.Fatal(err)
	}
	rows, err := env.sys.Query(context.Background(), `
	  select c.relname, c.relkind::text, c.relrowsecurity, c.relforcerowsecurity
	  from pg_class c join pg_namespace n on n.oid = c.relnamespace
	  where n.nspname = 'public' and c.relkind in ('r', 'p')
	    and (c.relname = 'workspaces' or exists (
	      select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'workspace_id' and not a.attisdropped))`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	n, partitions := 0, 0
	for rows.Next() {
		var name, kind string
		var rls, force bool
		if err := rows.Scan(&name, &kind, &rls, &force); err != nil {
			t.Fatal(err)
		}
		n++
		if strings.HasPrefix(name, "messages_") || strings.HasPrefix(name, "conversation_events_") {
			partitions++
		}
		if !rls || !force {
			t.Errorf("%s (%s) is missing row-level security", name, kind)
		}
	}
	if n < 15 || partitions < 4 {
		t.Fatalf("expected tenant tables and partitions, got %d tables, %d partitions", n, partitions)
	}
}

func TestAppRoleCannotCrossWorkspaces(t *testing.T) {
	a, b := signup(t, "Alpha"), signup(t, "Beta")
	createWebApp(t, a.token)
	appB := createWebApp(t, b.token)
	// A message in B, so the partitioned messages table is checked too.
	sess := driverSession(t, appB, "rls-user")
	start(t, sess, "secret of B", "rls-0001")

	ctx := context.Background()
	db, err := pgx.Connect(ctx, env.app.Cfg.DBApp)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(ctx)
	count := func(sql string, args ...any) int {
		var n int
		if err := db.QueryRow(ctx, sql, args...).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if count(`select count(*) from apps`) != 0 || count(`select count(*) from messages`) != 0 {
		t.Fatal("rows visible with no workspace set")
	}
	tx, _ := db.Begin(ctx)
	tx.Exec(ctx, `select set_config('app.workspace_id', $1, true)`, a.id)
	var visible int
	tx.QueryRow(ctx, `select count(*) from apps where workspace_id = $1`, a.id).Scan(&visible)
	var other, msgs int
	tx.QueryRow(ctx, `select count(*) from apps where id = $1`, appB.id).Scan(&other)
	tx.QueryRow(ctx, `select count(*) from messages where body = 'secret of B'`).Scan(&msgs)
	if visible != 1 || other != 0 || msgs != 0 {
		t.Fatal(visible, other, msgs)
	}
	_, err = tx.Exec(ctx, `insert into apps (id, workspace_id, name, platform, widget_key) values (gen_random_uuid(), $1, 'x', 'web', 'wk_x')`, b.id)
	if err == nil || !strings.Contains(err.Error(), "row-level security") {
		t.Fatal("cross-workspace insert allowed:", err)
	}
	tx.Rollback(ctx)

	tx, _ = db.Begin(ctx)
	tx.Exec(ctx, `select set_config('app.workspace_id', $1, true)`, a.id)
	_, err = tx.Exec(ctx, `update audit_logs set action = 'x'`)
	if err == nil || !strings.Contains(err.Error(), "permission denied") {
		t.Fatal("audit log editable:", err)
	}
	tx.Rollback(ctx)
}

func TestAgentCannotOpenOtherWorkspaceConversation(t *testing.T) {
	a, b := signup(t, "Gamma"), signup(t, "Delta")
	appB := createWebApp(t, b.token)
	s := expect(t, session(t, appB, nil), 200)
	conv := start(t, str(s.Body, "sessionToken"), "hello", "cross-tenant-1")
	expect(t, call(t, "GET", "/v1/conversations/"+str(conv.Body, "conversation", "id"), opts{token: a.token}), 404)
}

func errCode(r res) string { return str(r.Body, "error") }

func TestIdentityTokenChecks(t *testing.T) {
	owner := signup(t, "Acme")
	app := createWebApp(t, owner.token)
	sess := func(tok string, extra map[string]any) res {
		b := map[string]any{}
		if tok != "" {
			b["identityToken"] = tok
		}
		for k, v := range extra {
			b[k] = v
		}
		return session(t, app, b)
	}

	t.Run("unknown widget key", func(t *testing.T) {
		r := session(t, webApp{widgetKey: "wk_nope"}, nil)
		if r.Status != 404 || errCode(r) != "app_not_found" {
			t.Fatal(r.Status, r.Body)
		}
	})
	t.Run("origin not allowed, detail in the audit log", func(t *testing.T) {
		r := sessionFrom(t, app, nil, map[string]string{"Origin": "https://evil.test", "X-Forwarded-For": testIP()})
		if r.Status != 403 || errCode(r) != "origin_not_allowed" || len(r.M()) != 1 {
			t.Fatal(r.Status, r.Body)
		}
		var detail string
		env.sys.QueryRow(context.Background(), `select data->>'detail' from audit_logs where action = 'widget.session_rejected' and data->>'code' = 'origin_not_allowed' and workspace_id = $1`, owner.id).Scan(&detail)
		if !strings.Contains(detail, "evil.test") {
			t.Fatal(detail)
		}
	})
	t.Run("valid token once", func(t *testing.T) {
		tok := identityToken(app, map[string]any{"sub": "user-1", "name": "Ada", "email": "ada@example.com"})
		ok := expect(t, sess(tok, nil), 200)
		if str(ok.Body, "customer", "kind") != "identified" || str(ok.Body, "customer", "name") != "Ada" || !strings.HasPrefix(str(ok.Body, "sessionToken"), "ws_") {
			t.Fatal(ok.Body)
		}
		again := sess(tok, nil)
		if again.Status != 401 || errCode(again) != "token_reused" {
			t.Fatal(again.Status, again.Body)
		}
	})
	t.Run("alg none", func(t *testing.T) {
		b64 := func(v any) string { b, _ := json.Marshal(v); return base64.RawURLEncoding.EncodeToString(b) }
		now := time.Now().Unix()
		unsigned := b64(map[string]any{"alg": "none", "kid": app.kid}) + "." + b64(map[string]any{"sub": "x", "aud": app.widgetKey, "iat": now, "exp": now + 60, "jti": "n1"}) + "."
		r := sess(unsigned, nil)
		if r.Status != 401 || errCode(r) != "token_invalid" {
			t.Fatal(r.Status, r.Body)
		}
	})
	t.Run("wrong secret, audience, missing jti", func(t *testing.T) {
		wrong := app
		wrong.secret = "sk_live_not_the_secret"
		if errCode(sess(identityToken(wrong, map[string]any{"sub": "u"}), nil)) != "token_invalid" {
			t.Fatal("wrong secret accepted")
		}
		if errCode(sess(identityToken(app, map[string]any{"sub": "u", "aud": "wk_other_app"}), nil)) != "token_invalid" {
			t.Fatal("wrong audience accepted")
		}
		if errCode(sess(identityToken(app, map[string]any{"sub": "u", "jti": nil}), nil)) != "token_invalid" {
			t.Fatal("missing jti accepted")
		}
	})
	t.Run("expired and too long", func(t *testing.T) {
		now := time.Now().Unix()
		if errCode(sess(identityToken(app, map[string]any{"sub": "u", "iat": now - 700, "exp": now - 100}), nil)) != "token_expired" {
			t.Fatal("expired accepted")
		}
		if errCode(sess(identityToken(app, map[string]any{"sub": "u", "exp": now + 20*60}), nil)) != "token_expired" {
			t.Fatal("20 minute token accepted")
		}
	})
	t.Run("guest who signs in keeps the conversation", func(t *testing.T) {
		guest := expect(t, sess("", nil), 200)
		if str(guest.Body, "customer", "kind") != "guest" || !strings.HasPrefix(str(guest.Body, "guestToken"), "gt_") {
			t.Fatal(guest.Body)
		}
		conv := start(t, str(guest.Body, "sessionToken"), "question as guest", "guest-msg-1")
		signed := expect(t, sess(identityToken(app, map[string]any{"sub": "user-merge"}), map[string]any{"guestToken": str(guest.Body, "guestToken")}), 200)
		list := expect(t, call(t, "GET", "/v1/widget/conversations", opts{token: str(signed.Body, "sessionToken")}), 200)
		if len(list.L()) != 1 || str(list.L()[0], "id") != str(conv.Body, "conversation", "id") {
			t.Fatal(list.Body)
		}
		expect(t, call(t, "GET", "/v1/widget/conversations", opts{token: str(guest.Body, "sessionToken")}), 401)
		second := expect(t, sess(identityToken(app, map[string]any{"sub": "someone-else"}), map[string]any{"guestToken": str(guest.Body, "guestToken")}), 200)
		theirs := expect(t, call(t, "GET", "/v1/widget/conversations", opts{token: str(second.Body, "sessionToken")}), 200)
		if len(theirs.L()) != 0 {
			t.Fatal("guest merged twice")
		}
	})
	t.Run("logout", func(t *testing.T) {
		s := expect(t, sess(identityToken(app, map[string]any{"sub": "user-logout"}), nil), 200)
		expect(t, call(t, "POST", "/v1/widget/logout", opts{token: str(s.Body, "sessionToken")}), 200)
		expect(t, call(t, "GET", "/v1/widget/conversations", opts{token: str(s.Body, "sessionToken")}), 401)
	})
	t.Run("revoking a key", func(t *testing.T) {
		extra := expect(t, call(t, "POST", "/v1/apps/"+app.id+"/keys", opts{token: owner.token}), 201)
		tooMany := call(t, "POST", "/v1/apps/"+app.id+"/keys", opts{token: owner.token})
		if tooMany.Status != 409 || errCode(tooMany) != "too_many_active_keys" {
			t.Fatal(tooMany.Status, tooMany.Body)
		}
		k := app
		k.kid, k.secret = str(extra.Body, "kid"), str(extra.Body, "secret")
		s := expect(t, sess(identityToken(k, map[string]any{"sub": "user-rotate"}), nil), 200)
		rv := expect(t, call(t, "DELETE", "/v1/apps/"+app.id+"/keys/"+k.kid, opts{token: owner.token}), 200)
		if num(rv.Body, "sessionsRevoked") != 1 {
			t.Fatal(rv.Body)
		}
		expect(t, call(t, "GET", "/v1/widget/conversations", opts{token: str(s.Body, "sessionToken")}), 401)
		if errCode(sess(identityToken(k, map[string]any{"sub": "user-rotate"}), nil)) != "token_invalid" {
			t.Fatal("revoked key accepted")
		}
	})
	t.Run("require identity", func(t *testing.T) {
		expect(t, call(t, "PATCH", "/v1/apps/"+app.id, opts{token: owner.token, body: map[string]any{"requireIdentity": true}}), 200)
		r := sess("", nil)
		if r.Status != 401 || errCode(r) != "identity_required" {
			t.Fatal(r.Status, r.Body)
		}
		expect(t, call(t, "PATCH", "/v1/apps/"+app.id, opts{token: owner.token, body: map[string]any{"requireIdentity": false}}), 200)
	})
	t.Run("agents cannot manage apps", func(t *testing.T) {
		ag := join(t, owner.token, "agent", 1)
		expect(t, call(t, "POST", "/v1/apps", opts{token: ag.token, body: map[string]any{"name": "x", "allowedDomains": []string{}}}), 403)
	})
	t.Run("removed member loses access at once", func(t *testing.T) {
		email := "leaver-" + uniq() + "@example.com"
		inv := expect(t, call(t, "POST", "/v1/invitations", opts{token: owner.token, body: map[string]any{"email": email, "role": "agent"}}), 201)
		lv := expect(t, call(t, "POST", "/v1/auth/accept-invite", opts{body: map[string]any{"token": str(inv.Body, "devToken"), "name": "Leaver", "password": "leaver long password"}}), 200)
		tok, uid := str(lv.Body, "token"), str(lv.Body, "user", "id")
		expect(t, call(t, "GET", "/v1/conversations", opts{token: tok}), 200)
		s := expect(t, sess(identityToken(app, map[string]any{"sub": "leaver-customer"}), nil), 200)
		conv := str(start(t, str(s.Body, "sessionToken"), "hi", "leaver-0001").Body, "conversation", "id")
		expect(t, call(t, "POST", "/v1/conversations/"+conv+"/assign", opts{token: owner.token, body: map[string]any{"userId": uid}}), 200)
		sock := dial(t, map[string]string{"agentToken": tok})
		if !sock.connected() {
			t.Fatal("socket refused")
		}
		rm := expect(t, call(t, "DELETE", "/v1/members/"+uid, opts{token: owner.token}), 200)
		if str(rm.Body, "removed") != uid || num(rm.Body, "conversationsUnassigned") != 1 {
			t.Fatal(rm.Body)
		}
		select {
		case <-sock.closed:
		case <-time.After(3 * time.Second):
			if sock.connected() {
				t.Fatal("inbox connection not cut")
			}
		}
		expect(t, call(t, "GET", "/v1/conversations", opts{token: tok}), 401)
		re := call(t, "POST", "/v1/auth/login", opts{body: map[string]any{"email": email, "password": "leaver long password"}})
		if re.Status != 403 || errCode(re) != "no_workspace" {
			t.Fatal(re.Status, re.Body)
		}
		d := expect(t, call(t, "GET", "/v1/conversations/"+conv, opts{token: owner.token}), 200)
		if get(d.Body, "assigneeId") != nil {
			t.Fatal("conversation not released")
		}
	})
	t.Run("demoted admin loses rights at once", func(t *testing.T) {
		adm := join(t, owner.token, "admin", 2)
		expect(t, call(t, "GET", "/v1/audit-logs", opts{token: adm.token}), 200)
		expect(t, call(t, "PATCH", "/v1/members/"+adm.id, opts{token: adm.token, body: map[string]any{"role": "admin"}}), 403)
		me := expect(t, call(t, "GET", "/v1/me", opts{token: owner.token}), 200)
		expect(t, call(t, "DELETE", "/v1/members/"+str(me.Body, "userId"), opts{token: adm.token}), 403)
		if errCode(call(t, "DELETE", "/v1/members/"+adm.id, opts{token: adm.token})) != "cannot_remove_self" {
			t.Fatal("self removal")
		}
		expect(t, call(t, "PATCH", "/v1/members/"+adm.id, opts{token: owner.token, body: map[string]any{"role": "agent"}}), 200)
		expect(t, call(t, "GET", "/v1/audit-logs", opts{token: adm.token}), 403)
		if str(call(t, "GET", "/v1/me", opts{token: adm.token}).Body, "role") != "agent" {
			t.Fatal("role not from database")
		}
	})
	t.Run("rate limit per address for guests", func(t *testing.T) {
		ip := testIP()
		last := 0
		for i := 0; i < 35; i++ {
			last = sessionFrom(t, app, nil, map[string]string{"Origin": "https://host.test", "X-Forwarded-For": ip}).Status
		}
		if last != 429 {
			t.Fatal(last)
		}
	})
	t.Run("drivers behind one address are limited per driver, not per address", func(t *testing.T) {
		ip := testIP()
		for i := 0; i < 60; i++ {
			tok := identityToken(app, map[string]any{"sub": fmt.Sprintf("nat-driver-%d", i)})
			r := sessionFrom(t, app, map[string]any{"identityToken": tok}, map[string]string{"Origin": "https://host.test", "X-Forwarded-For": ip})
			if r.Status != 200 {
				t.Fatalf("driver %d refused: %d %v", i, r.Status, r.Body)
			}
		}
		// One driver opening sessions over and over is limited.
		last := 0
		for i := 0; i < 35; i++ {
			last = sessionFrom(t, app, map[string]any{"identityToken": identityToken(app, map[string]any{"sub": "busy-driver"})},
				map[string]string{"Origin": "https://host.test", "X-Forwarded-For": testIP()}).Status
		}
		if last != 429 {
			t.Fatal(last)
		}
	})
}
