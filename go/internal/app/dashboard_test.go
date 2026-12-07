package app

import (
	"context"
	"math"
	"strings"
	"testing"
)

// Mirrors src/test/dashboard.test.ts and src/test/contact-reasons.test.ts.

func findBy(list any, id string) any {
	l, _ := list.([]any)
	for _, x := range l {
		if str(x, "id") == id {
			return x
		}
	}
	return nil
}

func TestDashboard(t *testing.T) {
	owner := signup(t, "Dash")
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: owner.token, body: map[string]any{"autoAssign": false}}), 200)
	app := createWebApp(t, owner.token)
	sara := join(t, owner.token, "agent", 1)
	aSess := driverSession(t, app, "dash-a-"+uniq())
	a := str(start(t, aSess, "help please", "msg-dash-a").Body, "conversation", "id")
	start(t, driverSession(t, app, "dash-b-"+uniq()), "help please", "msg-dash-b")
	expect(t, call(t, "POST", "/v1/conversations/"+a+"/assign", opts{token: owner.token, body: map[string]any{"userId": sara.id}}), 200)
	expect(t, call(t, "POST", "/v1/conversations/"+a+"/messages", opts{token: sara.token, body: map[string]any{"body": "On it"}}), 201)
	reason := firstReason(t, owner.token)
	expect(t, call(t, "POST", "/v1/conversations/"+a+"/status", opts{token: sara.token, body: map[string]any{"to": "resolved", "reasonId": reason}}), 200)
	expect(t, call(t, "POST", "/v1/widget/conversations/"+a+"/rating", opts{token: aSess, body: map[string]any{"rating": 2, "comment": "slow"}}), 201)

	expect(t, call(t, "GET", "/v1/reports/dashboard", opts{token: sara.token}), 403)
	expect(t, call(t, "GET", "/v1/reports/dashboard?days=5", opts{token: owner.token}), 400)
	d := expect(t, call(t, "GET", "/v1/reports/dashboard?days=7", opts{token: owner.token}), 200).Body
	if num(d, "now", "open") != 1 || num(d, "now", "unassigned") != 1 || num(d, "now", "awaitingReply") != 1 || len(get(d, "now", "team").([]any)) != 2 {
		t.Fatal(get(d, "now"))
	}
	if num(d, "current", "newConversations") != 2 || num(d, "current", "resolved") != 1 || num(d, "current", "ratings") != 1 ||
		num(d, "current", "satisfiedPercent") != 0 || num(d, "previous", "newConversations") != 0 {
		t.Fatal(get(d, "current"), get(d, "previous"))
	}
	if _, ok := get(d, "current", "firstResponseSeconds").(float64); !ok {
		t.Fatal(get(d, "current"))
	}
	if num(findBy(get(d, "reasons"), reason), "count") != 1 {
		t.Fatal(get(d, "reasons"))
	}
	s := findBy(get(d, "agents"), sara.id)
	if num(s, "handled") != 1 || num(s, "resolved") != 1 || num(s, "ratings") != 1 || num(s, "openNow") != 0 {
		t.Fatal(s)
	}
	low := get(d, "attention", "lowRatings").([]any)
	if len(low) != 1 || str(low[0], "conversationId") != a || len(get(d, "attention", "unassigned").([]any)) != 0 {
		t.Fatal(get(d, "attention"))
	}
}

