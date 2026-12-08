package app

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"testing"
	"time"
)

// Mirrors src/test/analytics.test.ts, and checks that folding events into the
// hourly rollups changes no figure.

func today() string { return time.Now().UTC().Format("2006-01-02") }
func aq(extra string) string {
	return "from=" + today() + "&to=" + today() + "&tz=UTC" + extra
}

func TestBusinessHoursClock(t *testing.T) {
	wd := []BusinessRange{{Start: "09:00", End: "17:00"}}
	bh := loadBusinessHours([]byte(`{"timezone":"Asia/Baghdad","days":{"mon":[{"start":"09:00","end":"17:00"}],"tue":[{"start":"09:00","end":"17:00"}],"wed":[{"start":"09:00","end":"17:00"}],"thu":[{"start":"09:00","end":"17:00"}],"fri":[{"start":"09:00","end":"17:00"}]}}`))
	_ = wd
	p := func(s string) time.Time { v, _ := time.Parse(time.RFC3339, s); return v }
	if got := bh.Seconds(p("2024-01-05T13:00:00Z"), p("2024-01-08T07:00:00Z")); got != 7200 {
		t.Fatal(got)
	}
	if got := bh.Seconds(p("2024-01-06T08:00:00Z"), p("2024-01-06T12:00:00Z")); got != 0 {
		t.Fatal(got)
	}
	var none *BusinessHours
	if got := none.Seconds(time.Unix(0, 0), time.Unix(90, 0)); got != 90 {
		t.Fatal(got)
	}
}

func TestHistogramMedian(t *testing.T) {
	h := make([]int64, histSize)
	for _, s := range []int64{5, 7, 30, 600, 3600} {
		h[histBucket(s)]++
	}
	m := histMedian(h)
	if m == nil || *m < 28 || *m > 36 {
		t.Fatal(m)
	}
}

