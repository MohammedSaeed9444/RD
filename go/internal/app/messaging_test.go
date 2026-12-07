package app

import (
	"context"
	"fmt"
	"testing"
)

// Mirrors src/test/messaging.test.ts.

type shopEnv struct {
	owner workspace
	app   webApp
}

func newShop(t testing.TB, name string) shopEnv {
	t.Helper()
	owner := signup(t, name)
	// An agent is on duty, so no automatic away replies appear.
	expect(t, call(t, "POST", "/v1/me/availability", opts{token: owner.token, body: map[string]any{"available": true}}), 200)
	return shopEnv{owner: owner, app: createWebApp(t, owner.token)}
}

func (s shopEnv) customer(t testing.TB, sub string, email ...string) string {
	t.Helper()
	claims := map[string]any{"sub": sub, "name": sub}
	if len(email) > 0 {
		claims["email"] = email[0]
	}
	r := expect(t, session(t, s.app, map[string]any{"identityToken": identityToken(s.app, claims)}), 200)
	return str(r.Body, "sessionToken")
}

func start(t testing.TB, sess, body, cid string) res {
	t.Helper()
	return expect(t, call(t, "POST", "/v1/widget/conversations", opts{token: sess, body: map[string]any{"body": body, "clientMessageId": cid}}), 201)
}

func firstReason(t testing.TB, token string) string {
	t.Helper()
	r := expect(t, call(t, "GET", "/v1/contact-reasons", opts{token: token}), 200)
	return str(r.L()[0], "id")
}

func TestRetriedMessageStoredOnce(t *testing.T) {
	s := newShop(t, "Shop")
	sess := s.customer(t, "retry-user")
	body := map[string]any{"body": "My order has not arrived", "clientMessageId": "msg-retry-0001"}
	first := expect(t, call(t, "POST", "/v1/widget/conversations", opts{token: sess, body: body}), 201)
	second := expect(t, call(t, "POST", "/v1/widget/conversations", opts{token: sess, body: body}), 201)
	if str(first.Body, "message", "id") != str(second.Body, "message", "id") || str(first.Body, "conversation", "id") != str(second.Body, "conversation", "id") {
		t.Fatal("retry made a second message or conversation")
	}
	conv := str(first.Body, "conversation", "id")
	reply := map[string]any{"body": "Order 1234", "clientMessageId": "msg-retry-0002"}
	r1 := call(t, "POST", "/v1/widget/conversations/"+conv+"/messages", opts{token: sess, body: reply})
	r2 := call(t, "POST", "/v1/widget/conversations/"+conv+"/messages", opts{token: sess, body: reply})
	if str(r1.Body, "message", "id") != str(r2.Body, "message", "id") {
		t.Fatal("retried reply stored twice")
	}
	if n := sysInt(t, `select count(*) from messages where conversation_id = $1`, conv); n != 2 {
		t.Fatalf("messages = %d", n)
	}
}

func TestRepliesArriveOverSocketNotesStayInternal(t *testing.T) {
	s := newShop(t, "Live")
	sess := s.customer(t, "live-user")
	conv := str(start(t, sess, "Hello?", "live-0001").Body, "conversation", "id")
	widget := dial(t, map[string]string{"sessionToken": sess})
	agent := dial(t, map[string]string{"agentToken": s.owner.token})
	if !widget.connected() || !agent.connected() {
		t.Fatal("sockets refused")
	}
	// The assignee (the only available agent, auto-assigned) gets messages for their conversations.
	expect(t, call(t, "POST", "/v1/conversations/"+conv+"/messages", opts{token: s.owner.token, body: map[string]any{"body": "Note: VIP customer", "isInternal": true}}), 201)
	expect(t, call(t, "POST", "/v1/conversations/"+conv+"/messages", opts{token: s.owner.token, body: map[string]any{"body": "Hi! Looking now."}}), 201)
	got := widget.waitFor(t, named("message.created", func(p map[string]any) bool { return p["body"] == "Hi! Looking now." }))
	if got.Payload["senderType"] != "agent" {
		t.Fatal(got.Payload)
	}
	agent.waitFor(t, named("message.created", func(p map[string]any) bool { return p["body"] == "Note: VIP customer" }))
	if widget.has(func(e sockEvent) bool { return e.Payload["body"] == "Note: VIP customer" }) {
		t.Fatal("internal note leaked to the widget")
	}
	visible := expect(t, call(t, "GET", "/v1/widget/conversations/"+conv+"/messages", opts{token: sess}), 200)
	var bodies []string
	for _, m := range visible.L() {
		bodies = append(bodies, str(m, "body"))
	}
	if fmt.Sprint(bodies) != "[Hello? Hi! Looking now.]" {
		t.Fatal(bodies)
	}
}

