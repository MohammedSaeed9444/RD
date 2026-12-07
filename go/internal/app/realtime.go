package app

import (
	"context"
	"encoding/json"
	"log"
	"sync"
	"sync/atomic"
	"time"

	"rd/internal/core"
	"rd/internal/rt"
)

// sockData is what a socket is, once authenticated.
type sockData struct {
	Kind        string // agent | widget
	WorkspaceID string
	UserID      string
	CustomerID  string
	SessionID   string

	mu      sync.Mutex
	allowed map[string]typingTarget // conversations this socket may signal on
}

type typingTarget struct {
	customerID string
	assigneeID string
	at         time.Time
}

// Rooms.
func roomWS(ws string) string          { return "ws:" + ws }
func roomAgent(u string) string        { return "agent:" + u }
func roomCustomer(c string) string     { return "customer:" + c }
func roomSession(s string) string      { return "session:" + s }
func roomConv(c string) string         { return "conv:" + c }
func roomPresence(ws, u string) string { return "presence:" + ws + ":" + u }

// ------------------------------------------------------------------ online counts across instances

// countAdd changes how many sockets are in a counted room, on every instance.
func (a *App) countAdd(room string, delta int64) int64 {
	if a.Store.Redis != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		key := "rd:n:" + room
		n, err := a.Store.Redis.IncrBy(ctx, key, delta).Result()
		if err == nil {
			a.Store.Redis.Expire(ctx, key, 48*time.Hour)
			if n < 0 {
				a.Store.Redis.Set(ctx, key, 0, 48*time.Hour)
				n = 0
			}
			return n
		}
		log.Printf("redis count failed: %v", err)
	}
	v, _ := a.counts.LoadOrStore(room, new(int64))
	n := atomic.AddInt64(v.(*int64), delta)
	if n < 0 {
		atomic.StoreInt64(v.(*int64), 0)
		n = 0
	}
	return n
}

func (a *App) count(room string) int64 {
	if a.Store.Redis != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		n, err := a.Store.Redis.Get(ctx, "rd:n:"+room).Int64()
		if err == nil {
			return n
		}
	}
	if v, ok := a.counts.Load(room); ok {
		return atomic.LoadInt64(v.(*int64))
	}
	return 0
}

// isCustomerOnline: any widget of theirs connected, on any instance.
func (a *App) isCustomerOnline(customerID string) bool { return a.count(roomCustomer(customerID)) > 0 }

// ------------------------------------------------------------------ connect / disconnect

func (a *App) onConnect(s *rt.Socket, auth map[string]any) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if tok, _ := auth["agentToken"].(string); tok != "" {
		claims := a.verifyAgentToken(tok)
		if claims == nil || !core.IsUUID(claims.UserID) {
			return false
		}
		ag, err := a.currentMembership(ctx, claims)
		if err != nil {
			log.Printf("rt: membership check: %v", err)
			return false
		}
		if ag == nil {
			return false
		}
		s.Data = &sockData{Kind: "agent", WorkspaceID: ag.WorkspaceID, UserID: ag.UserID}
		s.Join(roomWS(ag.WorkspaceID), roomAgent(ag.UserID), roomPresence(ag.WorkspaceID, ag.UserID))
		if a.countAdd(roomPresence(ag.WorkspaceID, ag.UserID), 1) == 1 {
			a.recordPresence(ctx, ag.WorkspaceID, ag.UserID, true)
		}
		return true
	}
	if tok, _ := auth["sessionToken"].(string); tok != "" {
		w, err := a.resolveSession(ctx, tok)
		if err != nil || w == nil {
			return false
		}
		s.Data = &sockData{Kind: "widget", WorkspaceID: w.WorkspaceID, CustomerID: w.CustomerID, SessionID: w.SessionID}
		s.Join(roomCustomer(w.CustomerID), roomSession(w.SessionID))
		a.countAdd(roomCustomer(w.CustomerID), 1)
		return true
	}
	return false
}

func (a *App) onDisconnect(s *rt.Socket) {
	d, ok := s.Data.(*sockData)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	switch d.Kind {
	case "agent":
		if a.countAdd(roomPresence(d.WorkspaceID, d.UserID), -1) == 0 {
			a.recordPresence(ctx, d.WorkspaceID, d.UserID, false)
		}
	case "widget":
		a.countAdd(roomCustomer(d.CustomerID), -1)
	}
}

// recordPresence writes Log in / Log out rows. A reconnect within two minutes
// (a reload) continues the session instead of starting a new one.
func (a *App) recordPresence(ctx context.Context, ws, user string, online bool) {
	err := a.DB.Tenant(ctx, ws, func(tx *core.Tx) error {
		var id int64
		var lastOnline, recent bool
		err := tx.QueryRow(`select id, online, created_at > now() - interval '2 minutes'
		  from member_presence_events where user_id = $1 order by id desc limit 1`, user).Scan(&id, &lastOnline, &recent)
		found := err == nil
		if err != nil && !core.NoRows(err) {
			return err
		}
		if found && lastOnline == online {
			return nil
		}
		if online && found && recent {
			_, err = tx.Exec(`delete from member_presence_events where id = $1`, id)
			return err
		}
		_, err = tx.Exec(`insert into member_presence_events (workspace_id, user_id, online) values ($1, $2, $3)`, ws, user, online)
		return err
	})
	if err != nil {
		log.Printf("presence failed: %v", err)
	}
}

