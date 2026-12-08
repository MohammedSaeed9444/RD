package app

import (
	"context"
	"encoding/json"
	"time"

	"rd/internal/core"
)

const awayReplyEveryHours = 12

// NewMessage is a message to store.
type NewMessage struct {
	SenderType       string // customer | agent | system
	SenderUserID     string
	SenderCustomerID string
	Body             string
	IsInternal       bool
	ClientMessageID  string
}

// insertMessage stores a message once per clientMessageId (a retry returns the
// original), keeps the conversation's last-message columns current, and
// records analytics. conv is updated in place.
func (a *App) insertMessage(tx *core.Tx, an *anBatch, conv *Conv, m NewMessage) (*Msg, bool, error) {
	id := core.UUIDv7()
	if m.ClientMessageID != "" {
		var customer any
		if m.SenderType == "customer" {
			customer = conv.CustomerID
		}
		tag, err := tx.Exec(`insert into message_keys (workspace_id, conversation_id, client_message_id, message_id, message_created_at, customer_id)
		  values ($1, $2, $3, $4, now(), $5) on conflict do nothing`, conv.WorkspaceID, conv.ID, m.ClientMessageID, id, customer)
		if err != nil {
			return nil, false, err
		}
		if tag.RowsAffected() == 0 {
			existing, err := scanMsg(tx.QueryRow(`select `+msgCols+` from messages m
			  where (m.id, m.created_at) = (select message_id, message_created_at from message_keys where conversation_id = $1 and client_message_id = $2)`,
				conv.ID, m.ClientMessageID))
			if err != nil {
				return nil, false, err
			}
			return existing, true, nil
		}
	}
	var sender, senderCustomer, clientID any
	if m.SenderUserID != "" {
		sender = m.SenderUserID
	}
	if m.SenderCustomerID != "" {
		senderCustomer = m.SenderCustomerID
	}
	if m.ClientMessageID != "" {
		clientID = m.ClientMessageID
	}
	msg, err := scanMsg(tx.QueryRow(`insert into messages (id, workspace_id, conversation_id, sender_type, sender_user_id, sender_customer_id, body, is_internal, client_message_id, created_at)
	  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now()) returning `+msgCols,
		id, conv.WorkspaceID, conv.ID, m.SenderType, sender, senderCustomer, m.Body, m.IsInternal, clientID))
	if err != nil {
		return nil, false, err
	}
	if !m.IsInternal {
		before := *conv
		updated, err := scanConv(tx.QueryRow(`update conversations set
		    last_message_at = $2, last_message_body = $3, last_sender = $4::sender_type, updated_at = now(),
		    last_customer_message_at = case when $4 = 'customer' then $2 else last_customer_message_at end,
		    awaiting_since = case when $4 = 'customer' then coalesce(awaiting_since, $2)
		                          when $4 = 'agent' then null else awaiting_since end,
		    last_agent_message_at = case when $4 = 'agent' then $2 else last_agent_message_at end,
		    first_response_at = case when $4 = 'agent' then coalesce(first_response_at, now()) else first_response_at end,
		    first_response_by = case when $4 = 'agent' then coalesce(first_response_by, $5::uuid) else first_response_by end
		  where id = $1 returning `+convCols, conv.ID, msg.CreatedAt, msg.Body, m.SenderType, sender))
		if err != nil {
			return nil, false, err
		}
		*conv = *updated
		if m.SenderType == "agent" {
			if err := a.recordReply(tx, an, &before, msg); err != nil {
				return nil, false, err
			}
		}
	}
	c := *conv
	tx.After(func() { a.messageCreated(&c, msg) })
	return msg, false, nil
}