func TestDashboardAvailableTime(t *testing.T) {
	owner := signup(t, "Shifts")
	omar := join(t, owner.token, "agent", 1)
	avail := func(on bool) {
		expect(t, call(t, "POST", "/v1/me/availability", opts{token: omar.token, body: map[string]any{"available": on}}), 200)
	}
	avail(true)
	sysExec(t, `update member_availability_events set created_at = now() - interval '2 hours' where user_id = $1 and available`, omar.id)
	avail(false)
	d := expect(t, call(t, "GET", "/v1/reports/dashboard?days=1&tz=Asia/Baghdad", opts{token: owner.token}), 200).Body
	row := findBy(get(d, "agents"), omar.id)
	if math.Abs(num(row, "availableSeconds")-7200) > 5 {
		t.Fatal(row)
	}
	card := findBy(get(d, "now", "team"), omar.id)
	if num(card, "availableTodaySeconds") <= 0 || num(card, "availableTodaySeconds") > num(row, "availableSeconds")+1 || get(d, "availabilityTrackedSince") == nil {
		t.Fatal(card, get(d, "availabilityTrackedSince"))
	}
	sysExec(t, `update member_availability_events set created_at = created_at - interval '1 hour' where user_id = $1`, omar.id)
	avail(true)
	sysExec(t, `update member_availability_events set created_at = now() - interval '30 minutes' where id = (select max(id) from member_availability_events where user_id = $1)`, omar.id)
	d2 := expect(t, call(t, "GET", "/v1/reports/dashboard?days=1", opts{token: owner.token}), 200).Body
	if v := num(findBy(get(d2, "agents"), omar.id), "availableSeconds"); math.Abs(v-9000) > 5 {
		t.Fatal(v)
	}
	expect(t, call(t, "DELETE", "/v1/members/"+omar.id, opts{token: owner.token}), 200)
	var last bool
	env.sys.QueryRow(context.Background(), `select available from member_availability_events where user_id = $1 order by id desc limit 1`, omar.id).Scan(&last)
	if last {
		t.Fatal("removal did not end available time")
	}
	expect(t, call(t, "GET", "/v1/reports/dashboard?tz=Not/AZone", opts{token: owner.token}), 400)
}

type reasonsEnv struct {
	owner workspace
	agent tmember
	app   webApp
}

func reasonsSetup(t *testing.T) reasonsEnv {
	owner := signup(t, "Reasons")
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: owner.token, body: map[string]any{"autoAssign": false}}), 200)
	return reasonsEnv{owner: owner, agent: join(t, owner.token, "agent", 1), app: createWebApp(t, owner.token)}
}

func (r reasonsEnv) chat(t *testing.T) string {
	sub := "cust-r-" + uniq()
	return str(start(t, driverSession(t, r.app, sub), "hello", "msg-"+sub).Body, "conversation", "id")
}

func TestReasonsDefaultsRequired(t *testing.T) {
	r := reasonsSetup(t)
	list := expect(t, call(t, "GET", "/v1/contact-reasons", opts{token: r.agent.token}), 200).L()
	var names []string
	for _, x := range list {
		names = append(names, str(x, "name"))
	}
	if strings.Join(names, ",") != "Account or sign-in issue,General question,Technical problem" {
		t.Fatal(names)
	}
	expect(t, call(t, "POST", "/v1/conversations/"+r.chat(t)+"/status", opts{token: r.agent.token, body: map[string]any{"to": "resolved"}}), 400)
}

func TestReasonsAllDeleted(t *testing.T) {
	r := reasonsSetup(t)
	for _, x := range expect(t, call(t, "GET", "/v1/contact-reasons", opts{token: r.owner.token}), 200).L() {
		expect(t, call(t, "DELETE", "/v1/contact-reasons/"+str(x, "id"), opts{token: r.owner.token}), 200)
	}
	res := expect(t, call(t, "POST", "/v1/conversations/"+r.chat(t)+"/status", opts{token: r.agent.token, body: map[string]any{"to": "resolved"}}), 200)
	if get(res.Body, "conversation", "contactReasonId") != nil {
		t.Fatal(res.Body)
	}
}