func TestAnalyticsKPIs(t *testing.T) {
	owner := signup(t, "Perf")
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: owner.token, body: map[string]any{"autoAssign": false, "slaFirstResponseMinutes": 5, "slaResolutionMinutes": 60}}), 200)
	app := createWebApp(t, owner.token)
	named := func(name string) tmember {
		inv := expect(t, call(t, "POST", "/v1/invitations", opts{token: owner.token, body: map[string]any{"email": name + "-" + uniq() + "@example.com", "role": "agent"}}), 201)
		r := expect(t, call(t, "POST", "/v1/auth/accept-invite", opts{body: map[string]any{"token": str(inv.Body, "devToken"), "name": name, "password": "a long enough password"}}), 200)
		return tmember{token: str(r.Body, "token"), id: str(r.Body, "user", "id")}
	}
	sara, ali := named("Sara"), named("Ali")
	reason := firstReason(t, owner.token)
	type chat struct{ id, session string }
	newChat := func(sub string) chat {
		s := driverSession(t, app, sub)
		return chat{str(start(t, s, "help please", "m-"+sub).Body, "conversation", "id"), s}
	}
	says := func(c chat, body string) {
		expect(t, call(t, "POST", "/v1/widget/conversations/"+c.id+"/messages", opts{token: c.session, body: map[string]any{"body": body, "clientMessageId": c.id + "-" + body}}), 201)
	}
	post := func(tok, path string, body map[string]any, status int) {
		expect(t, call(t, "POST", path, opts{token: tok, body: body}), status)
	}

	a := newChat("perf-a-" + uniq())
	post(owner.token, "/v1/conversations/"+a.id+"/assign", map[string]any{"userId": sara.id}, 200)
	post(sara.token, "/v1/conversations/"+a.id+"/messages", map[string]any{"body": "Hello, looking now"}, 201)
	says(a, "thanks, any news?")
	post(owner.token, "/v1/conversations/"+a.id+"/assign", map[string]any{"userId": ali.id}, 200)
	post(ali.token, "/v1/conversations/"+a.id+"/messages", map[string]any{"body": "Fixed it"}, 201)
	post(ali.token, "/v1/conversations/"+a.id+"/status", map[string]any{"to": "resolved", "reasonId": reason}, 200)
	post(a.session, "/v1/widget/conversations/"+a.id+"/rating", map[string]any{"rating": 5}, 201)
	says(a, "one more thing")
	post(ali.token, "/v1/conversations/"+a.id+"/status", map[string]any{"to": "resolved", "reasonId": reason}, 200)

	b := newChat("perf-b-" + uniq())
	sysExec(t, `update conversations set created_at = now() - interval '10 minutes' where id = $1`, b.id)

	check := func(label string) map[string]any {
		r := expect(t, call(t, "GET", "/v1/analytics/overview?"+aq(""), opts{token: owner.token}), 200)
		tt := get(r.Body, "totals")
		want := map[string]float64{"newConversations": 2, "handled": 1, "resolved": 1, "firstResponses": 1, "nextResponses": 1,
			"resolves": 2, "reopened": 1, "reopenRate": 50, "transfers": 1}
		for k, v := range want {
			if num(tt, k) != v {
				t.Fatalf("%s: totals.%s = %v, want %v", label, k, get(tt, k), v)
			}
		}
		if num(tt, "sla", "firstResponse", "met") != 1 || num(tt, "sla", "firstResponse", "measured") != 2 ||
			num(tt, "sla", "resolution", "met") != 1 || num(tt, "sla", "resolution", "measured") != 1 || num(tt, "sla", "percent") != 67 {
			t.Fatalf("%s: sla %v", label, get(tt, "sla"))
		}
		if num(tt, "csat", "count") != 1 || num(tt, "csat", "average") != 5 || num(tt, "csat", "satisfiedPercent") != 100 {
			t.Fatalf("%s: csat %v", label, get(tt, "csat"))
		}
		daily := get(r.Body, "daily").([]any)
		if len(daily) != 1 || num(daily[0], "newConversations") != 2 {
			t.Fatalf("%s: daily %v", label, daily)
		}
		if num(r.Body, "targets", "firstResponseMinutes") != 5 || num(r.Body, "previous", "newConversations") != 0 || num(r.Body, "now", "unassigned") != 1 {
			t.Fatalf("%s: %v %v %v", label, get(r.Body, "targets"), get(r.Body, "previous", "newConversations"), get(r.Body, "now"))
		}
		return r.M()
	}
	before := check("unfolded")
	if n, err := env.app.FoldAnalytics(context.Background()); err != nil || n == 0 {
		t.Fatal("fold", n, err)
	}
	if n := sysInt(t, `select count(*) from analytics_events where workspace_id = $1`, owner.id); n != 0 {
		t.Fatal("events left after fold:", n)
	}
	after := check("folded")
	strip := func(m map[string]any) string {
		delete(m, "generatedAt")
		delete(m, "now")
		delete(m, "range")
		b, _ := json.Marshal(m)
		return string(b)
	}
	if strip(before) != strip(after) {
		t.Fatalf("folding changed the report:\n%s\n%s", strip(before), strip(after))
	}
	// Rebuilding from raw history gives the same report as the live path.
	if _, err := env.app.BackfillAnalytics(context.Background(), func(string, ...any) {}); err != nil {
		t.Fatal(err)
	}
	if rebuilt := check("backfilled"); strip(rebuilt) != strip(before) {
		t.Fatalf("backfill changed the report:\n%s\n%s", strip(before), strip(rebuilt))
	}

	s := get(expect(t, call(t, "GET", "/v1/analytics/overview?"+aq("&agent="+sara.id), opts{token: owner.token}), 200).Body, "totals")
	if got := []float64{num(s, "handled"), num(s, "resolved"), num(s, "firstResponses"), num(s, "nextResponses"), num(s, "csat", "count")}; !reflect.DeepEqual(got, []float64{1, 0, 1, 0, 0}) {
		t.Fatal("sara", got)
	}
	rows := get(expect(t, call(t, "GET", "/v1/analytics/agents?"+aq(""), opts{token: owner.token}), 200).Body, "agents").([]any)
	rowOf := func(id string) any {
		for _, r := range rows {
			if str(r, "id") == id {
				return r
			}
		}
		t.Fatal("no row for", id)
		return nil
	}
	rs, ra := rowOf(sara.id), rowOf(ali.id)
	if got := []float64{num(rs, "handled"), num(rs, "resolved"), num(rs, "firstResponses"), num(rs, "transfersOut"), num(rs, "transfersIn")}; !reflect.DeepEqual(got, []float64{1, 0, 1, 1, 0}) {
		t.Fatal("sara row", got)
	}
	if got := []float64{num(ra, "handled"), num(ra, "resolved"), num(ra, "nextResponses"), num(ra, "reopenRate"), num(ra, "transfersIn"), num(ra, "csat", "count")}; !reflect.DeepEqual(got, []float64{1, 1, 1, 50, 1, 1}) {
		t.Fatal("ali row", got)
	}
	if num(rowOf(owner.userID), "handled") != 0 {
		t.Fatal("owner handled")
	}

	prof := expect(t, call(t, "GET", "/v1/analytics/agents/"+ali.id+"?"+aq(""), opts{token: owner.token}), 200)
	if str(prof.Body, "agent", "name") != "Ali" {
		t.Fatal(get(prof.Body, "agent"))
	}
	convs := get(prof.Body, "conversations").([]any)
	if len(convs) != 1 || str(convs[0], "id") != a.id {
		t.Fatal(convs)
	}
	row := convs[0]
	if get(row, "firstResponseByThem") != false || get(row, "resolvedByThem") != true || num(row, "replies") != 1 || num(row, "rating") != 5 ||
		get(row, "reopened") != true || num(row, "transfers") != 1 || str(row, "sla") != "met" {
		t.Fatal(row)
	}

	expect(t, call(t, "GET", "/v1/analytics/overview?"+aq(""), opts{token: sara.token}), 403)
	expect(t, call(t, "GET", "/v1/analytics/agents?"+aq(""), opts{token: sara.token}), 403)
	expect(t, call(t, "GET", "/v1/analytics/agents/"+sara.id+"?"+aq(""), opts{token: sara.token}), 403)
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: owner.token, body: map[string]any{"agentAnalyticsEnabled": true}}), 200)
	own := expect(t, call(t, "GET", "/v1/analytics/agents/"+sara.id+"?"+aq(""), opts{token: sara.token}), 200)
	if num(own.Body, "totals", "firstResponses") != 1 {
		t.Fatal(get(own.Body, "totals"))
	}
	expect(t, call(t, "GET", "/v1/analytics/agents/"+ali.id+"?"+aq(""), opts{token: sara.token}), 403)

	other := signup(t, "Elsewhere")
	theirs := expect(t, call(t, "GET", "/v1/analytics/overview?"+aq(""), opts{token: other.token}), 200)
	if num(theirs.Body, "totals", "newConversations") != 0 {
		t.Fatal("leak across workspaces")
	}
	expect(t, call(t, "GET", "/v1/analytics/agents/"+ali.id+"?"+aq(""), opts{token: other.token}), 404)
}

