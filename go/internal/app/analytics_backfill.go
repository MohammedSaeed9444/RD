package app

import (
	"context"
	"encoding/json"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"rd/internal/core"
)

// BackfillAnalytics rebuilds the analytics rollups from raw history: every
// conversation's messages, status and assignment events and rating, credited
// by the same rules as the live write path. Run it once after migration 017,
// before the server takes traffic (live events written meanwhile would count twice).
func (a *App) BackfillAnalytics(ctx context.Context, logf func(string, ...any)) (int, error) {
	if err := a.DB.SystemTx(ctx, func(tx *core.Tx) error {
		for _, t := range []string{"analytics_events", "analytics_hourly", "analytics_handled"} {
			if _, err := tx.Exec(`delete from ` + t); err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return 0, err
	}
	n, err := a.backfill(ctx, logf, time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC))
	if err == nil {
		err = a.DB.SystemTx(ctx, func(tx *core.Tx) error {
			_, err := tx.Exec(`insert into analytics_state (backfilled_at) values (now())
			  on conflict (id) do update set backfilled_at = excluded.backfilled_at`)
			return err
		})
	}
	return n, err
}

// backfill replays history written before the cutoff. Anything at or after it
// is the live path's: on a first start the server is already taking traffic,
// and the live writes count it (first replies are shared through
// analytics_handled, so a conversation is never counted handled twice).
func (a *App) backfill(ctx context.Context, logf func(string, ...any), before time.Time) (int, error) {
	// Pages of conversation ids go to a few workers. Each rebuilds its pages
	// (first replies go to analytics_handled as on the live path), sums the
	// events in memory and writes rollup rows directly, so the backfill never
	// goes through analytics_events and the fold.
	// Leave one system connection for the jobs (and the first-start lock).
	const pageSize = 2000
	workers := max(1, min(4, int(a.Cfg.DBSystemPool)-1))
	pages := make(chan []string, workers)
	errs := make(chan error, 2*workers+1)
	var done atomic.Int64
	var wg sync.WaitGroup
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			groups := foldGroups{}
			write := func() error {
				err := a.DB.SystemTx(ctx, func(tx *core.Tx) error { return upsertHourly(tx, groups) })
				groups = foldGroups{}
				return err
			}
			defer func() {
				if err := write(); err != nil {
					errs <- err
				}
			}()
			for ids := range pages {
				err := a.DB.SystemTx(ctx, func(tx *core.Tx) error {
					rows, err := tx.Query(`select `+convCols+` from conversations where id = any($1::uuid[])`, ids)
					if err != nil {
						return err
					}
					convs, err := scanConvs(rows)
					if err != nil {
						return err
					}
					return a.backfillPage(tx, convs, groups, before)
				})
				if err == nil && len(groups) > 20000 {
					err = write()
				}
				if err != nil {
					errs <- err
					cancel()
					return
				}
				logf("backfill: %d conversations", done.Add(int64(len(ids))))
			}
		}()
	}
	after := "00000000-0000-0000-0000-000000000000"
	var listErr error
	for ctx.Err() == nil {
		var ids []string
		listErr = a.DB.SystemTx(ctx, func(tx *core.Tx) error {
			rows, err := tx.Query(`select id::text from conversations where id > $1 and created_at < $3 order by id limit $2`, after, pageSize, before)
			if err != nil {
				return err
			}
			defer rows.Close()
			for rows.Next() {
				var id string
				if err := rows.Scan(&id); err != nil {
					return err
				}
				ids = append(ids, id)
			}
			return rows.Err()
		})
		if listErr != nil || len(ids) == 0 {
			break
		}
		after = ids[len(ids)-1]
		select {
		case pages <- ids:
		case <-ctx.Done():
		}
		if len(ids) < pageSize {
			break
		}
	}
	close(pages)
	wg.Wait()
	close(errs)
	if err := <-errs; err != nil {
		return int(done.Load()), err
	}
	if listErr != nil {
		return int(done.Load()), listErr
	}
	_, err := a.foldAnalytics(ctx)
	return int(done.Load()), err
}

type bfMsg struct {
	sender string
	by     *string
	at     time.Time
}