func TestInvalidWidgetSessionCannotOpenSocket(t *testing.T) {
	if dial(t, map[string]string{"sessionToken": "ws_bogus"}).connected() {
		t.Fatal("bogus session connected")
	}
	if dial(t, map[string]string{"agentToken": "nope"}).connected() {
		t.Fatal("bogus agent token connected")
	}
}

func TestReplyToOfflineCustomerIsEmailed(t *testing.T) {
	s := newShop(t, "Mail")
	sess := s.customer(t, "offline-user", "offline@example.com")
	conv := str(start(t, sess, "Anyone there?", "offline-0001").Body, "conversation", "id")
	expect(t, call(t, "POST", "/v1/conversations/"+conv+"/messages", opts{token: s.owner.token, body: map[string]any{"body": "Yes, we can help."}}), 201)
	for _, m := range env.app.Mail.Sent() {
		if m.To == "offline@example.com" && m.Text == "Yes, we can help." {
			return
		}
	}
	t.Fatal("no email sent")
}

func TestCustomerReplyReopensResolved(t *testing.T) {
	s := newShop(t, "Reopen")
	sess := s.customer(t, "reopen-user")
	id := str(start(t, sess, "Help", "reopen-0001").Body, "conversation", "id")
	r := expect(t, call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: s.owner.token, body: map[string]any{"to": "resolved", "reasonId": firstReason(t, s.owner.token)}}), 200)
	if str(r.Body, "conversation", "status") != "resolved" {
		t.Fatal(r.Body)
	}
	expect(t, call(t, "POST", "/v1/widget/conversations/"+id+"/messages", opts{token: sess, body: map[string]any{"body": "Still broken", "clientMessageId": "reopen-0002"}}), 201)
	conv := expect(t, call(t, "GET", "/v1/conversations/"+id, opts{token: s.owner.token}), 200)
	if str(conv.Body, "status") != "open" {
		t.Fatal(conv.Body)
	}
	var actor, from, to string
	if err := env.sys.QueryRow(context.Background(), `select actor_type, from_status::text, to_status::text from conversation_events
	  where conversation_id = $1 and kind = 'status' order by created_at desc limit 1`, id).Scan(&actor, &from, &to); err != nil {
		t.Fatal(err)
	}
	if actor != "customer" || from != "resolved" || to != "open" {
		t.Fatal(actor, from, to)
	}
}

func TestMovesOutsideStateMachineRefused(t *testing.T) {
	s := newShop(t, "Moves")
	sess := s.customer(t, "invalid-move")
	id := str(start(t, sess, "Hi", "invalid-0001").Body, "conversation", "id")
	r := call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: s.owner.token, body: map[string]any{"to": "open"}})
	if r.Status != 409 || str(r.Body, "error") != "transition_not_allowed" {
		t.Fatal(r.Status, r.Body)
	}
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: s.owner.token, body: map[string]any{"to": "closed"}}), 400)
}

func TestTicketsPostNotesAndPromptOnLast(t *testing.T) {
	s := newShop(t, "Tickets")
	sess := s.customer(t, "ticket-user")
	conv := str(start(t, sess, "Refund please", "ticket-0001").Body, "conversation", "id")
	t1 := expect(t, call(t, "POST", "/v1/tickets", opts{token: s.owner.token, body: map[string]any{"conversationId": conv, "title": "Refund order 77", "priority": "high"}}), 201)
	t2 := expect(t, call(t, "POST", "/v1/tickets", opts{token: s.owner.token, body: map[string]any{"conversationId": conv, "title": "Fix address"}}), 201)
	if num(t2.Body, "number") != num(t1.Body, "number")+1 {
		t.Fatal("ticket numbers not consecutive")
	}
	first := expect(t, call(t, "POST", "/v1/tickets/"+str(t1.Body, "id")+"/status", opts{token: s.owner.token, body: map[string]any{"to": "resolved"}}), 200)
	if get(first.Body, "promptResolveConversation") != false {
		t.Fatal("another ticket is still open")
	}
	expect(t, call(t, "POST", "/v1/conversations/"+conv+"/status", opts{token: s.owner.token, body: map[string]any{"to": "pending"}}), 200)
	expect(t, call(t, "POST", "/v1/tickets/"+str(t2.Body, "id")+"/status", opts{token: s.owner.token, body: map[string]any{"to": "in_progress"}}), 200)
	last := expect(t, call(t, "POST", "/v1/tickets/"+str(t2.Body, "id")+"/status", opts{token: s.owner.token, body: map[string]any{"to": "resolved"}}), 200)
	if get(last.Body, "promptResolveConversation") != true {
		t.Fatal(last.Body)
	}
	c := expect(t, call(t, "GET", "/v1/conversations/"+conv, opts{token: s.owner.token}), 200)
	if str(c.Body, "status") != "pending" {
		t.Fatal("resolving a ticket changed the conversation")
	}
	notes := map[string]bool{}
	for _, m := range get(c.Body, "messages").([]any) {
		if str(m, "senderType") == "system" {
			notes[str(m, "body")] = true
			if get(m, "isInternal") != true {
				t.Fatal("system note not internal")
			}
		}
	}
	if !notes[fmt.Sprintf("Ticket #%d created: Refund order 77", int(num(t1.Body, "number")))] ||
		!notes[fmt.Sprintf("Ticket #%d moved to In progress", int(num(t2.Body, "number")))] {
		t.Fatal(notes)
	}
	view := expect(t, call(t, "GET", "/v1/widget/conversations/"+conv+"/messages", opts{token: sess}), 200)
	for _, m := range view.L() {
		if str(m, "senderType") == "system" {
			t.Fatal("system note visible to customer")
		}
	}
}

