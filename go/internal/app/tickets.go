package app

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"rd/internal/core"
)

const ticketSelect = `select t.id, t.number, t.conversation_id, t.customer_id, t.title, t.description, t.status::text as status,
  t.priority::text as priority, t.assignee_id, t.source::text as source, t.created_by, t.resolved_at, t.created_at, t.updated_at,
  t.contact_reason_id, cr.name as contact_reason_name, t.user_type, t.city, t.ride_id, t.customer_ref, t.driver_ref
  from tickets t left join contact_reasons cr on cr.id = t.contact_reason_id`

func toTicket(r map[string]any) map[string]any {
	return map[string]any{
		"id": r["id"], "number": r["number"], "conversationId": r["conversation_id"], "customerId": r["customer_id"],
		"title": r["title"], "description": r["description"], "status": r["status"], "priority": r["priority"],
		"assigneeId": r["assignee_id"], "source": r["source"], "createdBy": r["created_by"],
		"resolvedAt": r["resolved_at"], "createdAt": r["created_at"], "updatedAt": r["updated_at"],
		"contactReasonId": r["contact_reason_id"], "contactReason": r["contact_reason_name"],
		"userType": r["user_type"], "city": r["city"], "rideId": r["ride_id"],
		"customerRef": r["customer_ref"], "driverRef": r["driver_ref"],
	}
}

func getTicket(tx *core.Tx, id string) (map[string]any, error) {
	t, err := core.Row(tx, ticketSelect+` where t.id = $1`, id)
	if err != nil {
		return nil, err
	}
	if t == nil {
		return nil, core.Fail(404, "not_found")
	}
	return toTicket(t), nil
}

func (a *App) routesTickets(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/tickets", a.agent(201, a.createTicket))
	mux.HandleFunc("GET /v1/tickets", a.agent(200, a.listTickets))
	mux.HandleFunc("GET /v1/tickets/{id}", a.agent(200, a.getTicketH))
	mux.HandleFunc("PATCH /v1/tickets/{id}", a.agent(200, a.updateTicket))
	mux.HandleFunc("POST /v1/tickets/{id}/status", a.agent(200, a.ticketStatus))
	mux.HandleFunc("POST /v1/tickets/{id}/notify-customer", a.agent(201, a.notifyCustomer))
}

var priorities = []string{"low", "normal", "high", "urgent"}

func ticketEvent(tx *core.Tx, ag *Agent, id, kind string, data any) error {
	b, _ := json.Marshal(data)
	_, err := tx.Exec(`insert into ticket_events (id, workspace_id, ticket_id, actor_user_id, kind, data) values ($1, $2, $3, $4, $5, $6)`,
		core.UUIDv7(), ag.WorkspaceID, id, ag.UserID, kind, string(b))
	return err
}

// ticketNote: ticket progress shows in the conversation as an internal note.
func (a *App) ticketNote(tx *core.Tx, conv *Conv, body string) error {
	_, _, err := a.insertMessage(tx, &anBatch{}, conv, NewMessage{SenderType: "system", Body: body, IsInternal: true})
	return err
}

