package app

import (
	"time"

	"github.com/jackc/pgx/v5"

	"rd/internal/core"
)

// convCols is what every conversation read selects, in Conv's order.
const convCols = `id::text, workspace_id::text, app_id::text, customer_id::text, status::text, assignee_id::text, subject,
  last_message_at, customer_last_read, agent_last_read, first_response_at, pending_since, closed_at,
  previous_conversation_id::text, resolved_at, created_at, contact_reason_id::text,
  last_message_body, last_sender::text, last_customer_message_at, last_agent_message_at, awaiting_since,
  first_response_by::text, resolved_by::text, reopened_at, group_id::text`

// Conv is a conversations row.
type Conv struct {
	ID, WorkspaceID, AppID, CustomerID, Status                                              string
	AssigneeID, Subject                                                                     *string
	LastMessageAt, CustomerLastRead, AgentLastRead, FirstResponseAt, PendingSince, ClosedAt *time.Time
	PreviousID                                                                              *string
	ResolvedAt                                                                              *time.Time
	CreatedAt                                                                               time.Time
	ContactReasonID, LastBody, LastSender                                                   *string
	LastCustomerAt, LastAgentAt, AwaitingSince                                              *time.Time
	FirstResponseBy, ResolvedBy                                                             *string
	ReopenedAt                                                                              *time.Time // the customer wrote after it was resolved
	GroupID                                                                                 *string
}

// cycleStart is when the current wait for a first response began: the start,
// or the customer's message that reopened a resolved conversation.
func (c *Conv) cycleStart() time.Time {
	if c.ReopenedAt != nil {
		return *c.ReopenedAt
	}
	return c.CreatedAt
}

// convDest lists the scan targets for convCols, then any extra columns.
func convDest(c *Conv, extra ...any) []any {
	return append([]any{&c.ID, &c.WorkspaceID, &c.AppID, &c.CustomerID, &c.Status, &c.AssigneeID, &c.Subject,
		&c.LastMessageAt, &c.CustomerLastRead, &c.AgentLastRead, &c.FirstResponseAt, &c.PendingSince, &c.ClosedAt,
		&c.PreviousID, &c.ResolvedAt, &c.CreatedAt, &c.ContactReasonID,
		&c.LastBody, &c.LastSender, &c.LastCustomerAt, &c.LastAgentAt, &c.AwaitingSince,
		&c.FirstResponseBy, &c.ResolvedBy, &c.ReopenedAt, &c.GroupID}, extra...)
}

func scanConv(row pgx.Row) (*Conv, error) {
	c := &Conv{}
	if err := row.Scan(convDest(c)...); err != nil {
		return nil, err
	}
	return c, nil
}

func scanConvs(rows pgx.Rows) ([]*Conv, error) {
	defer rows.Close()
	var out []*Conv
	for rows.Next() {
		c, err := scanConv(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// replyState: who is owed a reply. The customer has written since the team last answered.
// "unanswered": no reply yet in this cycle (a reopened conversation starts a new one).
func (c *Conv) replyState() any {
	if c.LastCustomerAt == nil || (c.LastAgentAt != nil && c.LastCustomerAt.Before(*c.LastAgentAt)) {
		return nil
	}
	if c.LastAgentAt == nil || c.LastAgentAt.Before(c.cycleStart()) {
		return "unanswered"
	}
	return "awaiting_reply"
}

// JSON is the conversation as the API has always shown it.
func (c *Conv) JSON() map[string]any {
	return map[string]any{
		"id": c.ID, "appId": c.AppID, "customerId": c.CustomerID, "status": c.Status,
		"assigneeId": core.S(c.AssigneeID), "contactReasonId": core.S(c.ContactReasonID), "subject": core.S(c.Subject),
		"lastMessageAt": core.T(c.LastMessageAt), "previousConversationId": core.S(c.PreviousID),
		"customerLastRead": core.T(c.CustomerLastRead), "agentLastRead": core.T(c.AgentLastRead),
		"createdAt": core.JSTime(c.CreatedAt), "groupId": core.S(c.GroupID),
	}
}

// ListJSON adds the stored list fields, so a client can patch its list in place.
func (c *Conv) ListJSON() map[string]any {
	m := c.JSON()
	m["lastMessage"] = core.S(c.LastBody)
	m["lastSender"] = core.S(c.LastSender)
	m["replyState"] = c.replyState()
	m["lastAt"] = core.T(c.LastMessageAt)
	return m
}

// msgCols matches Msg's order.
const msgCols = `id::text, conversation_id::text, sender_type::text, sender_user_id::text, body, is_internal, client_message_id, created_at`

// Msg is a messages row.
type Msg struct {
	ID, ConversationID, SenderType string
	SenderUserID                   *string
	Body                           string
	IsInternal                     bool
	ClientMessageID                *string
	CreatedAt                      time.Time
}

func scanMsg(row pgx.Row) (*Msg, error) {
	m := &Msg{}
	if err := row.Scan(&m.ID, &m.ConversationID, &m.SenderType, &m.SenderUserID, &m.Body, &m.IsInternal, &m.ClientMessageID, &m.CreatedAt); err != nil {
		return nil, err
	}
	return m, nil
}

func scanMsgs(rows pgx.Rows) ([]*Msg, error) {
	defer rows.Close()
	out := []*Msg{}
	for rows.Next() {
		m, err := scanMsg(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func (m *Msg) JSON() map[string]any {
	return map[string]any{
		"id": m.ID, "conversationId": m.ConversationID, "senderType": m.SenderType,
		"senderUserId": core.S(m.SenderUserID), "body": m.Body, "isInternal": m.IsInternal,
		"clientMessageId": core.S(m.ClientMessageID), "createdAt": core.JSTime(m.CreatedAt),
	}
}

func msgsJSON(ms []*Msg) []map[string]any {
	out := make([]map[string]any, len(ms))
	for i, m := range ms {
		out[i] = m.JSON()
	}
	return out
}

// lockConv reads a conversation for update; 404 when missing.
func lockConv(tx *core.Tx, id string) (*Conv, error) {
	c, err := scanConv(tx.QueryRow(`select `+convCols+` from conversations where id = $1 for update`, id))
	if core.NoRows(err) {
		return nil, core.Fail(404, "not_found")
	}
	return c, err
}

func getConv(tx *core.Tx, id string) (*Conv, error) {
	c, err := scanConv(tx.QueryRow(`select `+convCols+` from conversations where id = $1`, id))
	if core.NoRows(err) {
		return nil, core.Fail(404, "not_found")
	}
	return c, err
}