// recordReply: first response (timed from the start, or from the customer's
// message that reopened a resolved conversation), or a later reply (timed
// from the earliest customer message it answers), and who handled it.
func (a *App) recordReply(tx *core.Tx, an *anBatch, before *Conv, msg *Msg) error {
	s, err := a.settings(tx, before.WorkspaceID)
	if err != nil {
		return err
	}
	by := *msg.SenderUserID
	if before.FirstResponseAt == nil {
		start := before.cycleStart()
		secs := s.Hours.Seconds(start, msg.CreatedAt)
		an.add(before.WorkspaceID, before.AppID, &by, before.ID, start, evFirstResponse, 1, i64(secs))
		an.add(before.WorkspaceID, before.AppID, &by, before.ID, start, evFirstSLA, 1, i64(boolInt(secs <= s.FirstResponseSLA)))
	} else if before.AwaitingSince != nil {
		secs := s.Hours.Seconds(*before.AwaitingSince, msg.CreatedAt)
		an.add(before.WorkspaceID, before.AppID, &by, before.ID, msg.CreatedAt, evNextResponse, 1, i64(secs))
	}
	an.handledBy(before.WorkspaceID, before.AppID, by, before.ID, msg.CreatedAt)
	return nil
}

// transition is a race-safe status change: it applies only if the status is still conv.Status.
func (a *App) transition(tx *core.Tx, an *anBatch, conv *Conv, to, actor string, actorUserID string, data map[string]any) (*Conv, error) {
	from := conv.Status
	if !canMove(conversationMoves, from, to, actor) {
		return nil, core.Fail(409, "transition_not_allowed")
	}
	var actorID any
	if actorUserID != "" {
		actorID = actorUserID
	}
	updated, err := scanConv(tx.QueryRow(`update conversations set status = $3::conversation_status, updated_at = now(),
	    pending_since = case when $3::conversation_status = 'pending' then now() else null end,
	    resolved_at   = case when $3::conversation_status = 'resolved' then now()
	                         when $3::conversation_status = 'closed' then resolved_at else null end,
	    resolved_by   = case when $3::conversation_status = 'resolved' then coalesce($4::uuid, assignee_id)
	                         when $3::conversation_status = 'closed' then resolved_by else null end,
	    closed_at     = case when $3::conversation_status = 'closed' then now() else null end
	  where id = $1 and status = $2::conversation_status returning `+convCols, conv.ID, from, to, actorID))
	if core.NoRows(err) {
		return nil, core.Fail(409, "status_changed")
	}
	if err != nil {
		return nil, err
	}
	if data == nil {
		data = map[string]any{}
	}
	b, _ := json.Marshal(data)
	if _, err := tx.Exec(`insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, from_status, to_status, data)
	  values ($1, $2, $3, $4, $5, $6, $7, $8)`, core.UUIDv7(), conv.WorkspaceID, conv.ID, actor, actorID, from, to, string(b)); err != nil {
		return nil, err
	}
	if err := a.recordStatus(tx, an, conv, updated); err != nil {
		return nil, err
	}
	tx.After(func() { a.conversationUpdated(updated, true) })
	return updated, nil
}

// recordStatus: a resolution counts for whoever resolved it; when the customer
// reopens it, that resolution is taken back and counted as reopened.
func (a *App) recordStatus(tx *core.Tx, an *anBatch, before, after *Conv) error {
	s, err := a.settings(tx, before.WorkspaceID)
	if err != nil {
		return err
	}
	ws, app, id := before.WorkspaceID, before.AppID, before.ID
	if after.Status == "resolved" && before.Status != "resolved" && after.ResolvedAt != nil {
		secs := s.Hours.Seconds(before.CreatedAt, *after.ResolvedAt)
		at := *after.ResolvedAt
		an.add(ws, app, after.ResolvedBy, id, at, evResolved, 1, i64(secs))
		an.add(ws, app, after.ResolvedBy, id, at, evResolve, 1, nil)
		an.add(ws, app, after.ResolvedBy, id, at, evResolutionSLA, 1, i64(boolInt(secs <= s.ResolutionSLA)))
	}
	if before.Status == "resolved" && after.Status == "open" && before.ResolvedAt != nil {
		secs := s.Hours.Seconds(before.CreatedAt, *before.ResolvedAt)
		at := *before.ResolvedAt
		an.add(ws, app, before.ResolvedBy, id, at, evResolved, -1, i64(secs))
		an.add(ws, app, before.ResolvedBy, id, at, evReopened, 1, nil)
		an.add(ws, app, before.ResolvedBy, id, at, evResolutionSLA, -1, i64(boolInt(secs <= s.ResolutionSLA)))
	}
	return nil
}