func (a *App) createTicket(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	convID := in.Str("conversationId", core.StrOpt{UUID: true})
	title := in.Str("title", core.StrOpt{Trim: true, Min: 1, Max: 300})
	desc := in.Str("description", core.StrOpt{Max: 20_000})
	prio := in.Str("priority", core.StrOpt{Enum: priorities, Default: core.Ptr("normal")})
	assignee := in.Str("assigneeId", core.StrOpt{UUID: true})
	status := in.Str("status", core.StrOpt{Enum: []string{"open", "in_progress", "pending", "resolved"}, Default: core.Ptr("open")})
	reasonID := in.Str("contactReasonId", core.StrOpt{UUID: true})
	userType := in.Str("userType", core.StrOpt{Enum: []string{"driver", "customer"}})
	city := in.Str("city", core.StrOpt{Enum: []string{"Baghdad", "Basra", "Mosul"}})
	rideID := in.Str("rideId", core.StrOpt{Trim: true, Max: 100})
	custRef := in.Str("customerRef", core.StrOpt{Trim: true, Max: 100})
	drvRef := in.Str("driverRef", core.StrOpt{Trim: true, Max: 100})
	if err := in.Err(); err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		var conv *Conv
		if convID != nil {
			c, err := getConv(tx, *convID)
			if err != nil {
				return core.Fail(404, "conversation_not_found")
			}
			conv = c
		}
		var reasonName string
		if reasonID != nil {
			err := tx.QueryRow(`select name from contact_reasons where id = $1 and archived_at is null`, *reasonID).Scan(&reasonName)
			if core.NoRows(err) {
				return core.Fail(400, "unknown_reason")
			}
			if err != nil {
				return err
			}
		}
		t := ""
		if title != nil {
			t = strings.TrimSpace(*title)
		}
		if t == "" && reasonName != "" {
			t = reasonName
			if rideID != nil && *rideID != "" {
				t += " · Ride " + *rideID
			}
		}
		if t == "" {
			return core.Fail(400, "title_or_reason_required")
		}
		// Row-locked counter: gap-free ticket numbers per workspace.
		var number int64
		if err := tx.QueryRow(`update workspace_counters set next_ticket_no = next_ticket_no + 1 returning next_ticket_no - 1`).Scan(&number); err != nil {
			return err
		}
		var cid, cust any
		if conv != nil {
			cid, cust = conv.ID, conv.CustomerID
		}
		id := core.UUIDv7()
		if _, err := tx.Exec(`insert into tickets (id, workspace_id, number, conversation_id, customer_id, title, description, priority, assignee_id, created_by,
		    status, resolved_at, contact_reason_id, user_type, city, ride_id, customer_ref, driver_ref)
		  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::ticket_status, case when $11::ticket_status = 'resolved' then now() end,
		    $12, $13, $14, $15, $16, $17)`,
			id, ag.WorkspaceID, number, cid, cust, t, nullStr(desc), *prio, assignee, ag.UserID, *status, reasonID, userType,
			nullStr(city), nullStr(rideID), nullStr(custRef), nullStr(drvRef)); err != nil {
			return err
		}
		if err := ticketEvent(tx, ag, id, "created", map[string]any{"number": number}); err != nil {
			return err
		}
		if conv != nil {
			if err := a.ticketNote(tx, conv, fmt.Sprintf("Ticket #%d created: %s", number, t)); err != nil {
				return err
			}
		}
		out, err = getTicket(tx, id)
		if err != nil {
			return err
		}
		res := out
		tx.After(func() { a.ticketUpdated(ag.WorkspaceID, res) })
		return nil
	})
	return out, err
}

func (a *App) listTickets(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	q := core.Query(r)
	status := q.Str("status", core.StrOpt{Enum: []string{"open", "in_progress", "pending", "resolved", "closed"}})
	assignee := q.Str("assignee", core.StrOpt{Enum: []string{"me"}})
	search := q.Str("q", core.StrOpt{Max: 200})
	if err := q.Err(); err != nil {
		return nil, err
	}
	out := []map[string]any{}
	err := a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		rows, err := core.Rows(tx, ticketSelect+`
		  where ($1::ticket_status is null or t.status = $1)
		    and ($2::text is null or t.assignee_id = $3)
		    and ($4::text is null or t.search @@ plainto_tsquery('simple', $4) or t.ride_id = $4)
		  order by case t.priority when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end, t.created_at desc
		  limit 200`, status, assignee, ag.UserID, search)
		for _, t := range rows {
			out = append(out, toTicket(t))
		}
		return err
	})
	return out, err
}

func (a *App) getTicketH(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		t, err := getTicket(tx, id)
		if err != nil {
			return err
		}
		events, err := core.Rows(tx, `select kind, actor_user_id, data, created_at from ticket_events where ticket_id = $1 order by created_at`, id)
		if err != nil {
			return err
		}
		t["events"] = events
		out = t
		return nil
	})
	return out, err
}

// ticketStatus never changes the conversation silently: resolving the last
// unresolved ticket of an open or pending conversation asks the agent.
func (a *App) ticketStatus(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	to := in.Str("to", core.StrOpt{Required: true, Enum: []string{"open", "in_progress", "pending", "resolved"}})
	if err := in.Err(); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		var from string
		var number int64
		var convID *string
		err := tx.QueryRow(`select status::text, number, conversation_id::text from tickets where id = $1 for update`, id).Scan(&from, &number, &convID)
		if core.NoRows(err) {
			return core.Fail(404, "not_found")
		}
		if err != nil {
			return err
		}
		if !canMove(ticketMoves, from, *to, "agent") {
			return core.Fail(409, "transition_not_allowed")
		}
		tag, err := tx.Exec(`update tickets set status = $3::ticket_status, updated_at = now(),
		    resolved_at = case when $3::ticket_status = 'resolved' then now() else null end
		  where id = $1 and status = $2::ticket_status`, id, from, *to)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return core.Fail(409, "status_changed")
		}
		if err := ticketEvent(tx, ag, id, "status_changed", map[string]any{"from": from, "to": *to}); err != nil {
			return err
		}
		prompt, canNotify := false, false
		if convID != nil {
			conv, err := getConv(tx, *convID)
			if err != nil {
				return err
			}
			if conv.Status != "closed" {
				if err := a.ticketNote(tx, conv, fmt.Sprintf("Ticket #%d moved to %s", number, ticketStatusLabel[*to])); err != nil {
					return err
				}
			}
			if *to == "resolved" {
				var one int
				err := tx.QueryRow(`select 1 from tickets where conversation_id = $1 and id <> $2 and status not in ('resolved', 'closed') limit 1`, conv.ID, id).Scan(&one)
				if err != nil && !core.NoRows(err) {
					return err
				}
				prompt = core.NoRows(err) && (conv.Status == "open" || conv.Status == "pending")
				canNotify = conv.Status == "closed"
			}
		}
		t, err := getTicket(tx, id)
		if err != nil {
			return err
		}
		tx.After(func() { a.ticketUpdated(ag.WorkspaceID, t) })
		out = map[string]any{"ticket": t, "promptResolveConversation": prompt, "canNotifyCustomer": canNotify}
		return nil
	})
	return out, err
}

