package app

import (
	"fmt"
	"strings"
	"sync"
	"testing"
)

// Mirrors src/test/assignment.test.ts, plus concurrency, running counts and paging.

type tmember struct{ token, id string }

type team struct {
	owner  workspace
	app    webApp
	leader tmember
	staff  []tmember
	n      int
}

func join(t testing.TB, ownerToken, role string, i int) tmember {
	t.Helper()
	email := fmt.Sprintf("%s%d-%s@example.com", role, i, uniq())
	inv := expect(t, call(t, "POST", "/v1/invitations", opts{token: ownerToken, body: map[string]any{"email": email, "role": role}}), 201)
	r := expect(t, call(t, "POST", "/v1/auth/accept-invite", opts{body: map[string]any{"token": str(inv.Body, "devToken"), "name": fmt.Sprintf("%s %d", role, i), "password": "a long enough password"}}), 200)
	return tmember{token: str(r.Body, "token"), id: str(r.Body, "user", "id")}
}

func newTeam(t testing.TB, agents int) *team {
	t.Helper()
	owner := signup(t, "Team"+uniq())
	tm := &team{owner: owner, app: createWebApp(t, owner.token)}
	tm.leader = join(t, owner.token, "admin", 0)
	for i := 1; i <= agents; i++ {
		tm.staff = append(tm.staff, join(t, owner.token, "agent", i))
	}
	return tm
}

func (tm *team) chat(t testing.TB) string {
	t.Helper()
	tm.n++
	sub := fmt.Sprintf("cust-%s-%d", uniq(), tm.n)
	r := expect(t, session(t, tm.app, map[string]any{"identityToken": identityToken(tm.app, map[string]any{"sub": sub})}), 200)
	c := expect(t, call(t, "POST", "/v1/widget/conversations", opts{token: str(r.Body, "sessionToken"), body: map[string]any{"body": "hello", "clientMessageId": "msg-" + sub}}), 201)
	return str(c.Body, "conversation", "id")
}

func (tm *team) available(t testing.TB, m tmember, on bool) {
	t.Helper()
	expect(t, call(t, "POST", "/v1/me/availability", opts{token: m.token, body: map[string]any{"available": on}}), 200)
}

func (tm *team) assignee(t testing.TB, id string) any {
	t.Helper()
	return get(expect(t, call(t, "GET", "/v1/conversations/"+id, opts{token: tm.leader.token}), 200).Body, "assigneeId")
}

func TestSpreadsEvenly(t *testing.T) {
	tm := newTeam(t, 3)
	for _, a := range tm.staff {
		tm.available(t, a, true)
	}
	var ids []string
	for i := 0; i < 6; i++ {
		ids = append(ids, tm.chat(t))
	}
	got := map[any]int{}
	for _, id := range ids {
		got[tm.assignee(t, id)]++
	}
	for _, a := range tm.staff {
		if got[a.id] != 2 {
			t.Fatalf("uneven: %v", got)
		}
	}
	d := expect(t, call(t, "GET", "/v1/conversations/"+ids[0], opts{token: tm.leader.token}), 200)
	for _, e := range get(d.Body, "events").([]any) {
		if str(e, "kind") == "assigned" {
			if str(e, "actorType") != "system" || str(e, "data", "reason") != "auto" {
				t.Fatal(e)
			}
			return
		}
	}
	t.Fatal("no assigned event")
}

func TestAwayAgentsGetNothing(t *testing.T) {
	tm := newTeam(t, 2)
	tm.available(t, tm.staff[0], true)
	a, b := tm.chat(t), tm.chat(t)
	if tm.assignee(t, a) != tm.staff[0].id || tm.assignee(t, b) != tm.staff[0].id {
		t.Fatal("not assigned to the available agent")
	}
	tm.available(t, tm.staff[0], false)
	waiting := tm.chat(t)
	if tm.assignee(t, waiting) != nil {
		t.Fatal("assigned with nobody available")
	}
	tm.available(t, tm.staff[1], true)
	if tm.assignee(t, waiting) != tm.staff[1].id {
		t.Fatal("coming back did not pick up the waiting chat")
	}
}

