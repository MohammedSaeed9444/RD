package app

import (
	"context"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"rd/internal/core"
)

// Mirrors src/test/features.test.ts, src/test/workspaces.test.ts and
// src/test/widget-profile.test.ts.

type store struct {
	owner  workspace
	app    webApp
	agent  tmember
	reason string
}

func newStore(t *testing.T) store {
	t.Helper()
	owner := signup(t, "Store")
	app := createWebApp(t, owner.token)
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: owner.token, body: map[string]any{"autoAssign": false}}), 200)
	return store{owner: owner, app: app, agent: join(t, owner.token, "agent", 1), reason: firstReason(t, owner.token)}
}

func (s store) customer(t *testing.T, sub string) string {
	t.Helper()
	return str(expect(t, session(t, s.app, map[string]any{"identityToken": identityToken(s.app, map[string]any{"sub": sub + "-" + uniq(), "name": sub})}), 200).Body, "sessionToken")
}

func (s store) chat(t *testing.T, sess, text string) string {
	t.Helper()
	return str(start(t, sess, text, "msg-"+uniq()).Body, "conversation", "id")
}

func (s store) available(t *testing.T, on bool) {
	t.Helper()
	expect(t, call(t, "POST", "/v1/me/availability", opts{token: s.owner.token, body: map[string]any{"available": on}}), 200)
}

func (s store) resolve(t *testing.T, conv string) {
	t.Helper()
	expect(t, call(t, "POST", "/v1/conversations/"+conv+"/status", opts{token: s.owner.token, body: map[string]any{"to": "resolved", "reasonId": s.reason}}), 200)
}

func widgetMessages(t *testing.T, sess, conv string) [][2]string {
	t.Helper()
	var out [][2]string
	for _, m := range expect(t, call(t, "GET", "/v1/widget/conversations/"+conv+"/messages", opts{token: sess}), 200).L() {
		out = append(out, [2]string{str(m, "senderType"), str(m, "body")})
	}
	return out
}

func TestBusinessHoursIsWithin(t *testing.T) {
	bh := loadBusinessHours([]byte(`{"timezone":"Asia/Dubai","days":{"mon":[{"start":"09:00","end":"17:00"}]}}`))
	at := func(s string) time.Time { v, _ := time.Parse(time.RFC3339, s); return v }
	for s, want := range map[string]bool{
		"2025-12-01T06:00:00Z": true,  // 10:00 in Dubai
		"2025-12-01T04:30:00Z": false, // before opening
		"2025-12-01T13:00:00Z": false, // the end time is exclusive
		"2025-12-02T06:00:00Z": false, // Tuesday has no hours
	} {
		if bh.IsWithin(at(s)) != want {
			t.Fatal(s)
		}
	}
	if !(*BusinessHours)(nil).IsWithin(time.Now()) {
		t.Fatal("no hours means always open")
	}
}

func TestBusinessHoursValidated(t *testing.T) {
	s := newStore(t)
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: s.owner.token, body: map[string]any{"businessHours": map[string]any{"timezone": "Mars/Base", "days": map[string]any{}}}}), 400)
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: s.owner.token, body: map[string]any{"businessHours": map[string]any{"timezone": "UTC", "days": map[string]any{"mon": []any{map[string]any{"start": "17:00", "end": "09:00"}}}}}}), 400)
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: s.agent.token, body: map[string]any{"greeting": "hi"}}), 403)
}