func (a *App) updateTicket(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	title := in.Str("title", core.StrOpt{Trim: true, Min: 1, Max: 300})
	desc := in.Str("description", core.StrOpt{Max: 20_000})
	prio := in.Str("priority", core.StrOpt{Enum: priorities})
	assignee := in.Str("assigneeId", core.StrOpt{UUID: true, Nullable: true})
	if err := in.Err(); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	patch := map[string]any{}
	if title != nil {
		patch["title"] = *title
	}
	if desc != nil {
		patch["description"] = *desc
	}
	if prio != nil {
		patch["priority"] = *prio
	}
	if in.Has("assigneeId") {
		patch["assigneeId"] = assignee
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		tag, err := tx.Exec(`update tickets set title = coalesce($2, title), description = coalesce($3, description),
		    priority = coalesce($4::ticket_priority, priority),
		    assignee_id = case when $5 then $6::uuid else assignee_id end, updated_at = now()
		  where id = $1`, id, title, desc, prio, in.Has("assigneeId"), assignee)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return core.Fail(404, "not_found")
		}
		if err := ticketEvent(tx, ag, id, "updated", patch); err != nil {
			return err
		}
		out, err = getTicket(tx, id)
		if err != nil {
			return err
		}
		t := out
		tx.After(func() { a.ticketUpdated(ag.WorkspaceID, t) })
		return nil
	})
	return out, err
}

// notifyCustomer: an update about a ticket whose conversation is closed starts
// a new conversation linked to the old one, with the agent's message.
func (a *App) notifyCustomer(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	body := in.Str("body", core.StrOpt{Required: true, Trim: true, Min: 1, Max: 10_000})
	if err := in.Err(); err != nil {
		return nil, err
	}
	id, err := core.UUIDParam(r, "id")
	if err != nil {
		return nil, err
	}
	var out map[string]any
	err = a.DB.Tenant(r.Context(), ag.WorkspaceID, func(tx *core.Tx) error {
		var convID *string
		err := tx.QueryRow(`select conversation_id::text from tickets where id = $1`, id).Scan(&convID)
		if core.NoRows(err) {
			return core.Fail(404, "not_found")
		}
		if err != nil {
			return err
		}
		if convID == nil {
			return core.Fail(409, "no_conversation")
		}
		old, err := getConv(tx, *convID)
		if err != nil {
			return err
		}
		if old.Status != "closed" {
			return core.Fail(409, "conversation_not_closed")
		}
		conv, err := scanConv(tx.QueryRow(`insert into conversations (id, workspace_id, app_id, customer_id, previous_conversation_id, status, assignee_id)
		  values ($1, $2, $3, $4, $5, 'open', $6) returning `+convCols, core.UUIDv7(), ag.WorkspaceID, old.AppID, old.CustomerID, old.ID, ag.UserID))
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, to_status) values ($1, $2, $3, 'agent', $4, 'open')`,
			core.UUIDv7(), ag.WorkspaceID, conv.ID, ag.UserID); err != nil {
			return err
		}
		created := *conv
		an := &anBatch{}
		an.add(ag.WorkspaceID, conv.AppID, nil, conv.ID, conv.CreatedAt, evNew, 1, nil)
		msg, _, err := a.insertMessage(tx, an, conv, NewMessage{SenderType: "agent", SenderUserID: ag.UserID, Body: *body})
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`update tickets set conversation_id = $2, updated_at = now() where id = $1`, id, conv.ID); err != nil {
			return err
		}
		if err := ticketEvent(tx, ag, id, "customer_notified", map[string]any{"conversationId": conv.ID}); err != nil {
			return err
		}
		if err := an.flush(tx); err != nil {
			return err
		}
		c := conv
		tx.After(func() { a.conversationUpdated(c, true) })
		out = map[string]any{"conversation": created.JSON(), "message": msg.JSON()}
		return nil
	})
	return out, err
}
