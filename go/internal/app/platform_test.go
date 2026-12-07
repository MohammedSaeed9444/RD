package app

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"testing"
)

// Mirrors src/test/platform.test.ts.

var (
	platOnce   sync.Once
	platToken  string
	platClient workspace
)

func platform(t *testing.T) {
	t.Helper()
	platOnce.Do(func() {
		op := signup(t, "RD")
		sysExec(t, `update users set is_super_admin = true where id = $1`, op.userID)
		r := expect(t, call(t, "POST", "/v1/platform/login", opts{body: map[string]any{"email": op.email, "password": "correct horse battery"}}), 200)
		platToken = str(r.Body, "token")
		platClient = signup(t, "Client")
	})
}

func P(t *testing.T, method, path string, body any) res {
	t.Helper()
	return call(t, method, "/v1/platform"+path, opts{token: platToken, body: body})
}

func joinURL(t *testing.T, inviteURL, name string) (string, string, string) {
	t.Helper()
	tok := strings.SplitN(inviteURL, "invite=", 2)[1]
	r := expect(t, call(t, "POST", "/v1/auth/accept-invite", opts{body: map[string]any{"token": tok, "name": name, "password": "a long enough password"}}), 200)
	return str(r.Body, "token"), str(r.Body, "user", "id"), str(r.Body, "role")
}

func TestPlatformAccess(t *testing.T) {
	platform(t)
	expect(t, call(t, "POST", "/v1/platform/login", opts{body: map[string]any{"email": platClient.email, "password": "correct horse battery"}}), 401)
	expect(t, call(t, "GET", "/v1/platform/workspaces", opts{token: platClient.token}), 401)
	expect(t, call(t, "GET", "/v1/platform/workspaces", opts{}), 401)
	expect(t, call(t, "GET", "/v1/conversations", opts{token: platToken}), 401)

	op := signup(t, "Temp")
	sysExec(t, `update users set is_super_admin = true where id = $1`, op.userID)
	tok := str(expect(t, call(t, "POST", "/v1/platform/login", opts{body: map[string]any{"email": op.email, "password": "correct horse battery"}}), 200).Body, "token")
	expect(t, call(t, "GET", "/v1/platform/workspaces", opts{token: tok}), 200)
	sysExec(t, `update users set is_super_admin = false where id = $1`, op.userID)
	expect(t, call(t, "GET", "/v1/platform/workspaces", opts{token: tok}), 401)
}

func TestPlatformManagesTeam(t *testing.T) {
	platform(t)
	created := expect(t, P(t, "POST", "/workspaces", map[string]any{"name": "Mirsal"}), 201)
	ws := str(created.Body, "id")
	w := findBy(expect(t, P(t, "GET", "/workspaces", nil), 200).Body, ws)
	if str(w, "name") != "Mirsal" || num(w, "members") != 0 {
		t.Fatal(w)
	}
	u := uniq()
	leaderInv := expect(t, P(t, "POST", "/workspaces/"+ws+"/invitations", map[string]any{"email": "leader" + u + "@mirsal.test", "role": "admin"}), 201)
	agentEmail := "agent" + u + "@mirsal.test"
	agentInv := expect(t, P(t, "POST", "/workspaces/"+ws+"/invitations", map[string]any{"email": agentEmail, "role": "agent"}), 201)
	team := expect(t, P(t, "GET", "/workspaces/"+ws+"/team", nil), 200)
	if len(get(team.Body, "invitations").([]any)) != 2 {
		t.Fatal(team.Body)
	}
	_, _, role := joinURL(t, str(leaderInv.Body, "inviteUrl"), "Leader")
	if role != "admin" {
		t.Fatal(role)
	}
	agentTok, agentID, _ := joinURL(t, str(agentInv.Body, "inviteUrl"), "Agent")
	team = expect(t, P(t, "GET", "/workspaces/"+ws+"/team", nil), 200)
	var ms []string
	for _, m := range get(team.Body, "members").([]any) {
		ms = append(ms, str(m, "name")+":"+str(m, "role"))
	}
	if strings.Join(ms, ",") != "Leader:admin,Agent:agent" || len(get(team.Body, "invitations").([]any)) != 0 {
		t.Fatal(ms, get(team.Body, "invitations"))
	}
	expect(t, P(t, "PATCH", "/workspaces/"+ws+"/members/"+agentID, map[string]any{"role": "admin"}), 200)
	if str(call(t, "GET", "/v1/me", opts{token: agentTok}).Body, "role") != "admin" {
		t.Fatal("not promoted")
	}
	expect(t, P(t, "PATCH", "/workspaces/"+ws+"/members/"+agentID, map[string]any{"role": "agent"}), 200)
	expect(t, P(t, "POST", "/workspaces/"+ws+"/invitations", map[string]any{"email": agentEmail, "role": "agent"}), 409)
	expect(t, P(t, "DELETE", "/workspaces/"+ws+"/members/"+agentID, nil), 200)
	expect(t, call(t, "GET", "/v1/conversations", opts{token: agentTok}), 401)

	rows, _ := env.sys.Query(context.Background(), `select action from audit_logs where workspace_id = $1 and data->>'by' = 'platform' order by created_at, id`, ws)
	var actions []string
	for rows.Next() {
		var a string
		rows.Scan(&a)
		actions = append(actions, a)
	}
	rows.Close()
	if strings.Join(actions, ",") != "workspace.created,member.invited,member.invited,member.role_changed,member.role_changed" {
		t.Fatal(actions)
	}
}

