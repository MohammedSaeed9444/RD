package app

import (
	"context"
	"log"
	"time"

	"rd/internal/core"
)

// Start runs the background jobs. Every one of them is safe on several
// instances at once (skip locked, idempotent deletes).
func (a *App) Start() {
	a.every(a.Cfg.SweepInterval, func(ctx context.Context) {
		if _, err := a.Sweep(ctx); err != nil {
			log.Printf("sweep failed: %v", err)
		}
	})
	a.every(a.Cfg.FoldInterval, func(ctx context.Context) {
		if _, err := a.foldAnalytics(ctx); err != nil {
			log.Printf("analytics fold failed: %v", err)
		}
	})
	a.every(a.Cfg.MaintenanceEvery, func(ctx context.Context) {
		if err := a.Maintain(ctx); err != nil {
			log.Printf("maintenance failed: %v", err)
		}
	})
	// First start on a database migrated from Node: build the analytics once,
	// in the background so /health and traffic are served meanwhile.
	go func() {
		if _, err := a.BackfillIfEmpty(context.Background()); err != nil {
			log.Printf("analytics: first-start backfill failed (run \"rd backfill-analytics\"): %v", err)
		}
	}()
	// With one instance, presence rows left open by a crash are closed now.
	// With Redis (several instances) another instance may still hold them.
	if a.Store.Redis == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		a.closeStalePresence(ctx)
		cancel()
	}
}

// FoldAnalytics folds pending analytics events now (tests, backfill).
func (a *App) FoldAnalytics(ctx context.Context) (int, error) { return a.foldAnalytics(ctx) }

// Sweep runs the state machine timers across all workspaces:
//
//	pending  -> resolved  after pending_timeout_days with no customer reply
//	resolved -> closed    after reopen_window_days
//	ticket resolved -> closed after ticket_close_days
func (a *App) Sweep(ctx context.Context) (map[string]int, error) {
	out := map[string]int{"conversations": 0, "tickets": 0}
	err := a.DB.SystemTx(ctx, func(tx *core.Tx) error {
		rows, err := tx.Query(`with due as (
		    select c.id, c.status as from_status,
		      case when c.status = 'pending' then 'resolved' else 'closed' end::conversation_status as to_status
		    from conversations c join workspaces w on w.id = c.workspace_id
		    where (c.status = 'pending'  and c.pending_since < now() - make_interval(days => w.pending_timeout_days))
		       or (c.status = 'resolved' and c.resolved_at   < now() - make_interval(days => w.reopen_window_days))
		    limit 1000
		    for update of c skip locked
		  ), moved as (
		    update conversations c set status = due.to_status, updated_at = now(),
		      pending_since = null,
		      resolved_at = case when due.to_status = 'resolved' then now() else c.resolved_at end,
		      resolved_by = case when due.to_status = 'resolved' then c.assignee_id else c.resolved_by end,
		      closed_at   = case when due.to_status = 'closed' then now() else null end
		    from due where c.id = due.id and c.status = due.from_status
		    returning ` + prefixed("c", convCols) + `, due.from_status::text
		  ), logged as (
		    insert into conversation_events (id, workspace_id, conversation_id, actor_type, from_status, to_status)
		    select gen_random_uuid(), workspace_id::uuid, id::uuid, 'timer', from_status::conversation_status, status::conversation_status from moved
		  )
		  select * from moved`)
		if err != nil {
			return err
		}
		type moved struct {
			c    *Conv
			from string
		}
		var all []moved
		for rows.Next() {
			c := &Conv{}
			var from string
			if err := rows.Scan(convDest(c, &from)...); err != nil {
				rows.Close()
				return err
			}
			all = append(all, moved{c, from})
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		an := &anBatch{}
		for _, m := range all {
			before := *m.c
			before.Status = m.from
			if err := a.recordStatus(tx, an, &before, m.c); err != nil {
				return err
			}
			c := m.c
			tx.After(func() { a.conversationUpdated(c, true) })
		}
		if err := an.flush(tx); err != nil {
			return err
		}
		tag, err := tx.Exec(`with due as (
		    select t.id from tickets t join workspaces w on w.id = t.workspace_id
		    where t.status = 'resolved' and t.resolved_at < now() - make_interval(days => w.ticket_close_days)
		    limit 1000
		    for update of t skip locked
		  ), moved as (
		    update tickets t set status = 'closed', closed_at = now(), updated_at = now()
		    from due where t.id = due.id and t.status = 'resolved'
		    returning t.id, t.workspace_id
		  )
		  insert into ticket_events (id, workspace_id, ticket_id, kind, data)
		  select gen_random_uuid(), workspace_id, id, 'status_changed', '{"from":"resolved","to":"closed","by":"timer"}' from moved`)
		if err != nil {
			return err
		}
		out["conversations"], out["tickets"] = len(all), int(tag.RowsAffected())
		return nil
	})
	if err == nil && !a.Cfg.Quiet && (out["conversations"] > 0 || out["tickets"] > 0) {
		log.Printf("sweeper: moved %d conversations, closed %d tickets", out["conversations"], out["tickets"])
	}
	return out, err
}

// Maintain deletes widget sessions that ended more than a day ago (in batches,
// so the table never needs a long lock) and keeps monthly partitions ahead.
func (a *App) Maintain(ctx context.Context) error {
	for i := 0; i < 100; i++ {
		var n int64
		err := a.DB.SystemTx(ctx, func(tx *core.Tx) error {
			tag, err := tx.Exec(`delete from widget_sessions where id in (
			    select id from widget_sessions where expires_at < now() - interval '1 day' limit 5000)`)
			n = tag.RowsAffected()
			return err
		})
		if err != nil {
			return err
		}
		if n < 5000 {
			break
		}
	}
	return a.DB.SystemTx(ctx, func(tx *core.Tx) error {
		_, err := tx.Exec(`select ensure_month_partitions(3)`)
		return err
	})
}