func TestAgentsTableSessions(t *testing.T) {
	owner := signup(t, "Shiftlog")
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: owner.token, body: map[string]any{"autoAssign": false}}), 200)
	app := createWebApp(t, owner.token)
	noor := join(t, owner.token, "agent", 1)
	row := func() any {
		// Yesterday and today: the history below goes back two hours, which can
		// cross midnight UTC.
		from := time.Now().UTC().AddDate(0, 0, -1).Format("2006-01-02")
		r := expect(t, call(t, "GET", "/v1/analytics/agents?from="+from+"&to="+today()+"&tz=UTC", opts{token: owner.token}), 200)
		for _, x := range get(r.Body, "agents").([]any) {
			if str(x, "id") == noor.id {
				return x
			}
		}
		t.Fatal("no row")
		return nil
	}
	presence := func() string {
		rows, _ := env.sys.Query(context.Background(), `select online from member_presence_events where user_id = $1 order by id`, noor.id)
		defer rows.Close()
		var out []bool
		for rows.Next() {
			var b bool
			rows.Scan(&b)
			out = append(out, b)
		}
		return fmt.Sprint(out)
	}
	if get(row(), "loggedInAt") != nil {
		t.Fatal("signed in without opening the inbox")
	}
	tab1 := dial(t, map[string]string{"agentToken": noor.token})
	tab2 := dial(t, map[string]string{"agentToken": noor.token})
	time.Sleep(300 * time.Millisecond)
	if presence() != "[true]" {
		t.Fatal(presence())
	}
	r := row()
	if get(r, "loggedInAt") == nil || get(r, "signedInNow") != true || get(r, "loggedOutAt") != nil {
		t.Fatal(r)
	}
	sysExec(t, `update member_presence_events set created_at = now() - interval '1 hour' where user_id = $1`, noor.id)
	backdate := func(ago string) {
		sysExec(t, `update member_availability_events set created_at = now() - interval '`+ago+`' where id = (select max(id) from member_availability_events where user_id = $1)`, noor.id)
	}
	avail := func(on bool) {
		expect(t, call(t, "POST", "/v1/me/availability", opts{token: noor.token, body: map[string]any{"available": on}}), 200)
	}
	avail(true)
	backdate("2 hours")
	avail(false)
	backdate("30 minutes")
	avail(true)
	backdate("10 minutes")

	s := driverSession(t, app, "noor-c-"+uniq())
	conv := str(start(t, s, "hello", "noor-msg-1").Body, "conversation", "id")
	sysExec(t, `update conversations set created_at = now() - interval '30 seconds' where id = $1`, conv)
	expect(t, call(t, "POST", "/v1/conversations/"+conv+"/messages", opts{token: noor.token, body: map[string]any{"body": "Hi"}}), 201)
	expect(t, call(t, "POST", "/v1/tickets", opts{token: noor.token, body: map[string]any{"title": "Refund", "conversationId": conv}}), 201)

	tab1.Close()
	time.Sleep(200 * time.Millisecond)
	if presence() != "[true]" {
		t.Fatal("one tab still open:", presence())
	}
	tab2.Close()
	time.Sleep(300 * time.Millisecond)
	if presence() != "[true false]" {
		t.Fatal(presence())
	}
	r = row()
	if get(r, "signedInNow") != false || str(r, "loggedOutAt") <= str(r, "loggedInAt") {
		t.Fatal(r)
	}
	if math.Abs(num(r, "awaySeconds")-1200) > 5 || math.Abs(num(r, "availableSignedInSeconds")-2400) > 5 {
		t.Fatal(get(r, "awaySeconds"), get(r, "availableSignedInSeconds"))
	}
	if num(r, "ticketsCreated") != 1 || num(r, "firstResponseAverageSeconds") < 29 || num(r, "firstResponseAverageSeconds") > 40 ||
		num(r, "averageResponseSeconds") != num(r, "firstResponseAverageSeconds") || num(r, "responses") != 1 {
		t.Fatal(r)
	}
	team := get(expect(t, call(t, "GET", "/v1/analytics/agents?"+aq(""), opts{token: owner.token}), 200).Body, "team")
	if num(team, "firstResponses") != 1 || num(team, "firstResponseAverageSeconds") != num(r, "firstResponseAverageSeconds") ||
		num(team, "signedInNow") != 0 || num(team, "members") < 2 {
		t.Fatal(team)
	}
	if _, ok := get(team, "previousResolved").(float64); !ok {
		t.Fatal(team)
	}
	tab3 := dial(t, map[string]string{"agentToken": noor.token})
	time.Sleep(300 * time.Millisecond)
	if presence() != "[true]" {
		t.Fatal("reopening did not continue the session:", presence())
	}
	tab3.Close()
	time.Sleep(200 * time.Millisecond)
}