// maybeAwayReply: outside business hours, or with nobody available, the
// customer gets the away message, at most once every 12 hours per conversation.
func (a *App) maybeAwayReply(tx *core.Tx, an *anBatch, conv *Conv) error {
	online, s, err := a.availability(tx, conv.WorkspaceID)
	if err != nil || online {
		return err
	}
	var one int
	err = tx.QueryRow(`select 1 from messages where conversation_id = $1 and sender_type = 'system' and not is_internal
	  and created_at > now() - make_interval(hours => $2) limit 1`, conv.ID, awayReplyEveryHours).Scan(&one)
	if err == nil {
		return nil
	}
	if !core.NoRows(err) {
		return err
	}
	_, _, err = a.insertMessage(tx, an, conv, NewMessage{SenderType: "system", Body: s.AwayMessage})
	return err
}

// ------------------------------------------------------------------ customer side

func (a *App) listForCustomer(ctx context.Context, w *WidgetCtx) (any, error) {
	out := []map[string]any{}
	err := a.DB.Tenant(ctx, w.WorkspaceID, func(tx *core.Tx) error {
		rows, err := tx.Query(`select `+prefixed("c", convCols)+`, exists (select 1 from csat_responses s where s.conversation_id = c.id) as rated
		  from conversations c where c.customer_id = $1 order by c.created_at desc limit 50`, w.CustomerID)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			c := &Conv{}
			var rated bool
			if err := rows.Scan(&c.ID, &c.WorkspaceID, &c.AppID, &c.CustomerID, &c.Status, &c.AssigneeID, &c.Subject,
				&c.LastMessageAt, &c.CustomerLastRead, &c.AgentLastRead, &c.FirstResponseAt, &c.PendingSince, &c.ClosedAt,
				&c.PreviousID, &c.ResolvedAt, &c.CreatedAt, &c.ContactReasonID,
				&c.LastBody, &c.LastSender, &c.LastCustomerAt, &c.LastAgentAt, &c.AwaitingSince,
				&c.FirstResponseBy, &c.ResolvedBy, &c.ReopenedAt, &c.GroupID, &rated); err != nil {
				return err
			}
			m := c.JSON()
			m["lastMessage"] = core.S(c.LastBody)
			m["rated"] = rated
			out = append(out, m)
		}
		return rows.Err()
	})
	return out, err
}

// customerRead marks the conversation read by the customer and tells the agents (read receipts).
func (a *App) customerRead(tx *core.Tx, w *WidgetCtx, convID string) (time.Time, error) {
	var at time.Time
	var assignee *string
	err := tx.QueryRow(`update conversations set customer_last_read = now() where id = $1 and customer_id = $2
	  returning customer_last_read, assignee_id::text`, convID, w.CustomerID).Scan(&at, &assignee)
	if core.NoRows(err) {
		return at, core.Fail(404, "not_found")
	}
	if err != nil {
		return at, err
	}
	rooms := []string{roomConv(convID)}
	if assignee != nil {
		rooms = append(rooms, roomAgent(*assignee))
	}
	tx.After(func() {
		a.RT.To(rooms, "conversation.read", map[string]any{"conversationId": convID, "by": "customer", "at": core.JSTime(at)})
	})
	return at, nil
}

func (a *App) markReadByCustomer(ctx context.Context, w *WidgetCtx, convID string) (any, error) {
	var out any
	err := a.DB.Tenant(ctx, w.WorkspaceID, func(tx *core.Tx) error {
		at, err := a.customerRead(tx, w, convID)
		out = map[string]any{"conversationId": convID, "readAt": core.JSTime(at)}
		return err
	})
	return out, err
}

