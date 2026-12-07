package rt

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"
)

// Socket is one socket.io connection on the default namespace.
type Socket struct {
	ID   string
	c    *conn
	srv  *Server
	Data any // what the application attached at connect

	mu        sync.Mutex
	rooms     map[string]struct{}
	connected bool
	closed    bool
	watched   []string // conv rooms this socket follows, oldest first
}

// Hooks are the application's callbacks.
type Hooks struct {
	// Connect decides whether the socket may stay; it runs after the socket.io
	// CONNECT is acknowledged (as Nest's gateway did), so a refused socket sees
	// connect and then a server disconnect.
	Connect    func(s *Socket, auth map[string]any) bool
	Event      func(s *Socket, name string, args []json.RawMessage)
	Disconnect func(s *Socket)
}

// Server is the engine plus rooms.
type Server struct {
	opt   Options
	hooks Hooks

	mu    sync.RWMutex
	conns map[string]*conn
	rooms map[string]map[*Socket]struct{}
	byID  map[string]*Socket

	broker Broker
}

// New creates a server. broker may be nil (one instance).
func New(opt Options, hooks Hooks, broker Broker) *Server {
	if opt.PingInterval == 0 {
		opt.PingInterval = 25 * time.Second
	}
	if opt.PingTimeout == 0 {
		opt.PingTimeout = 20 * time.Second
	}
	if opt.MaxPayload == 0 {
		opt.MaxPayload = 1_000_000
	}
	s := &Server{opt: opt, hooks: hooks, conns: map[string]*conn{}, rooms: map[string]map[*Socket]struct{}{}, byID: map[string]*Socket{}}
	if broker == nil {
		broker = &localBroker{}
	}
	s.broker = broker
	broker.Subscribe(s.deliver)
	return s
}

// ------------------------------------------------------------------ socket.io packets

func (s *Server) onMessage(c *conn, data string) {
	if data == "" {
		return
	}
	typ := data[0]
	rest := data[1:]
	// Only the default namespace is served.
	if strings.HasPrefix(rest, "/") {
		comma := strings.IndexByte(rest, ',')
		nsp := rest
		if comma >= 0 {
			nsp, rest = rest[:comma], rest[comma+1:]
		} else {
			rest = ""
		}
		if nsp != "/" {
			c.send(string(pMessage) + `4` + nsp + `,{"message":"Invalid namespace"}`)
			return
		}
	}
	switch typ {
	case '0': // CONNECT
		auth := map[string]any{}
		if rest != "" {
			_ = json.Unmarshal([]byte(rest), &auth)
		}
		if c.sock != nil {
			return
		}
		sock := &Socket{ID: sid(), c: c, srv: s, rooms: map[string]struct{}{}}
		c.sock = sock
		s.mu.Lock()
		s.byID[sock.ID] = sock
		s.mu.Unlock()
		sock.mu.Lock()
		sock.connected = true
		sock.mu.Unlock()
		// The client hears "connected" only once the socket is in its rooms, so
		// nothing sent right after it connects is missed. A refused socket is
		// connected and then disconnected at once, as the Nest server did.
		go func() {
			ok := s.hooks.Connect == nil || s.hooks.Connect(sock, auth)
			c.send(string(pMessage) + `0{"sid":"` + sock.ID + `"}`)
			if !ok {
				sock.Disconnect()
			}
		}()
	case '1': // DISCONNECT
		if c.sock != nil {
			c.sock.onClose("client namespace disconnect")
		}
	case '2': // EVENT
		if c.sock == nil {
			return
		}
		// Skip an ack id, which is not used here.
		i := 0
		for i < len(rest) && rest[i] >= '0' && rest[i] <= '9' {
			i++
		}
		var arr []json.RawMessage
		if err := json.Unmarshal([]byte(rest[i:]), &arr); err != nil || len(arr) == 0 {
			return
		}
		var name string
		if err := json.Unmarshal(arr[0], &name); err != nil {
			return
		}
		if s.hooks.Event != nil {
			s.hooks.Event(c.sock, name, arr[1:])
		}
	}
}

func encodeEvent(event string, data any) (string, error) {
	b, err := json.Marshal([]any{event, data})
	if err != nil {
		return "", err
	}
	return string(pMessage) + "2" + string(b), nil
}

// Emit sends one event to this socket only.
func (sock *Socket) Emit(event string, data any) {
	p, err := encodeEvent(event, data)
	if err == nil {
		sock.c.send(p)
	}
}

// Join adds the socket to rooms on this instance.
func (sock *Socket) Join(rooms ...string) {
	sock.mu.Lock()
	if sock.closed {
		sock.mu.Unlock()
		return
	}
	for _, r := range rooms {
		sock.rooms[r] = struct{}{}
	}
	sock.mu.Unlock()
	s := sock.srv
	s.mu.Lock()
	for _, r := range rooms {
		m := s.rooms[r]
		if m == nil {
			m = map[*Socket]struct{}{}
			s.rooms[r] = m
		}
		m[sock] = struct{}{}
	}
	s.mu.Unlock()
}

// Leave removes the socket from a room.
func (sock *Socket) Leave(room string) {
	sock.mu.Lock()
	delete(sock.rooms, room)
	sock.mu.Unlock()
	s := sock.srv
	s.mu.Lock()
	if m := s.rooms[room]; m != nil {
		delete(m, sock)
		if len(m) == 0 {
			delete(s.rooms, room)
		}
	}
	s.mu.Unlock()
}

