package app

import (
	"context"
	"os"
	"strconv"
	"testing"
	"time"
)

// TestAnalyticsAtScale is a benchmark, skipped unless RD_ANALYTICS_BENCH is
// set to a number of days (30 reproduces the load test: 25,000 chats a day,
// four messages each, 30 agents). It seeds history with SQL, times
// `backfill-analytics`, then times the 30-day reports. RD_ANALYTICS_PER_DAY
// changes the daily volume.
//
//	RD_ANALYTICS_BENCH=30 go test ./internal/app/ -run AnalyticsAtScale -v -timeout 60m
func TestAnalyticsAtScale(t *testing.T) {
	days, _ := strconv.Atoi(os.Getenv("RD_ANALYTICS_BENCH"))
	if days <= 0 {
		t.Skip("set RD_ANALYTICS_BENCH=<days> to run")
	}
	perDay := 25000
	if v, err := strconv.Atoi(os.Getenv("RD_ANALYTICS_PER_DAY")); err == nil && v > 0 {
		perDay = v
	}
	ctx := context.Background()
	var ws, token string
	// On a reused database (RD_TEST_DB) the seeded workspace is found again.
	_ = env.sys.QueryRow(ctx, `select c.workspace_id::text, m.user_id::text from conversations c
	  join workspace_members m on m.workspace_id = c.workspace_id and m.role = 'owner'
	  group by 1, 2 having count(*) > 10000 limit 1`).Scan(&ws, &token)
	if ws != "" {
		token = env.app.SignAgentToken(Agent{UserID: token, WorkspaceID: ws, Role: "owner"})
		t.Logf("reusing seeded workspace %s", ws)
		if os.Getenv("RD_BENCH_BACKFILL") != "" {
			backfill(t)
		}
	} else {
		ws, token = seedBench(t, days, perDay)
		backfill(t)
	}

	today := time.Now().In(time.FixedZone("Baghdad", 3*3600)).Format("2006-01-02")
	from := func(d int) string {
		v, _ := time.Parse("2006-01-02", today)
		return v.AddDate(0, 0, -d+1).Format("2006-01-02")
	}
	for _, d := range []int{1, 7, 30} {
		if d > days+1 {
			continue
		}
		for _, path := range []string{"/v1/analytics/overview", "/v1/analytics/agents"} {
			q := path + "?from=" + from(d) + "&to=" + today + "&tz=Asia/Baghdad"
			expect(t, call(t, "GET", q, opts{token: token}), 200) // warm
			best := time.Hour
			for range 3 {
				s := time.Now()
				expect(t, call(t, "GET", q, opts{token: token}), 200)
				best = min(best, time.Since(s))
			}
			t.Logf("%2d days %-24s %v", d, path, best.Round(time.Millisecond))
		}
	}
}

func backfill(t *testing.T) {
	start := time.Now()
	if _, err := env.app.BackfillAnalytics(context.Background(), func(string, ...any) {}); err != nil {
		t.Fatal(err)
	}
	t.Logf("backfill-analytics: %v", time.Since(start).Round(time.Millisecond))
	sysExec(t, `analyze`)
}

func seedBench(t *testing.T, days, perDay int) (string, string) {
	tm := newTeam(t, 29) // 30 agents with the leader
	ws, app := tm.owner.id, tm.app.id
	reason := firstReason(t, tm.owner.token)
	start := time.Now()
	// Message search is not measured here, and its index makes seeding very slow.
	sysExec(t, `drop index if exists messages_search_idx`)
	sysExec(t, `create temp table bench_agents as
	  select row_number() over (order by user_id) - 1 as i, user_id from workspace_members where workspace_id = $1 and role <> 'owner'`, ws)
	n := days * perDay
	// One customer and one conversation per chat, spread evenly over the days
	// before today; 90% resolved within the hour.
	sysExec(t, `create temp table bench_chats as
	  select gen_random_uuid() as id, gen_random_uuid() as customer,
	         date_trunc('day', now()) - make_interval(days => $1::int) + (g * (86400.0 * $1::int / $2::int)) * interval '1 second' as at,
	         (select user_id from bench_agents where i = g % 30) as agent, g % 10 <> 0 as resolved
	  from generate_series(0, $2::int - 1) g`, days, n)
	sysExec(t, `insert into customers (id, workspace_id, kind, name, first_app_id, created_at)
	  select customer, $1, 'guest', 'Driver', $2, at from bench_chats`, ws, app)
	sysExec(t, `insert into conversations (id, workspace_id, app_id, customer_id, status, assignee_id, created_at, updated_at,
	    last_message_at, first_response_at, resolved_at, contact_reason_id)
	  select id, $1, $2, customer, case when resolved then 'resolved' else 'open' end::conversation_status, agent, at, at,
	    at + interval '20 minutes', at + interval '2 minutes',
	    case when resolved then at + interval '25 minutes' end, case when resolved then $3::uuid end
	  from bench_chats`, ws, app, reason)
	sysExec(t, `insert into messages (id, workspace_id, conversation_id, sender_type, sender_user_id, sender_customer_id, body, created_at)
	  select gen_random_uuid(), $1, c.id, m.sender::sender_type, case when m.sender = 'agent' then c.agent end,
	    case when m.sender = 'customer' then c.customer end, m.body, c.at + m.after
	  from bench_chats c, (values ('customer', 'My ride was charged twice', interval '0'), ('agent', 'Let me check', interval '2 minutes'),
	    ('customer', 'Thanks', interval '10 minutes'), ('agent', 'Refunded', interval '20 minutes')) m(sender, body, after)`, ws)
	sysExec(t, `insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, kind, from_status, to_status, data, created_at)
	  select gen_random_uuid(), $1::uuid, id, 'customer', null::uuid, 'status', null::conversation_status, 'open'::conversation_status, '{}'::jsonb, at from bench_chats
	  union all
	  select gen_random_uuid(), $1, id, 'system', null, 'assigned', null, 'open',
	    jsonb_build_object('assigneeId', agent, 'previousAssigneeId', null, 'reason', 'auto'), at from bench_chats
	  union all
	  select gen_random_uuid(), $1, id, 'agent', agent, 'status', 'open', 'resolved', '{}', at + interval '25 minutes' from bench_chats where resolved`, ws)
	sysExec(t, `update workspace_members m set open_count = (select count(*) from conversations c where c.assignee_id = m.user_id and c.status = 'open') where workspace_id = $1`, ws)
	sysExec(t, `analyze`)
	t.Logf("seeded %d chats, %d messages in %v", n, 4*n, time.Since(start).Round(time.Second))
	return ws, tm.owner.token
}