func TestAwayReplies(t *testing.T) {
	s := newStore(t)
	online := func(sess string) bool {
		return get(expect(t, call(t, "GET", "/v1/widget/config", opts{token: sess}), 200).Body, "online") == true
	}

	// With nobody available, the customer gets the away message once.
	s.available(t, false)
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: s.owner.token, body: map[string]any{"awayMessage": "We are away, back at 9."}}), 200)
	sess := s.customer(t, "away-1")
	if online(sess) {
		t.Fatal("online with nobody available")
	}
	conv := s.chat(t, sess, "Hello?")
	expect(t, call(t, "POST", "/v1/widget/conversations/"+conv+"/messages", opts{token: sess, body: map[string]any{"body": "Anyone?", "clientMessageId": "away-" + uniq()}}), 201)
	want := [][2]string{{"customer", "Hello?"}, {"system", "We are away, back at 9."}, {"customer", "Anyone?"}}
	if got := widgetMessages(t, sess, conv); !reflect.DeepEqual(got, want) {
		t.Fatal(got)
	}

	// Outside business hours, even with an agent available.
	s.available(t, true)
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: s.owner.token, body: map[string]any{"businessHours": map[string]any{"timezone": "UTC", "days": map[string]any{}}}}), 200)
	sess = s.customer(t, "away-2")
	if online(sess) {
		t.Fatal("online outside hours")
	}
	systems := 0
	for _, m := range widgetMessages(t, sess, s.chat(t, sess, "Hi")) {
		if m[0] == "system" {
			systems++
		}
	}
	if systems != 1 {
		t.Fatal(systems)
	}

	// Inside hours with an agent available: no away message.
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: s.owner.token, body: map[string]any{"businessHours": nil}}), 200)
	sess = s.customer(t, "away-3")
	if !online(sess) {
		t.Fatal("offline inside hours")
	}
	if got := widgetMessages(t, sess, s.chat(t, sess, "Hi")); len(got) != 1 {
		t.Fatal(got)
	}
}

func TestSavedReplies(t *testing.T) {
	s := newStore(t)
	created := expect(t, call(t, "POST", "/v1/canned-responses", opts{token: s.owner.token, body: map[string]any{"title": "Refund", "shortcut": "refund", "body": "Hi {{customer.name}}, your refund is on its way."}}), 201)
	dup := expect(t, call(t, "POST", "/v1/canned-responses", opts{token: s.agent.token, body: map[string]any{"title": "Other", "shortcut": "refund", "body": "x"}}), 409)
	if str(dup.Body, "error") != "shortcut_taken" {
		t.Fatal(dup.Body)
	}
	expect(t, call(t, "POST", "/v1/canned-responses", opts{token: s.agent.token, body: map[string]any{"title": "Bad", "shortcut": "Has Spaces", "body": "x"}}), 400)
	mine := expect(t, call(t, "POST", "/v1/canned-responses", opts{token: s.agent.token, body: map[string]any{"title": "Hello", "shortcut": "hello", "body": "Hello!"}}), 201)
	expect(t, call(t, "DELETE", "/v1/canned-responses/"+str(created.Body, "id"), opts{token: s.agent.token}), 403)
	expect(t, call(t, "DELETE", "/v1/canned-responses/"+str(mine.Body, "id"), opts{token: s.agent.token}), 200)
	list := expect(t, call(t, "GET", "/v1/canned-responses", opts{token: s.agent.token}), 200).L()
	if len(list) != 1 || str(list[0], "shortcut") != "refund" {
		t.Fatal(list)
	}
	other := signup(t, "Elsewhere")
	if l := expect(t, call(t, "GET", "/v1/canned-responses", opts{token: other.token}), 200).L(); len(l) != 0 {
		t.Fatal(l)
	}
}