// watch follows a conversation room, keeping at most 20 per socket.
func (sock *Socket) watch(room string) {
	sock.mu.Lock()
	for _, r := range sock.watched {
		if r == room {
			sock.mu.Unlock()
			return
		}
	}
	sock.watched = append(sock.watched, room)
	var drop string
	if len(sock.watched) > 20 {
		drop = sock.watched[0]
		sock.watched = sock.watched[1:]
	}
	sock.mu.Unlock()
	if drop != "" {
		sock.Leave(drop)
	}
	sock.Join(room)
}

// Disconnect sends the server disconnect and closes the session.
func (sock *Socket) Disconnect() {
	sock.c.send(string(pMessage) + "1")
	sock.onClose("server namespace disconnect")
	// Give the packet a moment to leave before the transport closes.
	go func() {
		time.Sleep(200 * time.Millisecond)
		sock.c.close("server disconnect")
	}()
}

func (sock *Socket) onClose(reason string) {
	sock.mu.Lock()
	if sock.closed {
		sock.mu.Unlock()
		return
	}
	sock.closed = true
	rooms := make([]string, 0, len(sock.rooms))
	for r := range sock.rooms {
		rooms = append(rooms, r)
	}
	sock.rooms = map[string]struct{}{}
	wasConnected := sock.connected
	sock.mu.Unlock()
	s := sock.srv
	s.mu.Lock()
	for _, r := range rooms {
		if m := s.rooms[r]; m != nil {
			delete(m, sock)
			if len(m) == 0 {
				delete(s.rooms, r)
			}
		}
	}
	delete(s.byID, sock.ID)
	s.mu.Unlock()
	if wasConnected && s.hooks.Disconnect != nil {
		go s.hooks.Disconnect(sock)
	}
}

// ------------------------------------------------------------------ rooms, across instances

// Op is what instances tell each other.
type Op struct {
	Kind   string          `json:"k"`           // emit | disconnect | watch
	Rooms  []string        `json:"r,omitempty"` // emit: any of these rooms (a socket gets it once)
	Except string          `json:"x,omitempty"` // emit: not to this socket id
	Event  string          `json:"e,omitempty"`
	Data   json.RawMessage `json:"d,omitempty"`
	Room   string          `json:"m,omitempty"` // disconnect / watch: sockets in this room
	Target string          `json:"t,omitempty"` // watch: the room to join
	Filter string          `json:"f,omitempty"` // disconnect: only sockets also in this room
}

// To emits an event to every socket in any of the rooms, on every instance.
func (s *Server) To(rooms []string, event string, data any) { s.ToExcept(rooms, "", event, data) }

// ToExcept is To without one socket (the sender).
func (s *Server) ToExcept(rooms []string, except string, event string, data any) {
	b, err := json.Marshal(data)
	if err != nil {
		return
	}
	s.broker.Publish(Op{Kind: "emit", Rooms: rooms, Except: except, Event: event, Data: b})
}

// DisconnectRoom cuts off every socket in the room (optionally only those also in filter).
func (s *Server) DisconnectRoom(room, filter string) {
	s.broker.Publish(Op{Kind: "disconnect", Room: room, Filter: filter})
}

// Watch makes every socket in room (an agent's tabs) follow target (a conversation).
func (s *Server) Watch(room, target string) {
	s.broker.Publish(Op{Kind: "watch", Room: room, Target: target})
}

func (s *Server) socketsIn(room string) []*Socket {
	s.mu.RLock()
	defer s.mu.RUnlock()
	m := s.rooms[room]
	out := make([]*Socket, 0, len(m))
	for sock := range m {
		out = append(out, sock)
	}
	return out
}

// LocalCount is the number of sockets in a room on this instance.
func (s *Server) LocalCount(room string) int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.rooms[room])
}

// deliver applies an op to this instance's sockets.
func (s *Server) deliver(op Op) {
	switch op.Kind {
	case "emit":
		packet := string(pMessage) + `2["` + jsonEscape(op.Event) + `",` + string(op.Data) + `]`
		seen := map[*Socket]struct{}{}
		for _, r := range op.Rooms {
			for _, sock := range s.socketsIn(r) {
				if _, dup := seen[sock]; dup || sock.ID == op.Except {
					continue
				}
				seen[sock] = struct{}{}
				sock.c.send(packet)
			}
		}
	case "disconnect":
		for _, sock := range s.socketsIn(op.Room) {
			if op.Filter != "" {
				sock.mu.Lock()
				_, in := sock.rooms[op.Filter]
				sock.mu.Unlock()
				if !in {
					continue
				}
			}
			sock.Disconnect()
		}
	case "watch":
		for _, sock := range s.socketsIn(op.Room) {
			sock.watch(op.Target)
		}
	}
}

func jsonEscape(s string) string {
	b, _ := json.Marshal(s)
	return string(b[1 : len(b)-1])
}

// Close shuts every session.
func (s *Server) Close(ctx context.Context) {
	s.mu.RLock()
	cs := make([]*conn, 0, len(s.conns))
	for _, c := range s.conns {
		cs = append(cs, c)
	}
	s.mu.RUnlock()
	for _, c := range cs {
		c.close("server shutting down")
	}
	s.broker.Close()
}