func TestAnalyticsRefusesBadPeriods(t *testing.T) {
	owner := signup(t, "Ranges")
	g := func(q string) int {
		return call(t, "GET", "/v1/analytics/overview?"+q, opts{token: owner.token}).Status
	}
	for _, q := range []string{"from=2026-13-01&to=2026-13-02&tz=UTC", "from=" + today() + "&to=2020-01-01&tz=UTC",
		"from=2020-01-01&to=2022-01-01&tz=UTC", "from=" + today() + "&to=" + today() + "&tz=Not/AZone", "from=2999-01-01&to=2999-01-02&tz=UTC"} {
		if s := g(q); s != 400 {
			t.Fatal(q, s)
		}
	}
	yesterday := time.Now().UTC().Add(-24 * time.Hour).Format("2006-01-02")
	r := expect(t, call(t, "GET", "/v1/analytics/overview?from="+yesterday+"&to="+today()+"&tz=UTC", opts{token: owner.token}), 200)
	if len(get(r.Body, "daily").([]any)) != 2 {
		t.Fatal(get(r.Body, "daily"))
	}
}

// A customer writing after the conversation was resolved starts a new cycle:
// the list shows it as not answered, and the next reply is a first response
// (timed from that message), not a later reply. The backfill agrees.
func TestReopenedConversationNeedsFirstResponse(t *testing.T) {
	owner := signup(t, "ReopenFirst")
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: owner.token, body: map[string]any{"autoAssign": false}}), 200)
	app := createWebApp(t, owner.token)
	reason := firstReason(t, owner.token)
	sess := driverSession(t, app, "reopen-first-"+uniq())
	id := str(start(t, sess, "my card was charged", "rf-1-"+uniq()).Body, "conversation", "id")
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/assign", opts{token: owner.token, body: map[string]any{"userId": owner.userID}}), 200)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/messages", opts{token: owner.token, body: map[string]any{"body": "Refunded"}}), 201)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: owner.token, body: map[string]any{"to": "resolved", "reasonId": reason}}), 200)
	// The first cycle took two hours to answer; the reopened one must not inherit that.
	sysExec(t, `update conversations set created_at = now() - interval '2 hours' where id = $1`, id)

	replyState := func() any {
		for _, c := range expect(t, call(t, "GET", "/v1/conversations?status=open", opts{token: owner.token}), 200).Body.([]any) {
			if str(c, "id") == id {
				return get(c, "replyState")
			}
		}
		t.Fatal("conversation not in the open list")
		return nil
	}
	expect(t, call(t, "POST", "/v1/widget/conversations/"+id+"/messages", opts{token: sess, body: map[string]any{"body": "it happened again", "clientMessageId": "rf-2-" + uniq()}}), 201)
	if got := replyState(); got != "unanswered" {
		t.Fatal("reopened conversation shows", got, "want unanswered")
	}
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/messages", opts{token: owner.token, body: map[string]any{"body": "Checking"}}), 201)
	if got := replyState(); got != nil {
		t.Fatal("after the reply:", got)
	}

	report := func(label string) map[string]any {
		tt := get(expect(t, call(t, "GET", "/v1/analytics/overview?"+aq(""), opts{token: owner.token}), 200).Body, "totals")
		if num(tt, "firstResponses") != 2 || num(tt, "nextResponses") != 0 {
			t.Fatalf("%s: firstResponses %v nextResponses %v, want 2 and 0", label, get(tt, "firstResponses"), get(tt, "nextResponses"))
		}
		// Timed from the reopening message: seconds, not the conversation's two hours.
		if s := num(tt, "firstResponseSeconds"); s > 60 {
			t.Fatalf("%s: first response median %v s", label, s)
		}
		return tt.(map[string]any)
	}
	report("live")
	if _, err := env.app.BackfillAnalytics(context.Background(), func(string, ...any) {}); err != nil {
		t.Fatal(err)
	}
	report("backfilled")
}