func TestResolvingWithOpenTicketsWarns(t *testing.T) {
	s := newShop(t, "Warn")
	sess := s.customer(t, "warn-user")
	conv := str(start(t, sess, "Bug", "warn-0001").Body, "conversation", "id")
	expect(t, call(t, "POST", "/v1/tickets", opts{token: s.owner.token, body: map[string]any{"conversationId": conv, "title": "Bug in checkout"}}), 201)
	r := expect(t, call(t, "POST", "/v1/conversations/"+conv+"/status", opts{token: s.owner.token, body: map[string]any{"to": "resolved", "reasonId": firstReason(t, s.owner.token)}}), 200)
	if l, _ := get(r.Body, "openTickets").([]any); len(l) != 1 {
		t.Fatal(r.Body)
	}
}

func TestTimersResolveCloseAndLinkNewConversation(t *testing.T) {
	s := newShop(t, "Timers")
	sess := s.customer(t, "timer-user")
	id := str(start(t, sess, "Question", "timer-0001").Body, "conversation", "id")
	ticket := expect(t, call(t, "POST", "/v1/tickets", opts{token: s.owner.token, body: map[string]any{"conversationId": id, "title": "Follow up"}}), 201)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: s.owner.token, body: map[string]any{"to": "pending"}}), 200)
	sysExec(t, `update conversations set pending_since = now() - interval '4 days' where id = $1`, id)
	ctx := context.Background()
	if _, err := env.app.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	status := func() string {
		var s string
		env.sys.QueryRow(ctx, `select status::text from conversations where id = $1`, id).Scan(&s)
		return s
	}
	if status() != "resolved" {
		t.Fatal(status())
	}
	sysExec(t, `update conversations set resolved_at = now() - interval '8 days' where id = $1`, id)
	if _, err := env.app.Sweep(ctx); err != nil {
		t.Fatal(err)
	}
	if status() != "closed" {
		t.Fatal(status())
	}
	if n := sysInt(t, `select count(*) from conversation_events where conversation_id = $1 and actor_type = 'timer'`, id); n != 2 {
		t.Fatal(n)
	}
	after := expect(t, call(t, "POST", "/v1/widget/conversations/"+id+"/messages", opts{token: sess, body: map[string]any{"body": "One more thing", "clientMessageId": "timer-0002"}}), 201)
	if str(after.Body, "conversation", "id") == id || str(after.Body, "conversation", "previousConversationId") != id {
		t.Fatal(after.Body)
	}
	tid := str(ticket.Body, "id")
	expect(t, call(t, "POST", "/v1/tickets/"+tid+"/status", opts{token: s.owner.token, body: map[string]any{"to": "in_progress"}}), 200)
	done := expect(t, call(t, "POST", "/v1/tickets/"+tid+"/status", opts{token: s.owner.token, body: map[string]any{"to": "resolved"}}), 200)
	if get(done.Body, "canNotifyCustomer") != true {
		t.Fatal(done.Body)
	}
	n := expect(t, call(t, "POST", "/v1/tickets/"+tid+"/notify-customer", opts{token: s.owner.token, body: map[string]any{"body": "Fixed!"}}), 201)
	if str(n.Body, "conversation", "previousConversationId") != id {
		t.Fatal(n.Body)
	}
	sysExec(t, `update tickets set resolved_at = now() - interval '8 days' where id = $1`, tid)
	swept, err := env.app.Sweep(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if swept["tickets"] < 1 {
		t.Fatal(swept)
	}
}