func TestLabels(t *testing.T) {
	s := newStore(t)
	expect(t, call(t, "POST", "/v1/labels", opts{token: s.agent.token, body: map[string]any{"name": "billing"}}), 403)
	billing := str(expect(t, call(t, "POST", "/v1/labels", opts{token: s.owner.token, body: map[string]any{"name": "billing", "color": "blue"}}), 201).Body, "id")
	if str(call(t, "POST", "/v1/labels", opts{token: s.owner.token, body: map[string]any{"name": "Billing"}}).Body, "error") != "label_exists" {
		t.Fatal("duplicate label accepted")
	}
	tagged := s.chat(t, s.customer(t, "label-1"), "Invoice wrong")
	s.chat(t, s.customer(t, "label-2"), "Login issue")
	add := expect(t, call(t, "PUT", "/v1/conversations/"+tagged+"/labels/"+billing, opts{token: s.agent.token}), 200)
	if ls := get(add.Body, "labels").([]any); len(ls) != 1 || str(ls[0], "name") != "billing" {
		t.Fatal(add.Body)
	}
	expect(t, call(t, "PUT", "/v1/conversations/"+tagged+"/labels/"+billing, opts{token: s.agent.token}), 200)
	filtered := expect(t, call(t, "GET", "/v1/conversations?label="+billing, opts{token: s.agent.token}), 200).L()
	if len(filtered) != 1 || str(filtered[0], "id") != tagged || str(get(filtered[0], "labels").([]any)[0], "color") != "blue" {
		t.Fatal(filtered)
	}
	expect(t, call(t, "DELETE", "/v1/conversations/"+tagged+"/labels/"+billing, opts{token: s.agent.token}), 200)
	if l := expect(t, call(t, "GET", "/v1/conversations?label="+billing, opts{token: s.agent.token}), 200).L(); len(l) != 0 {
		t.Fatal(l)
	}

	other := signup(t, "Other")
	foreign := str(expect(t, call(t, "POST", "/v1/labels", opts{token: other.token, body: map[string]any{"name": "vip"}}), 201).Body, "id")
	conv := s.chat(t, s.customer(t, "label-3"), "Hi")
	r := expect(t, call(t, "PUT", "/v1/conversations/"+conv+"/labels/"+foreign, opts{token: s.owner.token}), 404)
	if str(r.Body, "error") != "label_not_found" {
		t.Fatal(r.Body)
	}
}

func TestRatings(t *testing.T) {
	s := newStore(t)
	rate := func(sess, conv string, body map[string]any) res {
		return call(t, "POST", "/v1/widget/conversations/"+conv+"/rating", opts{token: sess, body: body})
	}
	sess := s.customer(t, "csat-1")
	conv := s.chat(t, sess, "Help")
	expect(t, call(t, "POST", "/v1/conversations/"+conv+"/assign", opts{token: s.owner.token, body: map[string]any{"userId": s.owner.userID}}), 200)
	if r := expect(t, rate(sess, conv, map[string]any{"rating": 5}), 409); str(r.Body, "error") != "not_resolved" {
		t.Fatal(r.Body)
	}
	s.resolve(t, conv)
	if l := expect(t, call(t, "GET", "/v1/widget/conversations", opts{token: sess}), 200).L(); get(l[0], "rated") != false {
		t.Fatal(l[0])
	}
	expect(t, rate(sess, conv, map[string]any{"rating": 4, "comment": "Quick, thanks"}), 201)
	if r := expect(t, rate(sess, conv, map[string]any{"rating": 1}), 409); str(r.Body, "error") != "already_rated" {
		t.Fatal(r.Body)
	}
	expect(t, rate(sess, conv, map[string]any{"rating": 6}), 400)

	other := s.customer(t, "csat-2")
	conv2 := s.chat(t, other, "Help")
	s.resolve(t, conv2)
	expect(t, rate(other, conv2, map[string]any{"rating": 2}), 201)

	rep := expect(t, call(t, "GET", "/v1/reports/csat?days=30", opts{token: s.owner.token}), 200).Body
	if num(rep, "responses") != 2 || num(rep, "average") != 3 || num(rep, "satisfiedPercent") != 50 {
		t.Fatal(rep)
	}
	var mine any
	for _, r := range get(rep, "recent").([]any) {
		if str(r, "conversationId") == conv {
			mine = r
		}
	}
	if str(mine, "assigneeId") != s.owner.userID || str(mine, "comment") != "Quick, thanks" {
		t.Fatal(mine)
	}
	if num(expect(t, call(t, "GET", "/v1/conversations/"+conv, opts{token: s.owner.token}), 200).Body, "csat", "rating") != 4 {
		t.Fatal("csat not on the conversation")
	}

	// Someone else's conversation cannot be rated, and ratings cannot be edited.
	a := s.customer(t, "csat-3")
	conv3 := s.chat(t, a, "Help")
	s.resolve(t, conv3)
	expect(t, rate(s.customer(t, "csat-4"), conv3, map[string]any{"rating": 1}), 404)
	err := env.app.DB.Tenant(context.Background(), s.owner.id, func(tx *core.Tx) error {
		_, err := tx.Exec(`update csat_responses set rating = 5`)
		return err
	})
	if err == nil || !strings.Contains(err.Error(), "permission denied") {
		t.Fatal("ratings editable:", err)
	}

	// Ratings can be turned off.
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: s.owner.token, body: map[string]any{"csatEnabled": false}}), 200)
	s5 := s.customer(t, "csat-5")
	conv5 := s.chat(t, s5, "Help")
	s.resolve(t, conv5)
	if r := expect(t, rate(s5, conv5, map[string]any{"rating": 5}), 409); str(r.Body, "error") != "ratings_disabled" {
		t.Fatal(r.Body)
	}
}