func TestReasonsAdminsManage(t *testing.T) {
	r := reasonsSetup(t)
	expect(t, call(t, "POST", "/v1/contact-reasons", opts{token: r.agent.token, body: map[string]any{"name": "Billing"}}), 403)
	made := expect(t, call(t, "POST", "/v1/contact-reasons", opts{token: r.owner.token, body: map[string]any{"name": "Billing"}}), 201)
	expect(t, call(t, "POST", "/v1/contact-reasons", opts{token: r.owner.token, body: map[string]any{"name": "billing"}}), 409)
	if findBy(expect(t, call(t, "GET", "/v1/contact-reasons", opts{token: r.agent.token}), 200).Body, str(made.Body, "id")) == nil {
		t.Fatal("not listed")
	}
	expect(t, call(t, "PATCH", "/v1/contact-reasons/"+str(made.Body, "id"), opts{token: r.agent.token, body: map[string]any{"name": "X"}}), 403)
	expect(t, call(t, "DELETE", "/v1/contact-reasons/"+str(made.Body, "id"), opts{token: r.agent.token}), 403)
}

func TestReasonsRecorded(t *testing.T) {
	r := reasonsSetup(t)
	billing := str(expect(t, call(t, "POST", "/v1/contact-reasons", opts{token: r.owner.token, body: map[string]any{"name": "Billing"}}), 201).Body, "id")
	id := r.chat(t)
	missing := expect(t, call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: r.agent.token, body: map[string]any{"to": "resolved"}}), 400)
	if !strings.Contains(str(missing.Body, "error"), "reason_required") {
		t.Fatal(missing.Body)
	}
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: r.agent.token, body: map[string]any{"to": "resolved", "reasonId": "01900000-0000-7000-8000-000000000000"}}), 400)
	ok := expect(t, call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: r.agent.token, body: map[string]any{"to": "resolved", "reasonId": billing}}), 200)
	if str(ok.Body, "conversation", "contactReasonId") != billing {
		t.Fatal(ok.Body)
	}
	d := expect(t, call(t, "GET", "/v1/conversations/"+id, opts{token: r.owner.token}), 200).Body
	if str(d, "contactReason", "name") != "Billing" {
		t.Fatal(get(d, "contactReason"))
	}
	found := false
	for _, e := range get(d, "events").([]any) {
		if str(e, "toStatus") == "resolved" && str(e, "data", "reason") == "Billing" {
			found = true
		}
	}
	if !found {
		t.Fatal(get(d, "events"))
	}
	if num(findBy(expect(t, call(t, "GET", "/v1/contact-reasons", opts{token: r.owner.token}), 200).Body, billing), "usedLast30Days") != 1 {
		t.Fatal("usage not counted")
	}
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: r.agent.token, body: map[string]any{"to": "open", "reasonId": billing}}), 400)
}

func TestReasonsRemovedKeptOnOld(t *testing.T) {
	r := reasonsSetup(t)
	billing := str(expect(t, call(t, "POST", "/v1/contact-reasons", opts{token: r.owner.token, body: map[string]any{"name": "Billing"}}), 201).Body, "id")
	other := str(expect(t, call(t, "POST", "/v1/contact-reasons", opts{token: r.owner.token, body: map[string]any{"name": "Other"}}), 201).Body, "id")
	id := r.chat(t)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: r.agent.token, body: map[string]any{"to": "resolved", "reasonId": billing}}), 200)
	expect(t, call(t, "DELETE", "/v1/contact-reasons/"+billing, opts{token: r.owner.token}), 200)
	rn := expect(t, call(t, "PATCH", "/v1/contact-reasons/"+other, opts{token: r.owner.token, body: map[string]any{"name": "Something else"}}), 200)
	if str(rn.Body, "name") != "Something else" {
		t.Fatal(rn.Body)
	}
	expect(t, call(t, "POST", "/v1/conversations/"+r.chat(t)+"/status", opts{token: r.agent.token, body: map[string]any{"to": "resolved", "reasonId": billing}}), 400)
	if str(expect(t, call(t, "GET", "/v1/conversations/"+id, opts{token: r.owner.token}), 200).Body, "contactReason", "name") != "Billing" {
		t.Fatal("old conversation lost its reason")
	}
	expect(t, call(t, "POST", "/v1/contact-reasons", opts{token: r.owner.token, body: map[string]any{"name": "Billing"}}), 201)
}
