package app

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
)

// A database migrated from Node has conversations but no analytics. The first
// start builds them once (one instance, under an advisory lock), and the
// reports then match what the live path produced.
func TestFirstStartBackfill(t *testing.T) {
	owner := signup(t, "FirstStart")
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: owner.token, body: map[string]any{"autoAssign": false}}), 200)
	app := createWebApp(t, owner.token)
	sara := join(t, owner.token, "agent", 1)
	reason := firstReason(t, owner.token)
	for i := range 3 {
		sess := driverSession(t, app, "first-"+uniq())
		id := str(start(t, sess, "hello", "fs-"+uniq()).Body, "conversation", "id")
		expect(t, call(t, "POST", "/v1/conversations/"+id+"/assign", opts{token: owner.token, body: map[string]any{"userId": sara.id}}), 200)
		expect(t, call(t, "POST", "/v1/conversations/"+id+"/messages", opts{token: sara.token, body: map[string]any{"body": "On it"}}), 201)
		if i < 2 {
			expect(t, call(t, "POST", "/v1/conversations/"+id+"/status", opts{token: sara.token, body: map[string]any{"to": "resolved", "reasonId": reason}}), 200)
		}
		if i == 0 {
			expect(t, call(t, "POST", "/v1/widget/conversations/"+id+"/rating", opts{token: sess, body: map[string]any{"rating": 5}}), 201)
		}
	}
	report := func() string {
		var out []string
		for _, path := range []string{"/v1/analytics/overview?" + aq(""), "/v1/analytics/agents?" + aq("")} {
			m := expect(t, call(t, "GET", path, opts{token: owner.token}), 200).M()
			delete(m, "generatedAt")
			delete(m, "now")
			delete(m, "range")
			b, _ := json.Marshal(m)
			out = append(out, string(b))
		}
		return out[0] + "\n" + out[1]
	}
	ctx := context.Background()
	if _, err := env.app.FoldAnalytics(ctx); err != nil {
		t.Fatal(err)
	}
	live := report()

	// Analytics exist: nothing to do.
	if ran, err := env.app.BackfillIfEmpty(ctx); err != nil || ran {
		t.Fatal("ran with analytics present", ran, err)
	}

	// A first start stopped half way (a restart during deploy): some first-reply
	// rows written, no rollups, never marked finished. The next start rebuilds.
	sysExec(t, `delete from analytics_events`)
	sysExec(t, `delete from analytics_hourly`)
	sysExec(t, `delete from analytics_state`)
	if sysInt(t, `select count(*) from analytics_handled`) == 0 {
		t.Fatal("want leftover analytics_handled rows for this case")
	}
	if ran, err := env.app.BackfillIfEmpty(ctx); err != nil || !ran {
		t.Fatal("did not rebuild after a half-finished backfill", ran, err)
	}
	if got := report(); got != live {
		t.Fatalf("report after a half-finished backfill differs:\nlive:    %s\nrebuilt: %s", live, got)
	}

	// As after migrating from Node: conversations, no analytics.
	sysExec(t, `delete from analytics_events`)
	sysExec(t, `delete from analytics_hourly`)
	sysExec(t, `delete from analytics_handled`)
	sysExec(t, `delete from analytics_state`)
	if got := report(); got == live {
		t.Fatal("wiping the analytics changed nothing")
	}

	// Two instances start at once: exactly one builds the rollups.
	var wg sync.WaitGroup
	ran := make([]bool, 2)
	for i := range ran {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var err error
			if ran[i], err = env.app.BackfillIfEmpty(ctx); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if ran[0] == ran[1] {
		t.Fatal("want exactly one backfill, got", ran)
	}
	if sysInt(t, `select count(*) from analytics_hourly`) == 0 {
		t.Fatal("no rollups built")
	}
	if got := report(); got != live {
		t.Fatalf("rebuilt report differs:\nlive:    %s\nrebuilt: %s", live, got)
	}
	// Later starts leave it alone.
	if again, err := env.app.BackfillIfEmpty(ctx); err != nil || again {
		t.Fatal("ran twice", again, err)
	}
}