// closeStalePresence: on a single instance, every inbox connection died with the previous run.
func (a *App) closeStalePresence(ctx context.Context) {
	_, err := a.DB.System.Exec(ctx, `insert into member_presence_events (workspace_id, user_id, online)
	  select workspace_id, user_id, false from (
	    select distinct on (workspace_id, user_id) workspace_id, user_id, online
	    from member_presence_events order by workspace_id, user_id, id desc) last
	  where online`)
	if err != nil {
		log.Printf("presence clean-up failed: %v", err)
	}
}

// ------------------------------------------------------------------ typing

// onEvent handles client events. Only "typing" is defined:
// { conversationId, typing: boolean }.
func (a *App) onEvent(s *rt.Socket, name string, args []json.RawMessage) {
	if name != "typing" || len(args) == 0 {
		return
	}
	d, ok := s.Data.(*sockData)
	if !ok {
		return
	}
	var body struct {
		ConversationID any `json:"conversationId"`
		Typing         any `json:"typing"`
	}
	if json.Unmarshal(args[0], &body) != nil {
		return
	}
	convID, _ := body.ConversationID.(string)
	if !core.IsUUID(convID) {
		return
	}
	typing := true
	if b, isBool := body.Typing.(bool); isBool && !b {
		typing = false
	}
	target, ok := a.typingTarget(d, convID)
	if !ok {
		return
	}
	agents := []string{roomConv(convID)}
	if target.assigneeID != "" {
		agents = append(agents, roomAgent(target.assigneeID))
	}
	if d.Kind == "widget" {
		a.RT.ToExcept(agents, s.ID, "typing", map[string]any{"conversationId": convID, "who": "customer", "typing": typing})
		return
	}
	a.RT.ToExcept([]string{roomCustomer(target.customerID)}, s.ID, "typing", map[string]any{"conversationId": convID, "who": "agent", "typing": typing})
	a.RT.ToExcept(agents, s.ID, "typing", map[string]any{"conversationId": convID, "who": "agent", "userId": d.UserID, "typing": typing})
}

// typingTarget checks the socket may see the conversation, cached for 30 seconds.
func (a *App) typingTarget(d *sockData, convID string) (typingTarget, bool) {
	d.mu.Lock()
	if d.allowed == nil {
		d.allowed = map[string]typingTarget{}
	}
	t, ok := d.allowed[convID]
	d.mu.Unlock()
	if ok && time.Since(t.at) < 30*time.Second {
		return t, true
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var customer string
	var assignee *string
	err := a.DB.Tenant(ctx, d.WorkspaceID, func(tx *core.Tx) error {
		return tx.QueryRow(`select customer_id::text, assignee_id::text from conversations where id = $1`, convID).Scan(&customer, &assignee)
	})
	if err != nil || (d.Kind == "widget" && customer != d.CustomerID) {
		return typingTarget{}, false
	}
	t = typingTarget{customerID: customer, assigneeID: deref(assignee), at: time.Now()}
	d.mu.Lock()
	if len(d.allowed) > 200 {
		d.allowed = map[string]typingTarget{}
	}
	d.allowed[convID] = t
	d.mu.Unlock()
	return t, true
}

// ------------------------------------------------------------------ targeted events

// agentRooms: the assignee's tabs and the tabs watching the conversation.
func agentRooms(c *Conv) []string {
	rooms := []string{roomConv(c.ID)}
	if c.AssigneeID != nil {
		rooms = append(rooms, roomAgent(*c.AssigneeID))
	}
	return rooms
}

// messageCreated: to the assignee and watchers, and to the customer unless it is
// an internal note. An unassigned conversation also tells the workspace, briefly.
func (a *App) messageCreated(c *Conv, m *Msg) {
	out := m.JSON()
	a.RT.To(agentRooms(c), "message.created", out)
	if !m.IsInternal {
		a.RT.To([]string{roomCustomer(c.CustomerID)}, "message.created", out)
	}
	if c.AssigneeID == nil && c.Status == "open" && !m.IsInternal {
		a.RT.To([]string{roomWS(c.WorkspaceID)}, "inbox.changed", map[string]any{"conversationId": c.ID, "view": "unassigned"})
	}
}

// conversationUpdated sends the list row. Lifecycle changes (new, status,
// assignee) go to the whole workspace, because they move the conversation
// between lists; anything else only to the assignee and watchers.
func (a *App) conversationUpdated(c *Conv, lifecycle bool) {
	row := c.ListJSON()
	if lifecycle {
		a.RT.To([]string{roomWS(c.WorkspaceID)}, "conversation.updated", row)
		a.RT.To([]string{roomWS(c.WorkspaceID)}, "counts.changed", map[string]any{})
	} else {
		a.RT.To(agentRooms(c), "conversation.updated", row)
	}
	a.RT.To([]string{roomCustomer(c.CustomerID)}, "conversation.updated", map[string]any{"id": c.ID, "status": c.Status})
}

func (a *App) notifyAgents(userIDs []string, payload map[string]any) {
	for _, u := range userIDs {
		a.RT.To([]string{roomAgent(u)}, "notification", payload)
	}
}

func (a *App) ticketUpdated(ws string, t map[string]any) {
	a.RT.To([]string{roomWS(ws)}, "ticket.updated", t)
}

func (a *App) disconnectAgent(ws, user string) {
	a.RT.DisconnectRoom(roomAgent(user), roomWS(ws))
}

func (a *App) disconnectSessions(ids []string) {
	for _, id := range ids {
		a.RT.DisconnectRoom(roomSession(id), "")
	}
}

// watch makes the member's open tabs follow a conversation they opened.
func (a *App) watch(userID, convID string) { a.RT.Watch(roomAgent(userID), roomConv(convID)) }