type bfEvent struct {
	kind      string
	actorType string
	actor     *string
	from, to *string
	data     map[string]any
	at       time.Time
}

func (a *App) backfillPage(tx *core.Tx, convs []*Conv, sink foldGroups, before time.Time) error {
	ids := make([]string, len(convs))
	for i, c := range convs {
		ids[i] = c.ID
	}
	msgs := map[string][]bfMsg{}
	rows, err := tx.Query(`select conversation_id::text, sender_type::text, sender_user_id::text, created_at from messages
	  where conversation_id = any($1::uuid[]) and not is_internal and deleted_at is null and sender_type in ('customer', 'agent')
	    and created_at < $2
	  order by created_at, id`, ids, before)
	if err != nil {
		return err
	}
	for rows.Next() {
		var id string
		var m bfMsg
		if err := rows.Scan(&id, &m.sender, &m.by, &m.at); err != nil {
			rows.Close()
			return err
		}
		msgs[id] = append(msgs[id], m)
	}
	rows.Close()
	events := map[string][]bfEvent{}
	rows, err = tx.Query(`select conversation_id::text, kind, actor_type, actor_user_id::text, from_status::text, to_status::text, data, created_at
	  from conversation_events where conversation_id = any($1::uuid[]) and kind in ('status', 'assigned') and created_at < $2
	  order by created_at, id`, ids, before)
	if err != nil {
		return err
	}
	for rows.Next() {
		var id string
		var e bfEvent
		var data []byte
		if err := rows.Scan(&id, &e.kind, &e.actorType, &e.actor, &e.from, &e.to, &data, &e.at); err != nil {
			rows.Close()
			return err
		}
		_ = json.Unmarshal(data, &e.data)
		events[id] = append(events[id], e)
	}
	rows.Close()
	type rating struct {
		by *string
		r  int16
		at time.Time
	}
	ratings := map[string]rating{}
	rows, err = tx.Query(`select conversation_id::text, assignee_id::text, rating, created_at from csat_responses where conversation_id = any($1::uuid[]) and created_at < $2`, ids, before)
	if err != nil {
		return err
	}
	for rows.Next() {
		var id string
		var r rating
		if err := rows.Scan(&id, &r.by, &r.r, &r.at); err != nil {
			rows.Close()
			return err
		}
		ratings[id] = r
	}
	rows.Close()

	an := &anBatch{sink: sink}
	str := func(v any) *string {
		if s, ok := v.(string); ok && s != "" {
			return &s
		}
		return nil
	}
	for _, c := range convs {
		s, err := a.settings(tx, c.WorkspaceID)
		if err != nil {
			return err
		}
		ws, app, id := c.WorkspaceID, c.AppID, c.ID
		an.add(ws, app, nil, id, c.CreatedAt, evNew, 1, nil)

		// Replies: the first timed from the start, each later one from the
		// earliest customer message it answers. A customer reopening a resolved
		// conversation starts a new cycle: the next reply is a first response
		// again, timed from the reopening message.
		var reopens []time.Time
		for _, e := range events[id] {
			if e.kind == "status" && e.actorType == "customer" && e.from != nil && *e.from == "resolved" && e.to != nil && *e.to == "open" {
				reopens = append(reopens, e.at)
			}
		}
		var waiting *time.Time
		first := true
		start := c.CreatedAt
		for _, m := range msgs[id] {
			for len(reopens) > 0 && !reopens[0].After(m.at) {
				start, first, waiting = reopens[0], true, nil
				reopens = reopens[1:]
			}
			if m.sender == "customer" {
				if waiting == nil {
					t := m.at
					waiting = &t
				}
				continue
			}
			if m.by == nil {
				continue
			}
			by := *m.by
			if first {
				secs := s.Hours.Seconds(start, m.at)
				an.add(ws, app, &by, id, start, evFirstResponse, 1, i64(secs))
				an.add(ws, app, &by, id, start, evFirstSLA, 1, i64(boolInt(secs <= s.FirstResponseSLA)))
				first = false
			} else if waiting != nil {
				an.add(ws, app, &by, id, m.at, evNextResponse, 1, i64(s.Hours.Seconds(*waiting, m.at)))
			}
			waiting = nil
			an.handledBy(ws, app, by, id, m.at)
		}

		evs := events[id]
		var assignee *string
		for i, e := range evs {
			if e.kind == "assigned" {
				prev, next := str(e.data["previousAssigneeId"]), str(e.data["assigneeId"])
				if prev != nil && next != nil && *prev != *next {
					an.add(ws, app, prev, id, e.at, evTransferOut, 1, nil)
					an.add(ws, app, next, id, e.at, evTransferIn, 1, nil)
				}
				assignee = next
				continue
			}
			if e.to == nil || *e.to != "resolved" {
				continue
			}
			by := e.actor
			if by == nil {
				by = assignee
			}
			an.add(ws, app, by, id, e.at, evResolve, 1, nil)
			reopened := false
			for _, x := range evs[i+1:] {
				if x.kind == "status" {
					reopened = x.from != nil && *x.from == "resolved" && x.to != nil && *x.to == "open"
					break
				}
			}
			if reopened {
				an.add(ws, app, by, id, e.at, evReopened, 1, nil)
				continue
			}
			secs := s.Hours.Seconds(c.CreatedAt, e.at)
			an.add(ws, app, by, id, e.at, evResolved, 1, i64(secs))
			an.add(ws, app, by, id, e.at, evResolutionSLA, 1, i64(boolInt(secs <= s.ResolutionSLA)))
		}
		if r, ok := ratings[id]; ok {
			an.add(ws, app, r.by, id, r.at, evRating, 1, i64(int64(r.r)))
		}
	}
	return an.flush(tx)
}