func TestThreadShowsActivity(t *testing.T) {
	s := newStore(t)
	s.available(t, true)
	sess := s.customer(t, "activity-1")
	conv := s.chat(t, sess, "Hi")
	for range 2 { // the second time changes nothing and is not logged
		expect(t, call(t, "POST", "/v1/conversations/"+conv+"/assign", opts{token: s.owner.token, body: map[string]any{"userId": s.owner.userID}}), 200)
	}
	label := str(expect(t, call(t, "POST", "/v1/labels", opts{token: s.owner.token, body: map[string]any{"name": "activity-test"}}), 201).Body, "id")
	expect(t, call(t, "PUT", "/v1/conversations/"+conv+"/labels/"+label, opts{token: s.agent.token}), 200)
	s.resolve(t, conv)
	expect(t, call(t, "POST", "/v1/widget/conversations/"+conv+"/messages", opts{token: sess, body: map[string]any{"body": "one more", "clientMessageId": "activity-" + uniq()}}), 201)

	d := expect(t, call(t, "GET", "/v1/conversations/"+conv, opts{token: s.owner.token}), 200).Body
	var got [][3]string
	for _, e := range get(d, "events").([]any) {
		v := str(e, "toStatus")
		if v == "" {
			v = str(e, "data", "assigneeId")
		}
		if v == "" {
			v = str(e, "data", "name")
		}
		got = append(got, [3]string{str(e, "kind"), str(e, "actorType"), v})
	}
	want := [][3]string{
		{"status", "customer", "open"},
		{"assigned", "agent", s.owner.userID},
		{"label_added", "agent", "activity-test"},
		{"status", "agent", "resolved"},
		{"status", "customer", "open"},
	}
	if !reflect.DeepEqual(got, want) || str(d, "app", "name") != "Web app" {
		t.Fatal(got, get(d, "app"))
	}
}

func TestViewCountsWaitSortAppFilter(t *testing.T) {
	s := newStore(t)
	counts := func() map[string]any {
		return expect(t, call(t, "GET", "/v1/conversations/counts", opts{token: s.owner.token}), 200).M()
	}
	before := counts()
	waiting := s.chat(t, s.customer(t, "wait-1"), "First, still waiting")
	time.Sleep(20 * time.Millisecond)
	answered := s.chat(t, s.customer(t, "wait-2"), "Second")
	expect(t, call(t, "POST", "/v1/conversations/"+answered+"/messages", opts{token: s.owner.token, body: map[string]any{"body": "Answered"}}), 201)
	after := counts()
	if num(after, "all") != num(before, "all")+2 || num(after, "unassigned") != num(before, "unassigned")+2 {
		t.Fatal(before, after)
	}
	byWait := expect(t, call(t, "GET", "/v1/conversations?status=open&sort=waiting", opts{token: s.owner.token}), 200).L()
	iw, ia := -1, -1
	for i, c := range byWait {
		switch str(c, "id") {
		case waiting:
			iw = i
		case answered:
			ia = i
			if str(c, "lastSender") != "agent" || str(c, "appName") != "Web app" {
				t.Fatal(c)
			}
		}
	}
	if iw < 0 || ia < 0 || iw > ia {
		t.Fatal("a customer waiting for a reply comes first", iw, ia)
	}
	second := createWebApp(t, s.owner.token)
	if l := expect(t, call(t, "GET", "/v1/conversations?app="+second.id, opts{token: s.owner.token}), 200).L(); len(l) != 0 {
		t.Fatal(l)
	}
}