func TestPlatformInvitationReplacedAndCancelled(t *testing.T) {
	platform(t)
	ws := str(expect(t, P(t, "POST", "/workspaces", map[string]any{"name": "Cancel test"}), 201).Body, "id")
	email := "x" + uniq() + "@client.test"
	first := expect(t, P(t, "POST", "/workspaces/"+ws+"/invitations", map[string]any{"email": email, "role": "agent"}), 201)
	second := expect(t, P(t, "POST", "/workspaces/"+ws+"/invitations", map[string]any{"email": email, "role": "agent"}), 201)
	accept := func(u string) int {
		tok := strings.SplitN(u, "invite=", 2)[1]
		return call(t, "POST", "/v1/auth/accept-invite", opts{body: map[string]any{"token": tok, "name": "X", "password": "a long enough password"}}).Status
	}
	if accept(str(first.Body, "inviteUrl")) != 400 {
		t.Fatal("replaced link worked")
	}
	expect(t, P(t, "DELETE", "/workspaces/"+ws+"/invitations/"+str(second.Body, "invitationId"), nil), 200)
	if accept(str(second.Body, "inviteUrl")) != 400 {
		t.Fatal("cancelled link worked")
	}
}

func TestPlatformOwnerUntouchable(t *testing.T) {
	platform(t)
	expect(t, P(t, "PATCH", "/workspaces/"+platClient.id+"/members/"+platClient.userID, map[string]any{"role": "agent"}), 403)
	expect(t, P(t, "DELETE", "/workspaces/"+platClient.id+"/members/"+platClient.userID, nil), 403)
}