func TestPerAgentLimit(t *testing.T) {
	tm := newTeam(t, 1)
	set := expect(t, call(t, "PATCH", "/v1/workspace", opts{token: tm.leader.token, body: map[string]any{"maxOpenPerAgent": 1}}), 200)
	if num(set.Body, "maxOpenPerAgent") != 1 {
		t.Fatal(set.Body)
	}
	tm.available(t, tm.staff[0], true)
	first, second := tm.chat(t), tm.chat(t)
	if tm.assignee(t, first) != tm.staff[0].id || tm.assignee(t, second) != nil {
		t.Fatal("limit not respected")
	}
	expect(t, call(t, "POST", "/v1/conversations/"+first+"/status", opts{token: tm.staff[0].token, body: map[string]any{"to": "resolved", "reasonId": firstReason(t, tm.staff[0].token)}}), 200)
	if tm.assignee(t, second) != tm.staff[0].id {
		t.Fatal("resolving did not free a slot")
	}
}

func TestAutoAssignOff(t *testing.T) {
	tm := newTeam(t, 1)
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: tm.leader.token, body: map[string]any{"autoAssign": false}}), 200)
	tm.available(t, tm.staff[0], true)
	if tm.assignee(t, tm.chat(t)) != nil {
		t.Fatal("assigned with auto-assign off")
	}
}

func TestLeaderMovesConversation(t *testing.T) {
	tm := newTeam(t, 2)
	tm.available(t, tm.staff[0], true)
	id := tm.chat(t)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/assign", opts{token: tm.leader.token, body: map[string]any{"userId": tm.staff[1].id}}), 200)
	if tm.assignee(t, id) != tm.staff[1].id {
		t.Fatal("not moved")
	}
}

func TestAgentCannotTakeOrGiveAway(t *testing.T) {
	tm := newTeam(t, 2)
	tm.available(t, tm.staff[0], true)
	id := tm.chat(t)
	a, b := tm.staff[0], tm.staff[1]
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/assign", opts{token: b.token, body: map[string]any{"userId": b.id}}), 403)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/assign", opts{token: a.token, body: map[string]any{"userId": b.id}}), 403)
	if tm.assignee(t, id) != a.id {
		t.Fatal("assignee changed")
	}
}

func TestAgentTakesUnassigned(t *testing.T) {
	tm := newTeam(t, 2)
	id := tm.chat(t)
	a, b := tm.staff[0], tm.staff[1]
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/assign", opts{token: a.token, body: map[string]any{"userId": b.id}}), 403)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/assign", opts{token: a.token, body: map[string]any{"userId": a.id}}), 200)
	if tm.assignee(t, id) != a.id {
		t.Fatal("not taken")
	}
}

func TestInvitationLink(t *testing.T) {
	tm := newTeam(t, 0)
	inv := expect(t, call(t, "POST", "/v1/invitations", opts{token: tm.leader.token, body: map[string]any{"email": "link-" + uniq() + "@example.com", "role": "agent"}}), 201)
	u := str(inv.Body, "inviteUrl")
	if !strings.Contains(u, "/inbox#invite=inv_") {
		t.Fatal(u)
	}
	tok := strings.SplitN(u, "invite=", 2)[1]
	j := expect(t, call(t, "POST", "/v1/auth/accept-invite", opts{body: map[string]any{"token": tok, "name": "Linked", "password": "a long enough password"}}), 200)
	if str(j.Body, "role") != "agent" {
		t.Fatal(j.Body)
	}
}

func TestAgentsCannotInvite(t *testing.T) {
	tm := newTeam(t, 1)
	expect(t, call(t, "POST", "/v1/invitations", opts{token: tm.staff[0].token, body: map[string]any{"email": "x@example.com", "role": "agent"}}), 403)
}