// rateByCustomer: one rating per conversation, once it is resolved or closed.
func (a *App) rateByCustomer(ctx context.Context, w *WidgetCtx, convID string, rating int64, comment *string) (any, error) {
	var out map[string]any
	err := a.DB.Tenant(ctx, w.WorkspaceID, func(tx *core.Tx) error {
		conv, err := scanConv(tx.QueryRow(`select `+convCols+` from conversations where id = $1 and customer_id = $2`, convID, w.CustomerID))
		if core.NoRows(err) {
			return core.Fail(404, "not_found")
		}
		if err != nil {
			return err
		}
		s, err := a.settings(tx, w.WorkspaceID)
		if err != nil {
			return err
		}
		var enabled bool
		if err := tx.QueryRow(`select csat_enabled from workspaces`).Scan(&enabled); err != nil {
			return err
		}
		_ = s
		if !enabled {
			return core.Fail(409, "ratings_disabled")
		}
		if conv.Status != "resolved" && conv.Status != "closed" {
			return core.Fail(409, "not_resolved")
		}
		var r int
		var cm *string
		var at time.Time
		err = tx.QueryRow(`insert into csat_responses (id, workspace_id, conversation_id, customer_id, assignee_id, rating, comment)
		  values ($1, $2, $3, $4, $5, $6, $7) on conflict (conversation_id) do nothing returning rating, comment, created_at`,
			core.UUIDv7(), w.WorkspaceID, convID, w.CustomerID, conv.AssigneeID, rating, nullStr(comment)).Scan(&r, &cm, &at)
		if core.NoRows(err) {
			return core.Fail(409, "already_rated")
		}
		if err != nil {
			return err
		}
		an := &anBatch{}
		an.add(w.WorkspaceID, conv.AppID, conv.AssigneeID, convID, at, evRating, 1, i64(int64(r)))
		if err := an.flush(tx); err != nil {
			return err
		}
		out = map[string]any{"conversationId": convID, "rating": r, "comment": core.S(cm), "createdAt": core.JSTime(at)}
		tx.After(func() { a.RT.To(agentRooms(conv), "csat.created", out) })
		return nil
	})
	return out, err
}

func (a *App) messagesForCustomer(ctx context.Context, w *WidgetCtx, convID string, after *time.Time) (any, error) {
	var out []map[string]any
	err := a.DB.Tenant(ctx, w.WorkspaceID, func(tx *core.Tx) error {
		if _, err := a.customerRead(tx, w, convID); err != nil {
			return err
		}
		rows, err := tx.Query(`select `+msgCols+` from messages where conversation_id = $1 and not is_internal and deleted_at is null
		  and ($2::timestamptz is null or created_at > $2) order by created_at, id limit 500`, convID, after)
		if err != nil {
			return err
		}
		ms, err := scanMsgs(rows)
		out = msgsJSON(ms)
		return err
	})
	return out, err
}

// latestOpenConversation is the customer's newest conversation in this app that is not closed, or "".
func (a *App) latestOpenConversation(ctx context.Context, w *WidgetCtx) (string, error) {
	var id string
	err := a.DB.Tenant(ctx, w.WorkspaceID, func(tx *core.Tx) error {
		err := tx.QueryRow(`select id::text from conversations where customer_id = $1 and app_id = $2 and status <> 'closed'
		  order by created_at desc limit 1`, w.CustomerID, w.AppID).Scan(&id)
		if core.NoRows(err) {
			return nil
		}
		return err
	})
	return id, err
}