func TestReplyState(t *testing.T) {
	s := newStore(t)
	sess := s.customer(t, "dot-1")
	conv := s.chat(t, sess, "Hello?")
	state := func() any {
		for _, c := range expect(t, call(t, "GET", "/v1/conversations?status=open", opts{token: s.owner.token}), 200).L() {
			if str(c, "id") == conv {
				return get(c, "replyState")
			}
		}
		t.Fatal("not listed")
		return nil
	}
	reply := func(body string, internal bool) {
		expect(t, call(t, "POST", "/v1/conversations/"+conv+"/messages", opts{token: s.owner.token, body: map[string]any{"body": body, "isInternal": internal}}), 201)
	}
	if v := state(); v != "unanswered" {
		t.Fatal(v)
	}
	reply("Internal note", true)
	if v := state(); v != "unanswered" {
		t.Fatal("an internal note is not a reply", v)
	}
	reply("Hi, how can I help?", false)
	if v := state(); v != nil {
		t.Fatal(v)
	}
	time.Sleep(5 * time.Millisecond)
	expect(t, call(t, "POST", "/v1/widget/conversations/"+conv+"/messages", opts{token: sess, body: map[string]any{"body": "One more thing", "clientMessageId": "dot-" + uniq()}}), 201)
	if v := state(); v != "awaiting_reply" {
		t.Fatal(v)
	}
	reply("Sure", false)
	if v := state(); v != nil {
		t.Fatal(v)
	}
}

func TestContactDetails(t *testing.T) {
	s := newStore(t)
	r := expect(t, session(t, s.app, map[string]any{
		"identityToken": identityToken(s.app, map[string]any{"sub": "contact-" + uniq(), "name": "Wael"}),
		"context":       map[string]any{"locale": "ar-IQ", "language": "ar", "timeZone": "Asia/Baghdad"},
	}), 200)
	conv := s.chat(t, str(r.Body, "sessionToken"), "مرحبا")
	d := expect(t, call(t, "GET", "/v1/conversations/"+conv, opts{token: s.agent.token}), 200).Body
	cu := get(d, "customer")
	if str(cu, "attributes", "locale") != "ar-IQ" || str(cu, "attributes", "timeZone") != "Asia/Baghdad" || str(cu, "attributes", "language") != "ar" {
		t.Fatal(cu)
	}
	if str(get(d, "messages").([]any)[0], "body") != "مرحبا" {
		t.Fatal(get(d, "messages"))
	}
	id := str(cu, "id")
	patch := func(token string, body map[string]any) res {
		return call(t, "PATCH", "/v1/customers/"+id, opts{token: token, body: body})
	}
	expect(t, patch(s.agent.token, map[string]any{"phone": "call me maybe"}), 400)
	ok := expect(t, patch(s.agent.token, map[string]any{"phone": "+964 770 000 0000", "email": "wael@example.com", "attributes": map[string]any{"city": "Baghdad"}}), 200).Body
	if str(ok, "attributes", "phone") != "+964 770 000 0000" || str(ok, "attributes", "city") != "Baghdad" ||
		str(ok, "attributes", "locale") != "ar-IQ" || str(ok, "name") != "Wael" {
		t.Fatal(ok)
	}
	removed := expect(t, patch(s.agent.token, map[string]any{"attributes": map[string]any{"city": nil}}), 200).Body
	if _, there := get(removed, "attributes").(map[string]any)["city"]; there {
		t.Fatal(removed)
	}
	expect(t, patch(signup(t, "Snoop").token, map[string]any{"name": "x"}), 404)
}

