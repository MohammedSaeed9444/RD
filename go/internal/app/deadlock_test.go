package app

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

// Many new chats at once with auto-assign on and room for all, while leaders
// move conversations between agents in both directions: nothing deadlocks,
// nothing fails, and the running counts and member loads stay exact.
func TestParallelAutoAssignNoDeadlock(t *testing.T) {
	tm := newTeam(t, 10)
	expect(t, call(t, "PATCH", "/v1/workspace", opts{token: tm.owner.token, body: map[string]any{"autoAssign": true, "maxOpenPerAgent": 100}}), 200)
	for _, a := range tm.staff {
		tm.available(t, a, true)
	}
	deadlocks := func() int64 {
		return sysInt(t, `select deadlocks from pg_stat_database where datname = current_database()`)
	}
	before := deadlocks()

	const n, workers = 300, 60
	sessions := make([]string, n)
	for i := range sessions {
		sub := fmt.Sprintf("par-%s-%d", uniq(), i)
		sessions[i] = str(expect(t, session(t, tm.app, map[string]any{"identityToken": identityToken(tm.app, map[string]any{"sub": sub})}), 200).Body, "sessionToken")
	}
	// A few conversations to shuttle between two agents while chats arrive.
	var seed []string
	for range 6 {
		seed = append(seed, tm.chat(t))
	}

	var wg sync.WaitGroup
	errs := make(chan string, n+100)
	jobs := make(chan int)
	began := time.Now()
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				c := call(t, "POST", "/v1/widget/conversations", opts{token: sessions[i], body: map[string]any{"body": "hi", "clientMessageId": fmt.Sprintf("par-msg-%d-%s", i, uniq())}})
				if c.Status != 201 {
					errs <- fmt.Sprint("create: ", c.Status, c.Body)
				}
			}
		}()
	}
	// Opposite moves: A→B on even seeds, B→A on odd ones, repeatedly.
	a, b := tm.staff[0].id, tm.staff[1].id
	for w := range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for round := range 10 {
				for k, id := range seed {
					to := a
					if (k+w+round)%2 == 0 {
						to = b
					}
					if r := call(t, "POST", "/v1/conversations/"+id+"/assign", opts{token: tm.leader.token, body: map[string]any{"userId": to}}); r.Status != 200 {
						errs <- fmt.Sprint("move: ", r.Status, r.Body)
					}
				}
			}
		}()
	}
	for i := range n {
		jobs <- i
	}
	close(jobs)
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatal(e)
	}
	took := time.Since(began)

	total := int64(n + len(seed))
	if got := sysInt(t, `select count(*) from conversations where workspace_id = $1 and status = 'open' and assignee_id is not null`, tm.owner.id); got != total {
		t.Fatalf("%d of %d assigned", got, total)
	}
	c := expect(t, call(t, "GET", "/v1/conversations/counts", opts{token: tm.leader.token}), 200)
	if int64(num(c.Body, "all")) != total || num(c.Body, "unassigned") != 0 {
		t.Fatal(c.Body)
	}
	if bad := sysInt(t, `select count(*) from workspace_members m where m.workspace_id = $1 and m.open_count <>
	    (select count(*) from conversations c where c.workspace_id = m.workspace_id and c.assignee_id = m.user_id and c.status = 'open')`, tm.owner.id); bad != 0 {
		t.Fatalf("%d members with a wrong open_count", bad)
	}
	time.Sleep(1200 * time.Millisecond) // statistics are flushed about once a second
	sysExec(t, `select pg_stat_clear_snapshot()`)
	if d := deadlocks() - before; d != 0 {
		t.Fatalf("%d deadlocks", d)
	}
	t.Logf("%d chats in %v", n, took)
}