// backfillLock is the advisory lock key that keeps the first-start backfill to
// one instance ("rd backfill" in ASCII).
const backfillLock = 0x7264206261636b66

// BackfillIfEmpty runs the analytics backfill once, on the first start after
// migrating a database that has conversations but no analytics yet (Render's
// free plan has no shell to run "rd backfill-analytics"). It holds an advisory
// lock so only one instance does it; the others, and later starts, see that
// analytics exist (or the lock is taken) and skip. The server keeps serving
// meanwhile: history before the start time is replayed, later activity is
// counted by the live path.
func (a *App) BackfillIfEmpty(ctx context.Context) (bool, error) {
	conn, err := a.DB.System.Acquire(ctx)
	if err != nil {
		return false, err
	}
	defer conn.Release()
	var got bool
	if err := conn.QueryRow(ctx, `select pg_try_advisory_lock($1)`, int64(backfillLock)).Scan(&got); err != nil {
		return false, err
	}
	if !got {
		return false, nil // another instance is on it
	}
	defer func() { _, _ = conn.Exec(context.Background(), `select pg_advisory_unlock($1)`, int64(backfillLock)) }()
	// analytics_state says a backfill finished. Rows in the rollups without it
	// are a backfill that was stopped half way: start again from nothing.
	var done, hasConvs bool
	if err := conn.QueryRow(ctx, `select exists (select 1 from analytics_state),
	    exists (select 1 from conversations)`).Scan(&done, &hasConvs); err != nil {
		return false, err
	}
	if done {
		return false, nil
	}
	if !hasConvs {
		// A new database: the live path counts everything from the start.
		_, err := conn.Exec(ctx, `insert into analytics_state (backfilled_at) values (now()) on conflict do nothing`)
		return false, err
	}
	// Clear any partial rows and take the cutoff in one transaction: history
	// before it is replayed, later activity is the live path's.
	var before time.Time
	if err := a.DB.SystemTx(ctx, func(tx *core.Tx) error {
		for _, t := range []string{"analytics_events", "analytics_hourly", "analytics_handled"} {
			if _, err := tx.Exec(`delete from ` + t); err != nil {
				return err
			}
		}
		return tx.QueryRow(`select now()`).Scan(&before)
	}); err != nil {
		return false, err
	}
	start := time.Now()
	n, err := a.backfill(ctx, func(string, ...any) {}, before)
	if err != nil {
		return false, err
	}
	if _, err := conn.Exec(ctx, `insert into analytics_state (backfilled_at) values (now()) on conflict do nothing`); err != nil {
		return false, err
	}
	log.Printf("analytics: first-start backfill rebuilt %d conversations in %v", n, time.Since(start).Round(time.Millisecond))
	return true, nil
}