// A customer whose chat is resolved but not closed, and whose widget asks for a new
// chat anyway (it had not loaded the old one yet), writes into the same chat.
func TestStartReusesTheCustomersOpenChat(t *testing.T) {
	owner := signup(t, "OneChat")
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: owner.token, body: map[string]any{"autoAssign": false}}), 200)
	app := createWebApp(t, owner.token)
	reason := firstReason(t, owner.token)
	sess := driverSession(t, app, "one-chat-"+uniq())
	id := str(start(t, sess, "first question", "oc-1-"+uniq()).Body, "conversation", "id")
	if again := str(start(t, sess, "still open", "oc-2-"+uniq()).Body, "conversation", "id"); again != id {
		t.Fatal("an open chat got a second conversation:", again)
	}
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/assign", opts{token: owner.token, body: map[string]any{"userId": owner.userID}}), 200)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/messages", opts{token: owner.token, body: map[string]any{"body": "Done"}}), 201)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: owner.token, body: map[string]any{"to": "resolved", "reasonId": reason}}), 200)
	res := start(t, sess, "one more thing", "oc-3-"+uniq())
	if got := str(res.Body, "conversation", "id"); got != id {
		t.Fatal("a resolved chat got a second conversation:", got)
	}
	if got := str(res.Body, "conversation", "status"); got != "open" {
		t.Fatal("the resolved chat was not reopened:", got)
	}
	// Once closed, the next message starts a new chat.
	sysExec(t, `update conversations set status = 'closed', closed_at = now() where id = $1`, id)
	if got := str(start(t, sess, "new topic", "oc-4-"+uniq()).Body, "conversation", "id"); got == id {
		t.Fatal("a closed chat was reused")
	}
}