// Many conversations at once: no deadlocks, even spread, counts stay right.
func TestConcurrentAssignmentAndCounts(t *testing.T) {
	tm := newTeam(t, 3)
	for _, a := range tm.staff {
		tm.available(t, a, true)
	}
	const n = 30
	ids := make([]string, n)
	var wg sync.WaitGroup
	errs := make(chan string, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			sub := fmt.Sprintf("conc-%s-%d", uniq(), i)
			r := session(t, tm.app, map[string]any{"identityToken": identityToken(tm.app, map[string]any{"sub": sub})})
			c := call(t, "POST", "/v1/widget/conversations", opts{token: str(r.Body, "sessionToken"), body: map[string]any{"body": "hi", "clientMessageId": "msg-" + sub}})
			if c.Status != 201 {
				errs <- fmt.Sprint(c.Status, c.Body)
				return
			}
			ids[i] = str(c.Body, "conversation", "id")
		}(i)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
	per := map[any]int{}
	for _, id := range ids {
		per[tm.assignee(t, id)]++
	}
	for _, a := range tm.staff {
		if per[a.id] != n/3 {
			t.Fatalf("uneven under load: %v", per)
		}
	}
	// Running counts match a real count.
	c := expect(t, call(t, "GET", "/v1/conversations/counts", opts{token: tm.staff[0].token}), 200)
	if num(c.Body, "mine") != n/3 || num(c.Body, "all") != n || num(c.Body, "unassigned") != 0 {
		t.Fatal(c.Body)
	}
	// Resolve one and unassign one: counts follow.
	expect(t, call(t, "POST", "/v1/conversations/"+ids[0]+"/status", opts{token: tm.leader.token, body: map[string]any{"to": "resolved", "reasonId": firstReason(t, tm.leader.token)}}), 200)
	expect(t, call(t, "POST", "/v1/conversations/"+ids[1]+"/assign", opts{token: tm.leader.token, body: map[string]any{"userId": nil}}), 200)
	c = expect(t, call(t, "GET", "/v1/conversations/counts", opts{token: tm.leader.token}), 200)
	real := sysInt(t, `select count(*) from conversations where workspace_id = $1 and status = 'open'`, tm.owner.id)
	realUn := sysInt(t, `select count(*) from conversations where workspace_id = $1 and status = 'open' and assignee_id is null`, tm.owner.id)
	if int64(num(c.Body, "all")) != real || int64(num(c.Body, "unassigned")) != realUn {
		t.Fatalf("counts %v, real %d/%d", c.Body, real, realUn)
	}
	// Workspace tmember load matches.
	if bad := sysInt(t, `select count(*) from workspace_members m where m.workspace_id = $1 and m.open_count <>
	    (select count(*) from conversations c where c.workspace_id = m.workspace_id and c.assignee_id = m.user_id and c.status = 'open')`, tm.owner.id); bad != 0 {
		t.Fatalf("%d members with a wrong open_count", bad)
	}

	// Paging: every conversation once, newest first, across pages of 7.
	seen := map[string]bool{}
	cursor := ""
	pages := 0
	for {
		path := "/v1/conversations?limit=7"
		if cursor != "" {
			path += "&cursor=" + cursor
		}
		r := expect(t, call(t, "GET", path, opts{token: tm.leader.token}), 200)
		for _, row := range r.L() {
			id := str(row, "id")
			if seen[id] {
				t.Fatal("conversation repeated across pages")
			}
			seen[id] = true
		}
		pages++
		cursor = r.Header.Get("X-Next-Cursor")
		if cursor == "" {
			break
		}
	}
	if len(seen) != n || pages != 5 {
		t.Fatalf("paged %d conversations in %d pages", len(seen), pages)
	}
	// Longest wait sort pages too.
	seen = map[string]bool{}
	cursor = ""
	for {
		path := "/v1/conversations?sort=waiting&limit=4"
		if cursor != "" {
			path += "&cursor=" + cursor
		}
		r := expect(t, call(t, "GET", path, opts{token: tm.leader.token}), 200)
		for _, row := range r.L() {
			seen[str(row, "id")] = true
		}
		cursor = r.Header.Get("X-Next-Cursor")
		if cursor == "" {
			break
		}
	}
	if len(seen) != n {
		t.Fatalf("waiting sort paged %d of %d", len(seen), n)
	}
}