func TestTicketFields(t *testing.T) {
	s := newStore(t)
	conv := s.chat(t, s.customer(t, "ticket-fields"), "My ride was charged twice")
	reasons := expect(t, call(t, "GET", "/v1/contact-reasons", opts{token: s.owner.token}), 200).L()
	rname := str(reasons[0], "name")
	r := expect(t, call(t, "POST", "/v1/tickets", opts{token: s.owner.token, body: map[string]any{
		"conversationId": conv, "contactReasonId": str(reasons[0], "id"), "userType": "driver", "city": "Baghdad",
		"description": "Charged twice for one ride", "rideId": "R-4821", "status": "in_progress", "customerRef": "C-77", "driverRef": "D-12",
	}}), 201)
	if str(r.Body, "title") != rname+" · Ride R-4821" {
		t.Fatal(r.Body)
	}
	tk := expect(t, call(t, "GET", "/v1/tickets/"+str(r.Body, "id"), opts{token: s.owner.token}), 200).Body
	var got []string
	for _, k := range []string{"contactReason", "userType", "city", "description", "rideId", "status", "customerRef", "driverRef"} {
		got = append(got, str(tk, k))
	}
	if strings.Join(got, "|") != rname+"|driver|Baghdad|Charged twice for one ride|R-4821|in_progress|C-77|D-12" {
		t.Fatal(got)
	}
	if findBy(expect(t, call(t, "GET", "/v1/tickets?q=R-4821", opts{token: s.owner.token}), 200).Body, str(tk, "id")) == nil {
		t.Fatal("tickets can be found by ride ID")
	}

	post := func(body map[string]any) res {
		return call(t, "POST", "/v1/tickets", opts{token: s.owner.token, body: body})
	}
	if r := expect(t, post(map[string]any{"city": "Basra"}), 400); str(r.Body, "error") != "title_or_reason_required" {
		t.Fatal(r.Body)
	}
	if r := expect(t, post(map[string]any{"contactReasonId": "01a00000-0000-7000-8000-000000000000"}), 400); str(r.Body, "error") != "unknown_reason" {
		t.Fatal(r.Body)
	}
	expect(t, post(map[string]any{"title": "x", "userType": "passenger"}), 400)
	expect(t, post(map[string]any{"title": "x", "city": "Erbil"}), 400)
	done := expect(t, post(map[string]any{"title": "Already sorted", "status": "resolved"}), 201).Body
	if str(done, "status") != "resolved" || get(done, "resolvedAt") == nil {
		t.Fatal(done)
	}
}

func TestReadReceipts(t *testing.T) {
	s := newStore(t)
	sess := s.customer(t, "read-1")
	conv := s.chat(t, sess, "Hi")
	widget := dial(t, map[string]string{"sessionToken": sess})
	defer widget.Close()
	agent := dial(t, map[string]string{"agentToken": s.owner.token})
	defer agent.Close()
	time.Sleep(100 * time.Millisecond)

	expect(t, call(t, "GET", "/v1/conversations/"+conv, opts{token: s.owner.token}), 200)
	byAgent := widget.waitFor(t, func(e sockEvent) bool { return e.Name == "conversation.read" })
	if byAgent.Payload["by"] != "agent" {
		t.Fatal(byAgent)
	}
	call(t, "POST", "/v1/widget/conversations/"+conv+"/read", opts{token: sess})
	byCustomer := agent.waitFor(t, func(e sockEvent) bool { return e.Name == "conversation.read" && e.Payload["by"] == "customer" })
	if byCustomer.Payload["conversationId"] != conv {
		t.Fatal(byCustomer)
	}
	if get(expect(t, call(t, "GET", "/v1/conversations/"+conv, opts{token: s.owner.token}), 200).Body, "customerLastRead") == nil {
		t.Fatal("customerLastRead missing")
	}
}

