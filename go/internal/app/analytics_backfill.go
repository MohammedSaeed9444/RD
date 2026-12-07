package app

import (
	"context"
	"encoding/json"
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
	total := 0
	after := "00000000-0000-0000-0000-000000000000"
	for {
		var n int
		err := a.DB.SystemTx(ctx, func(tx *core.Tx) error {
			rows, err := tx.Query(`select `+convCols+` from conversations where id > $1 order by id limit 500`, after)
			if err != nil {
				return err
			}
			convs, err := scanConvs(rows)
			if err != nil {
				return err
			}
			n = len(convs)
			if n == 0 {
				return nil
			}
			after = convs[n-1].ID
			return a.backfillPage(tx, convs)
		})
		if err != nil {
			return total, err
		}
		total += n
		if n > 0 {
			logf("backfill: %d conversations", total)
		}
		if n < 500 {
			break
		}
		if _, err := a.foldAnalytics(ctx); err != nil {
			return total, err
		}
	}
	_, err := a.foldAnalytics(ctx)
	return total, err
}

type bfMsg struct {
	sender string
	by     *string
	at     time.Time
}

type bfEvent struct {
	kind     string
	actor    *string
	from, to *string
	data     map[string]any
	at       time.Time
}

func (a *App) backfillPage(tx *core.Tx, convs []*Conv) error {
	ids := make([]string, len(convs))
	for i, c := range convs {
		ids[i] = c.ID
	}
	msgs := map[string][]bfMsg{}
	rows, err := tx.Query(`select conversation_id::text, sender_type::text, sender_user_id::text, created_at from messages
	  where conversation_id = any($1::uuid[]) and not is_internal and deleted_at is null and sender_type in ('customer', 'agent')
	  order by created_at, id`, ids)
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
	rows, err = tx.Query(`select conversation_id::text, kind, actor_user_id::text, from_status::text, to_status::text, data, created_at
	  from conversation_events where conversation_id = any($1::uuid[]) and kind in ('status', 'assigned') order by created_at, id`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var id string
		var e bfEvent
		var data []byte
		if err := rows.Scan(&id, &e.kind, &e.actor, &e.from, &e.to, &data, &e.at); err != nil {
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
	rows, err = tx.Query(`select conversation_id::text, assignee_id::text, rating, created_at from csat_responses where conversation_id = any($1::uuid[])`, ids)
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

	an := &anBatch{}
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
		// earliest customer message it answers.
		var waiting *time.Time
		first := true
		for _, m := range msgs[id] {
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
				secs := s.Hours.Seconds(c.CreatedAt, m.at)
				an.add(ws, app, &by, id, c.CreatedAt, evFirstResponse, 1, i64(secs))
				an.add(ws, app, &by, id, c.CreatedAt, evFirstSLA, 1, i64(boolInt(secs <= s.FirstResponseSLA)))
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