// startByCustomer starts a conversation. A retry with the same clientMessageId returns the first one.
func (a *App) startByCustomer(ctx context.Context, w *WidgetCtx, body, clientMessageID, previousID string) (map[string]any, error) {
	var out map[string]any
	err := a.DB.Tenant(ctx, w.WorkspaceID, func(tx *core.Tx) error {
		var convID, msgID string
		var msgAt time.Time
		err := tx.QueryRow(`select conversation_id::text, message_id::text, message_created_at from message_keys
		  where customer_id = $1 and client_message_id = $2 limit 1`, w.CustomerID, clientMessageID).Scan(&convID, &msgID, &msgAt)
		if err == nil {
			conv, err := getConv(tx, convID)
			if err != nil {
				return err
			}
			msg, err := scanMsg(tx.QueryRow(`select `+msgCols+` from messages where id = $1 and created_at = $2`, msgID, msgAt))
			if err != nil {
				return err
			}
			out = map[string]any{"conversation": conv.JSON(), "message": msg.JSON()}
			return nil
		}
		if !core.NoRows(err) {
			return err
		}
		var prev any
		if previousID != "" {
			prev = previousID
		}
		// A new chat starts in its app's group; one following a closed chat keeps that chat's group.
		conv, err := scanConv(tx.QueryRow(`insert into conversations (id, workspace_id, app_id, customer_id, previous_conversation_id, group_id)
		  values ($1, $2, $3, $4, $5, coalesce((select group_id from conversations where id = $5::uuid), (select default_group_id from apps where id = $3)))
		  returning `+convCols, core.UUIDv7(), w.WorkspaceID, w.AppID, w.CustomerID, prev))
		if err != nil {
			return err
		}
		if _, err := tx.Exec(`insert into conversation_events (id, workspace_id, conversation_id, actor_type, to_status) values ($1, $2, $3, 'customer', 'open')`,
			core.UUIDv7(), w.WorkspaceID, conv.ID); err != nil {
			return err
		}
		an := &anBatch{}
		an.add(w.WorkspaceID, w.AppID, nil, conv.ID, conv.CreatedAt, evNew, 1, nil)
		msg, _, err := a.insertMessage(tx, an, conv, NewMessage{SenderType: "customer", SenderCustomerID: w.CustomerID, Body: body, ClientMessageID: clientMessageID})
		if err != nil {
			return err
		}
		if err := a.maybeAwayReply(tx, an, conv); err != nil {
			return err
		}
		assigned, err := a.assignNew(tx, w.WorkspaceID, conv.ID)
		if err != nil {
			return err
		}
		if assigned == nil {
			c := *conv
			tx.After(func() { a.conversationUpdated(&c, true) })
		}
		if err := an.flush(tx); err != nil {
			return err
		}
		// The response is the conversation as it was created (before assignment), as in Node.
		created := conv.JSON()
		created["lastMessageAt"] = core.JSTime(msg.CreatedAt)
		out = map[string]any{"conversation": created, "message": msg.JSON()}
		return nil
	})
	return out, err
}