func TestTypingIndicators(t *testing.T) {
	s := newStore(t)
	sess := s.customer(t, "typing-1")
	conv := s.chat(t, sess, "Hi")
	widget := dial(t, map[string]string{"sessionToken": sess})
	defer widget.Close()
	other := dial(t, map[string]string{"sessionToken": s.customer(t, "typing-2")})
	defer other.Close()
	owner := dial(t, map[string]string{"agentToken": s.owner.token})
	defer owner.Close()
	helper := dial(t, map[string]string{"agentToken": s.agent.token})
	defer helper.Close()
	time.Sleep(100 * time.Millisecond)
	// Unlike Node (whole workspace), typing goes only to tabs that opened the
	// conversation and to its assignee: the owner opens it first.
	expect(t, call(t, "GET", "/v1/conversations/"+conv, opts{token: s.owner.token}), 200)
	typing := func(e sockEvent) bool { return e.Name == "typing" }

	widget.emit("typing", map[string]any{"conversationId": conv, "typing": true})
	seen := owner.waitFor(t, typing)
	if !reflect.DeepEqual(seen.Payload, map[string]any{"conversationId": conv, "who": "customer", "typing": true}) {
		t.Fatal(seen.Payload)
	}
	helper.emit("typing", map[string]any{"conversationId": conv, "typing": true})
	toCustomer := widget.waitFor(t, typing)
	if !reflect.DeepEqual(toCustomer.Payload, map[string]any{"conversationId": conv, "who": "agent", "typing": true}) {
		t.Fatal(toCustomer.Payload)
	}
	owner.waitFor(t, func(e sockEvent) bool { return typing(e) && e.Payload["who"] == "agent" })

	// Another customer cannot fake typing on this conversation.
	owner.mu.Lock()
	owner.events = nil
	owner.mu.Unlock()
	other.emit("typing", map[string]any{"conversationId": conv, "typing": true})
	time.Sleep(300 * time.Millisecond)
	if owner.has(typing) || other.has(typing) {
		t.Fatal("typing leaked")
	}
}

func TestSwitchingWorkspace(t *testing.T) {
	email := "leader-" + uniq() + "@example.com"
	password := "leader long password"
	first := expect(t, call(t, "POST", "/v1/auth/signup", opts{body: map[string]any{"email": email, "name": "Leader", "password": password, "workspaceName": "First Co"}}), 201).Body
	firstID, leaderID := str(first, "workspaceId"), str(first, "user", "id")
	second := signup(t, "SecondCo")
	stranger := signup(t, "ThirdCo")

	inv := expect(t, call(t, "POST", "/v1/invitations", opts{token: second.token, body: map[string]any{"email": email, "role": "admin"}}), 201)
	expect(t, call(t, "POST", "/v1/auth/accept-invite", opts{body: map[string]any{"token": str(inv.Body, "devToken"), "name": "Leader", "password": password}}), 200)

	app := createWebApp(t, second.token)
	conv := str(start(t, str(expect(t, session(t, app, nil), 200).Body, "sessionToken"), "Good morning", "switch-"+uniq()).Body, "conversation", "id")
	expect(t, call(t, "POST", "/v1/conversations/"+conv+"/assign", opts{token: second.token, body: map[string]any{"userId": leaderID}}), 200)

	login := expect(t, call(t, "POST", "/v1/auth/login", opts{body: map[string]any{"email": email, "password": password}}), 200).Body
	tok := str(login, "token")
	if str(login, "workspaceId") != firstID {
		t.Fatal(login)
	}
	inFirst, _ := json.Marshal(expect(t, call(t, "GET", "/v1/conversations?view=all", opts{token: tok}), 200).Body)
	if strings.Contains(string(inFirst), conv) {
		t.Fatal("conversation visible in the other workspace")
	}
	summary := func(token string) []string {
		var out []string
		for _, w := range expect(t, call(t, "GET", "/v1/me/workspaces", opts{token: token}), 200).L() {
			b, _ := json.Marshal([]any{get(w, "name"), get(w, "current"), get(w, "openMine")})
			out = append(out, string(b))
		}
		return out
	}
	if got := strings.Join(summary(tok), ","); got != `["First Co",true,0],["SecondCo",false,1]` {
		t.Fatal(got)
	}
	switchTo := func(token, ws string) res {
		return call(t, "POST", "/v1/auth/switch-workspace", opts{token: token, body: map[string]any{"workspaceId": ws}})
	}
	sw := expect(t, switchTo(tok, second.id), 200).Body
	if str(sw, "workspaceId") != second.id || str(sw, "role") != "admin" {
		t.Fatal(sw)
	}
	inSecond, _ := json.Marshal(expect(t, call(t, "GET", "/v1/conversations?view=mine", opts{token: str(sw, "token")}), 200).Body)
	if !strings.Contains(string(inSecond), conv) {
		t.Fatal("conversation missing after switching")
	}
	if got := summary(str(sw, "token")); !strings.Contains(strings.Join(got, ","), `["SecondCo",true,`) {
		t.Fatal(got)
	}
	back := expect(t, call(t, "POST", "/v1/auth/login", opts{body: map[string]any{"email": email, "password": password, "workspaceId": second.id}}), 200).Body
	if str(back, "workspaceId") != second.id {
		t.Fatal(back)
	}
	if r := expect(t, switchTo(tok, stranger.id), 403); str(r.Body, "error") != "no_workspace" {
		t.Fatal(r.Body)
	}
	expect(t, switchTo(tok, "nope"), 400)
	expect(t, switchTo("", second.id), 401)

	expect(t, call(t, "DELETE", "/v1/members/"+leaderID, opts{token: second.token}), 200)
	if r := expect(t, switchTo(tok, second.id), 403); str(r.Body, "error") != "no_workspace" {
		t.Fatal(r.Body)
	}
	if got := summary(tok); len(got) != 1 || !strings.HasPrefix(got[0], `["First Co"`) {
		t.Fatal(got)
	}
}

