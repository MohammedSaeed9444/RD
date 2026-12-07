package app

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"rd/internal/core"
)

// ListFilter is GET /v1/conversations.
type ListFilter struct {
	Status, Assignee, Q, Label, App, Sort string
	Limit                                 int
	Cursor                                *listCursor
}

type listCursor struct {
	W  bool       `json:"w,omitempty"` // waiting sort: last sender was the customer
	T  *time.Time `json:"t"`
	ID string     `json:"i"`
}

func encodeCursor(c listCursor) string {
	b, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeCursor(s string) (*listCursor, error) {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil {
		return nil, err
	}
	var c listCursor
	if err := json.Unmarshal(b, &c); err != nil || !core.IsUUID(c.ID) {
		return nil, fmt.Errorf("bad cursor")
	}
	return &c, nil
}

// listForAgent reads stored columns only (last message and reply state live on
// the conversation), with keyset pages, so the cost does not grow with the
// number of open conversations.
func (a *App) listForAgent(ctx context.Context, w http.ResponseWriter, ag *Agent, f ListFilter) (any, error) {
	var where []string
	args := []any{}
	arg := func(v any) string { args = append(args, v); return fmt.Sprintf("$%d", len(args)) }
	if f.Status != "" {
		where = append(where, "c.status = "+arg(f.Status)+"::conversation_status")
	}
	switch f.Assignee {
	case "me":
		where = append(where, "c.assignee_id = "+arg(ag.UserID)+"::uuid")
	case "unassigned":
		where = append(where, "c.assignee_id is null")
	}
	if f.Q != "" {
		where = append(where, "c.id in (select m.conversation_id from messages m where m.search @@ plainto_tsquery('simple', "+arg(f.Q)+"))")
	}
	if f.Label != "" {
		where = append(where, "exists (select 1 from conversation_labels cl where cl.conversation_id = c.id and cl.label_id = "+arg(f.Label)+"::uuid)")
	}
	if f.App != "" {
		where = append(where, "c.app_id = "+arg(f.App)+"::uuid")
	}
	waiting := f.Sort == "waiting"
	wExpr := "coalesce(c.last_sender = 'customer', false)"
	order := "c.last_message_at desc nulls last, c.id desc"
	if waiting {
		// "Longest wait": first the conversations whose customer has waited longest for a reply.
		order = wExpr + " desc, c.last_message_at asc nulls last, c.id asc"
	}
	if cur := f.Cursor; cur != nil {
		id := arg(cur.ID) + "::uuid"
		if !waiting {
			if cur.T == nil {
				where = append(where, "(c.last_message_at is null and c.id < "+id+")")
			} else {
				t := arg(*cur.T) + "::timestamptz"
				where = append(where, "(c.last_message_at < "+t+" or (c.last_message_at = "+t+" and c.id < "+id+") or c.last_message_at is null)")
			}
		} else {
			wv := arg(cur.W) + "::boolean"
			var same string
			if cur.T == nil {
				same = "(c.last_message_at is null and c.id > " + id + ")"
			} else {
				t := arg(*cur.T) + "::timestamptz"
				same = "(c.last_message_at > " + t + " or (c.last_message_at = " + t + " and c.id > " + id + ") or c.last_message_at is null)"
			}
			where = append(where, "(("+wExpr+" = "+wv+" and "+same+") or ("+wv+" and not "+wExpr+"))")
		}
	}
	limit := f.Limit
	if limit <= 0 || limit > 200 {
		limit = 200
	}
	sql := `select ` + prefixed("c", convCols) + `, cu.name, cu.email, cu.kind::text, a.name,
	    (select count(*)::int from tickets t where t.conversation_id = c.id and t.status not in ('resolved', 'closed')) as open_tickets,
	    (select coalesce(json_agg(json_build_object('id', l.id, 'name', l.name, 'color', l.color) order by l.name), '[]')
	       from conversation_labels cl join labels l on l.id = cl.label_id where cl.conversation_id = c.id) as labels,
	    (select rating from csat_responses s where s.conversation_id = c.id) as rating
	  from conversations c
	  join customers cu on cu.id = c.customer_id
	  join apps a on a.id = c.app_id`
	if len(where) > 0 {
		sql += " where " + strings.Join(where, " and ")
	}
	sql += " order by " + order + " limit " + fmt.Sprint(limit+1)

	out := []map[string]any{}
	var next string
	err := a.DB.Tenant(ctx, ag.WorkspaceID, func(tx *core.Tx) error {
		rows, err := tx.Query(sql, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		var last *Conv
		n := 0
		for rows.Next() {
			n++
			if n > limit {
				break
			}
			c := &Conv{}
			var cuName, cuEmail *string
			var cuKind, appName string
			var openTickets int
			var labels json.RawMessage
			var rating *int16
			if err := rows.Scan(convDest(c, &cuName, &cuEmail, &cuKind, &appName, &openTickets, &labels, &rating)...); err != nil {
				return err
			}
			m := c.ListJSON()
			m["customer"] = map[string]any{"name": core.S(cuName), "email": core.S(cuEmail), "kind": cuKind}
			m["appName"] = appName
			m["openTickets"] = openTickets
			m["labels"] = labels
			if rating != nil {
				m["rating"] = *rating
			} else {
				m["rating"] = nil
			}
			out = append(out, m)
			last = c
		}
		if err := rows.Err(); err != nil {
			return err
		}
		if n > limit && last != nil {
			next = encodeCursor(listCursor{W: last.LastSender != nil && *last.LastSender == "customer", T: last.LastMessageAt, ID: last.ID})
		}
		return nil
	})
	if next != "" && w != nil {
		w.Header().Set("X-Next-Cursor", next)
		w.Header().Set("Access-Control-Expose-Headers", "X-Next-Cursor")
	}
	return out, err
}

// counts: mine from the member's running load, open and unassigned from the
// sharded running totals. No counting of conversations.
func (a *App) inboxCounts(ctx context.Context, ag *Agent) (any, error) {
	var mine, unassigned, all int64
	err := a.DB.Tenant(ctx, ag.WorkspaceID, func(tx *core.Tx) error {
		return tx.QueryRow(`select
		    coalesce((select open_count from workspace_members where user_id = $1), 0),
		    coalesce((select sum(open_unassigned) from conversation_counts), 0),
		    coalesce((select sum(open_all) from conversation_counts), 0)`, ag.UserID).Scan(&mine, &unassigned, &all)
	})
	return map[string]any{"mine": mine, "unassigned": unassigned, "all": all}, err
}

// getForAgent: everything the conversation page shows, in one round trip.
func (a *App) getForAgent(ctx context.Context, ag *Agent, id string) (any, error) {
	var out map[string]any
	err := a.DB.Tenant(ctx, ag.WorkspaceID, func(tx *core.Tx) error {
		b := &pgx.Batch{}
		b.Queue(`update conversations set agent_last_read = now() where id = $1 returning `+convCols, id)
		b.Queue(`select id, kind, external_id, name, email, attributes, last_seen_at from customers
		  where id = (select customer_id from conversations where id = $1)`, id)
		b.Queue(`select `+msgCols+` from messages where conversation_id = $1 and deleted_at is null order by created_at, id limit 1000`, id)
		b.Queue(`select t.id, t.number, t.title, t.status, t.priority, t.assignee_id, t.user_type as "userType", t.city, t.ride_id as "rideId",
		    cr.name as "contactReason"
		  from tickets t left join contact_reasons cr on cr.id = t.contact_reason_id where t.conversation_id = $1 order by t.created_at`, id)
		b.Queue(`select l.id, l.name, l.color from conversation_labels cl join labels l on l.id = cl.label_id where cl.conversation_id = $1 order by l.name`, id)
		b.Queue(`select rating, comment, created_at from csat_responses where conversation_id = $1`, id)
		b.Queue(`select name, platform from apps where id = (select app_id from conversations where id = $1)`, id)
		b.Queue(`select r.id, r.name from contact_reasons r where r.id = (select contact_reason_id from conversations where id = $1)`, id)
		b.Queue(`select kind, actor_type, actor_user_id, from_status, to_status, data, created_at
		  from conversation_events where conversation_id = $1 order by created_at, id`, id)
		b.Queue(`select c.id, c.status, c.created_at,
		    (select body from messages m where m.conversation_id = c.id and not m.is_internal order by m.created_at, m.id limit 1) as first_body
		  from conversations c where c.customer_id = (select customer_id from conversations where id = $1) and c.id <> $1
		  order by c.created_at desc limit 10`, id)
		br := tx.SendBatch(b)
		defer br.Close()

		conv, err := scanConv(br.QueryRow())
		if core.NoRows(err) {
			return core.Fail(404, "not_found")
		}
		if err != nil {
			return err
		}
		maps := func() ([]map[string]any, error) {
			rows, err := br.Query()
			if err != nil {
				return nil, err
			}
			return core.CollectMaps(rows)
		}
		customer, err := maps()
		if err != nil {
			return err
		}
		mrows, err := br.Query()
		if err != nil {
			return err
		}
		msgs, err := scanMsgs(mrows)
		if err != nil {
			return err
		}
		tickets, err := maps()
		if err != nil {
			return err
		}
		labels, err := maps()
		if err != nil {
			return err
		}
		csat, err := maps()
		if err != nil {
			return err
		}
		app, err := maps()
		if err != nil {
			return err
		}
		reason, err := maps()
		if err != nil {
			return err
		}
		events, err := maps()
		if err != nil {
			return err
		}
		prev, err := maps()
		if err != nil {
			return err
		}
		out = conv.JSON()
		out["customer"] = first(customer)
		out["messages"] = msgsJSON(msgs)
		out["tickets"] = tickets
		out["labels"] = labels
		out["csat"] = first(csat)
		out["app"] = first(app)
		out["contactReason"] = first(reason)
		evs := make([]map[string]any, len(events))
		for i, e := range events {
			evs[i] = map[string]any{"kind": e["kind"], "actorType": e["actor_type"], "actorUserId": e["actor_user_id"],
				"fromStatus": e["from_status"], "toStatus": e["to_status"], "data": e["data"], "createdAt": e["created_at"]}
		}
		out["events"] = evs
		ps := make([]map[string]any, len(prev))
		for i, p := range prev {
			ps[i] = map[string]any{"id": p["id"], "status": p["status"], "createdAt": p["created_at"], "firstMessage": p["first_body"]}
		}
		out["previousConversations"] = ps
		readAt := conv.AgentLastRead
		tx.After(func() {
			// Read receipt for the customer's widget; this member's tabs now follow the conversation.
			a.RT.To([]string{roomCustomer(conv.CustomerID)}, "conversation.read", map[string]any{"conversationId": id, "by": "agent", "at": core.T(readAt)})
			a.watch(ag.UserID, id)
		})
		return nil
	})
	return out, err
}

func first(rows []map[string]any) any {
	if len(rows) == 0 {
		return nil
	}
	return rows[0]
}