// replyByCustomer: a customer message reopens a pending or resolved conversation.
// On a closed one it starts a new conversation linked to the old.
func (a *App) replyByCustomer(ctx context.Context, w *WidgetCtx, convID, body, clientMessageID string) (map[string]any, error) {
	var out map[string]any
	closed := false
	err := a.DB.Tenant(ctx, w.WorkspaceID, func(tx *core.Tx) error {
		conv, err := lockConv(tx, convID)
		if err != nil {
			return err
		}
		if conv.CustomerID != w.CustomerID {
			return core.Fail(404, "not_found")
		}
		if conv.Status == "closed" {
			closed = true
			return nil
		}
		an := &anBatch{}
		original := *conv
		msg, dup, err := a.insertMessage(tx, an, conv, NewMessage{SenderType: "customer", SenderCustomerID: w.CustomerID, Body: body, ClientMessageID: clientMessageID})
		if err != nil {
			return err
		}
		current := conv
		if !dup && (original.Status == "pending" || original.Status == "resolved") {
			current, err = a.transition(tx, an, conv, "open", "customer", "", nil)
			if err != nil {
				return err
			}
			// Writing after a resolution starts a new cycle: the next reply is a
			// first response again, timed from this message.
			if original.Status == "resolved" {
				current, err = scanConv(tx.QueryRow(`update conversations set reopened_at = $2, first_response_at = null, first_response_by = null
				  where id = $1 returning `+convCols, current.ID, msg.CreatedAt))
				if err != nil {
					return err
				}
			}
			// A reopened conversation keeps its assignee; one with none joins the queue.
			if current.AssigneeID == nil {
				if c, err := a.assignNew(tx, w.WorkspaceID, current.ID); err != nil {
					return err
				} else if c != nil {
					current = c
				}
			}
		}
		if !dup {
			if err := a.maybeAwayReply(tx, an, current); err != nil {
				return err
			}
			// Tickets are not reopened: their assignees are told and decide.
			rows, err := tx.Query(`select distinct assignee_id::text from tickets where conversation_id = $1
			  and status not in ('resolved', 'closed') and assignee_id is not null`, convID)
			if err != nil {
				return err
			}
			assignees, err := collectStrings(rows)
			if err != nil {
				return err
			}
			if len(assignees) > 0 {
				tx.After(func() {
					a.notifyAgents(assignees, map[string]any{"kind": "customer_replied", "conversationId": convID})
				})
			}
		}
		if err := an.flush(tx); err != nil {
			return err
		}
		out = map[string]any{"conversation": current.JSON(), "message": msg.JSON()}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if closed {
		return a.startByCustomer(ctx, w, body, clientMessageID, convID)
	}
	return out, nil
}

// ------------------------------------------------------------------ agent side

func (a *App) replyByAgent(ctx context.Context, ag *Agent, convID, body string, internal bool, clientMessageID string) (any, error) {
	var out map[string]any
	var notifyEmail, notifyCustomer string
	err := a.DB.Tenant(ctx, ag.WorkspaceID, func(tx *core.Tx) error {
		conv, err := lockConv(tx, convID)
		if err != nil {
			return err
		}
		if conv.Status == "closed" {
			return core.Fail(409, "conversation_closed")
		}
		an := &anBatch{}
		msg, dup, err := a.insertMessage(tx, an, conv, NewMessage{SenderType: "agent", SenderUserID: ag.UserID, Body: body, IsInternal: internal, ClientMessageID: clientMessageID})
		if err != nil {
			return err
		}
		if !dup && !internal {
			var email *string
			if err := tx.QueryRow(`select email from customers where id = $1`, conv.CustomerID).Scan(&email); err != nil && !core.NoRows(err) {
				return err
			}
			if email != nil && *email != "" {
				notifyEmail, notifyCustomer = *email, conv.CustomerID
			}
		}
		if err := an.flush(tx); err != nil {
			return err
		}
		out = msg.JSON()
		return nil
	})
	if err != nil {
		return nil, err
	}
	// Offline follow-up: email the customer if no widget of theirs is connected.
	if notifyEmail != "" && !a.isCustomerOnline(notifyCustomer) {
		a.Mail.Send(Mail{To: notifyEmail, Subject: "You have a new reply", Text: body})
	}
	return out, nil
}

func (a *App) changeStatus(ctx context.Context, ag *Agent, convID, to, reasonID string) (any, error) {
	var out map[string]any
	err := a.DB.Tenant(ctx, ag.WorkspaceID, func(tx *core.Tx) error {
		conv, err := lockConv(tx, convID)
		if err != nil {
			return err
		}
		// Once the workspace has contact reasons, resolving needs one of them.
		var reasonName string
		if to == "resolved" {
			if reasonID != "" {
				err := tx.QueryRow(`select name from contact_reasons where id = $1 and archived_at is null`, reasonID).Scan(&reasonName)
				if core.NoRows(err) {
					return core.Fail(400, "unknown_reason")
				}
				if err != nil {
					return err
				}
			} else {
				var one int
				err := tx.QueryRow(`select 1 from contact_reasons where archived_at is null limit 1`).Scan(&one)
				if err == nil {
					return core.Fail(400, "reason_required")
				}
				if !core.NoRows(err) {
					return err
				}
			}
		} else if reasonID != "" {
			return core.Fail(400, "reason_only_when_resolving")
		}
		var data map[string]any
		if reasonName != "" {
			if _, err := tx.Exec(`update conversations set contact_reason_id = $2 where id = $1`, convID, reasonID); err != nil {
				return err
			}
			conv.ContactReasonID = &reasonID
			data = map[string]any{"reasonId": reasonID, "reason": reasonName}
		}
		an := &anBatch{}
		updated, err := a.transition(tx, an, conv, to, "agent", ag.UserID, data)
		if err != nil {
			return err
		}
		// Leaving "open" frees a slot for whoever had it; reopening may need an assignee.
		if err := a.fillQueue(tx, ag.WorkspaceID); err != nil {
			return err
		}
		if err := an.flush(tx); err != nil {
			return err
		}
		openTickets := []map[string]any{}
		if to == "resolved" {
			openTickets, err = core.Rows(tx, `select id, number, title, status from tickets where conversation_id = $1 and status not in ('resolved', 'closed')`, convID)
			if err != nil {
				return err
			}
		}
		out = map[string]any{"conversation": updated.JSON(), "openTickets": openTickets}
		return nil
	})
	return out, err
}

func (a *App) assign(ctx context.Context, ag *Agent, convID string, assignee *string) (any, error) {
	var out map[string]any
	err := a.DB.Tenant(ctx, ag.WorkspaceID, func(tx *core.Tx) error {
		if assignee != nil {
			var one int
			err := tx.QueryRow(`select 1 from workspace_members where user_id = $1 and deleted_at is null`, *assignee).Scan(&one)
			if core.NoRows(err) {
				return core.Fail(400, "not_a_member")
			}
			if err != nil {
				return err
			}
		}
		before, err := lockConv(tx, convID)
		if err != nil {
			return err
		}
		// Agents take unassigned conversations for themselves and hand back their own.
		// Moving anyone else's conversation, or giving one to someone else, is for admins and the owner.
		if ag.Role == "agent" {
			mine := before.AssigneeID != nil && *before.AssigneeID == ag.UserID
			takingFree := before.AssigneeID == nil && assignee != nil && *assignee == ag.UserID
			handingBack := mine && assignee == nil
			keeping := mine && assignee != nil && *assignee == ag.UserID
			if !(takingFree || handingBack || keeping) {
				return core.Fail(403, "forbidden")
			}
		}
		updated, err := scanConv(tx.QueryRow(`update conversations set assignee_id = $2, updated_at = now() where id = $1 returning `+convCols, convID, assignee))
		if err != nil {
			return err
		}
		prev, next := deref(before.AssigneeID), deref(assignee)
		changed := prev != next
		an := &anBatch{}
		if changed {
			data, _ := json.Marshal(map[string]any{"assigneeId": assignee, "previousAssigneeId": before.AssigneeID})
			if _, err := tx.Exec(`insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, kind, data)
			  values ($1, $2, $3, 'agent', $4, 'assigned', $5)`, core.UUIDv7(), ag.WorkspaceID, convID, ag.UserID, string(data)); err != nil {
				return err
			}
			if assignee != nil && *assignee != ag.UserID {
				who := *assignee
				tx.After(func() { a.notifyAgents([]string{who}, map[string]any{"kind": "assigned", "conversationId": convID}) })
			}
			if prev != "" && next != "" {
				now := time.Now()
				an.add(ag.WorkspaceID, before.AppID, &prev, convID, now, evTransferOut, 1, nil)
				an.add(ag.WorkspaceID, before.AppID, &next, convID, now, evTransferIn, 1, nil)
			}
		}
		tx.After(func() { a.conversationUpdated(updated, changed) })
		// Someone's load went down; a waiting conversation may now fit.
		if prev != "" && changed {
			if err := a.fillQueue(tx, ag.WorkspaceID); err != nil {
				return err
			}
		}
		if err := an.flush(tx); err != nil {
			return err
		}
		out = updated.JSON()
		return nil
	})
	return out, err
}

func prefixed(alias, cols string) string {
	// convCols columns are plain names or name::cast; qualify each with the alias.
	out := ""
	field := ""
	flush := func() {
		f := trimSpace(field)
		if f != "" {
			if out != "" {
				out += ", "
			}
			out += alias + "." + f
		}
		field = ""
	}
	for _, ch := range cols {
		if ch == ',' {
			flush()
			continue
		}
		field += string(ch)
	}
	flush()
	return out
}

func trimSpace(s string) string {
	start, end := 0, len(s)
	for start < end && (s[start] == ' ' || s[start] == '\n' || s[start] == '\t') {
		start++
	}
	for end > start && (s[end-1] == ' ' || s[end-1] == '\n' || s[end-1] == '\t') {
		end--
	}
	return s[start:end]
}