func TestWebsiteProfile(t *testing.T) {
	owner := signup(t, "Profiles")
	app := createWebApp(t, owner.token)
	s := expect(t, session(t, app, map[string]any{"profile": map[string]any{"name": "سارة أحمد", "email": "sara@example.com", "username": "sara_a"}}), 200).Body
	if str(s, "customer", "kind") != "guest" || str(s, "customer", "name") != "سارة أحمد" {
		t.Fatal(s)
	}
	conv := str(start(t, str(s, "sessionToken"), "مرحبا", "p-"+uniq()).Body, "conversation", "id")
	d := expect(t, call(t, "GET", "/v1/conversations/"+conv, opts{token: owner.token}), 200).Body
	if str(d, "customer", "name") != "سارة أحمد" || str(d, "customer", "email") != "sara@example.com" || str(d, "customer", "attributes", "username") != "sara_a" {
		t.Fatal(get(d, "customer"))
	}
	guest := str(s, "guestToken")
	if n := str(expect(t, session(t, app, map[string]any{"guestToken": guest}), 200).Body, "customer", "name"); n != "سارة أحمد" {
		t.Fatal("coming back without a profile lost the name:", n)
	}
	if n := str(expect(t, session(t, app, map[string]any{"guestToken": guest, "profile": map[string]any{"name": "Sara"}}), 200).Body, "customer", "name"); n != "Sara" {
		t.Fatal(n)
	}

	// A signed identity token wins over the website profile.
	id := expect(t, session(t, app, map[string]any{"identityToken": identityToken(app, map[string]any{"sub": "u-" + uniq(), "name": "Verified Name"}), "profile": map[string]any{"name": "Someone Else"}}), 200).Body
	if str(id, "customer", "kind") != "identified" || str(id, "customer", "name") != "Verified Name" {
		t.Fatal(id)
	}

	expect(t, session(t, app, map[string]any{"profile": map[string]any{"email": "not-an-email"}}), 400)
}

func TestUUIDv7StrictlyIncreasing(t *testing.T) {
	prev := core.UUIDv7()
	for range 20000 { // several thousand per millisecond, past the 12-bit counter
		id := core.UUIDv7()
		if id <= prev {
			t.Fatal(prev, id)
		}
		prev = id
	}
}

// The away reply always comes after the customer's message that caused it,
// though both are written in one transaction with the same created_at.
func TestAwayReplyAfterCustomerMessage(t *testing.T) {
	s := newStore(t)
	s.available(t, false) // nobody available: away reply at any time of day
	for i := range 15 {
		sess := s.customer(t, "order")
		conv := s.chat(t, sess, "first")
		want := [][2]string{{"customer", "first"}, {"system", ""}}
		got := widgetMessages(t, sess, conv)
		if len(got) != 2 || got[0] != want[0] || got[1][0] != "system" {
			t.Fatal(i, got)
		}
		d := expect(t, call(t, "GET", "/v1/conversations/"+conv, opts{token: s.owner.token}), 200).Body
		if ms := get(d, "messages").([]any); str(ms[0], "senderType") != "customer" || str(ms[1], "senderType") != "system" {
			t.Fatal(i, ms)
		}
	}
}