func TestPlatformOverviewHasNoContent(t *testing.T) {
	platform(t)
	list := expect(t, P(t, "GET", "/workspaces", nil), 200).L()
	var keys []string
	for k := range list[0].(map[string]any) {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	if strings.Join(keys, ",") != "admins,agents,apps,available,createdAt,id,lastMessageAt,members,name,openConversations,pendingInvites,unassigned" {
		t.Fatal(keys)
	}
}

func TestPlatformActivity(t *testing.T) {
	platform(t)
	ws := str(expect(t, P(t, "POST", "/workspaces", map[string]any{"name": "Activity test"}), 201).Body, "id")
	email := "a" + uniq() + "@act.test"
	expect(t, P(t, "POST", "/workspaces/"+ws+"/invitations", map[string]any{"email": email, "role": "agent"}), 201)
	r := expect(t, P(t, "GET", "/workspaces/"+ws+"/activity", nil), 200).L()
	if len(r) != 2 || str(r[0], "action") != "member.invited" || str(r[1], "action") != "workspace.created" ||
		str(r[0], "data", "email") != email || get(r[0], "actor", "platform") != true {
		t.Fatal(r)
	}
}

func TestPlatformAccounts(t *testing.T) {
	platform(t)
	ws := str(expect(t, P(t, "POST", "/workspaces", map[string]any{"name": "Acme Support"}), 201).Body, "id")
	inv := expect(t, P(t, "POST", "/workspaces/"+ws+"/invitations", map[string]any{"email": "lina" + uniq() + "@acme.test", "role": "agent"}), 201)
	_, lina, _ := joinURL(t, str(inv.Body, "inviteUrl"), "Lina")
	row := findBy(expect(t, P(t, "GET", "/accounts", nil), 200).Body, lina)
	ms := get(row, "memberships").([]any)
	if len(ms) != 1 || str(ms[0], "workspaceName") != "Acme Support" || str(ms[0], "role") != "agent" {
		t.Fatal(row)
	}
	if _, bad := row.(map[string]any)["passwordHash"]; bad {
		t.Fatal("password hash exposed")
	}
}

func TestPlatformDeleteAccount(t *testing.T) {
	platform(t)
	a := str(expect(t, P(t, "POST", "/workspaces", map[string]any{"name": "Del A"}), 201).Body, "id")
	b := str(expect(t, P(t, "POST", "/workspaces", map[string]any{"name": "Del B"}), 201).Body, "id")
	email := "gone" + uniq() + "@del.test"
	invA := expect(t, P(t, "POST", "/workspaces/"+a+"/invitations", map[string]any{"email": email, "role": "admin"}), 201)
	goneTok, goneID, _ := joinURL(t, str(invA.Body, "inviteUrl"), "Gone")
	invB := expect(t, P(t, "POST", "/workspaces/"+b+"/invitations", map[string]any{"email": email, "role": "agent"}), 201)
	joinURL(t, str(invB.Body, "inviteUrl"), "Gone")
	del := expect(t, P(t, "DELETE", "/accounts/"+goneID, nil), 200)
	if num(del.Body, "workspacesLeft") != 2 {
		t.Fatal(del.Body)
	}
	expect(t, call(t, "GET", "/v1/conversations", opts{token: goneTok}), 401)
	expect(t, call(t, "POST", "/v1/auth/login", opts{body: map[string]any{"email": email, "password": "a long enough password"}}), 401)
	for _, ws := range []string{a, b} {
		if len(get(expect(t, P(t, "GET", "/workspaces/"+ws+"/team", nil), 200).Body, "members").([]any)) != 0 {
			t.Fatal("still a member of", ws)
		}
	}
	if findBy(expect(t, P(t, "GET", "/accounts", nil), 200).Body, goneID) != nil {
		t.Fatal("still listed")
	}
	var name, em string
	var hash *string
	env.sys.QueryRow(context.Background(), `select name, email, password_hash from users where id = $1`, goneID).Scan(&name, &em, &hash)
	if name != "Deleted user" || hash != nil || strings.Contains(em, "gone") && strings.Contains(em, "@del.test") {
		t.Fatal(name, em, hash)
	}
	again := expect(t, P(t, "POST", "/workspaces/"+a+"/invitations", map[string]any{"email": email, "role": "agent"}), 201)
	_, back, _ := joinURL(t, str(again.Body, "inviteUrl"), "Back")
	if back == goneID {
		t.Fatal("old account reused")
	}
	found := false
	for _, e := range expect(t, P(t, "GET", "/workspaces/"+a+"/activity", nil), 200).L() {
		if str(e, "action") == "account.deleted" && str(e, "data", "email") == email {
			found = true
		}
	}
	if !found {
		t.Fatal("deletion not in activity")
	}
	me := expect(t, P(t, "GET", "/me", nil), 200)
	expect(t, P(t, "DELETE", "/accounts/"+str(me.Body, "userId"), nil), 400)
}

func TestPlatformRenamesWorkspace(t *testing.T) {
	platform(t)
	ws := str(expect(t, P(t, "POST", "/workspaces", map[string]any{"name": "Old name"}), 201).Body, "id")
	inv := expect(t, P(t, "POST", "/workspaces/"+ws+"/invitations", map[string]any{"email": "lead" + uniq() + "@rename.test", "role": "admin"}), 201)
	lead, _, _ := joinURL(t, str(inv.Body, "inviteUrl"), "Lead")
	r := expect(t, P(t, "PATCH", "/workspaces/"+ws, map[string]any{"name": "  Mirsal Support  "}), 200)
	if str(r.Body, "name") != "Mirsal Support" || str(call(t, "GET", "/v1/workspace", opts{token: lead}).Body, "name") != "Mirsal Support" {
		t.Fatal(r.Body)
	}
	act := expect(t, P(t, "GET", "/workspaces/"+ws+"/activity", nil), 200).L()
	if str(act[0], "action") != "workspace.renamed" || str(act[0], "data", "from") != "Old name" || str(act[0], "data", "to") != "Mirsal Support" {
		t.Fatal(act[0])
	}
	expect(t, P(t, "PATCH", "/workspaces/"+ws, map[string]any{"name": "   "}), 400)
	expect(t, call(t, "PATCH", "/v1/platform/workspaces/"+ws, opts{token: lead, body: map[string]any{"name": "x"}}), 401)
}

var _ = fmt.Sprint
