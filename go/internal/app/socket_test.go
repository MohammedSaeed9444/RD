package app

// A minimal socket.io v4 client over WebSocket, enough to check what the
// widget and the inbox receive.

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type sockEvent struct {
	Name    string
	Payload map[string]any
}

type testSocket struct {
	c      *websocket.Conn
	mu     sync.Mutex
	events []sockEvent
	closed chan struct{}
	ok     bool
}

// dial connects with the given auth and waits for the namespace answer.
// ok is false when the server refused the connection.
func dial(t testing.TB, auth map[string]string) *testSocket {
	t.Helper()
	u := strings.Replace(env.url, "http://", "ws://", 1) + "/rt/?EIO=4&transport=websocket"
	c, _, err := websocket.DefaultDialer.Dial(u, nil)
	if err != nil {
		t.Fatal(err)
	}
	s := &testSocket{c: c, closed: make(chan struct{})}
	_, open, err := c.ReadMessage()
	if err != nil || len(open) == 0 || open[0] != '0' {
		t.Fatalf("no open packet: %q %v", open, err)
	}
	b, _ := json.Marshal(auth)
	if err := c.WriteMessage(websocket.TextMessage, append([]byte("40"), b...)); err != nil {
		t.Fatal(err)
	}
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	for {
		_, msg, err := c.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		m := string(msg)
		if m == "2" {
			c.WriteMessage(websocket.TextMessage, []byte("3"))
			continue
		}
		if strings.HasPrefix(m, "40") {
			s.ok = true
			break
		}
		if strings.HasPrefix(m, "44") || strings.HasPrefix(m, "41") {
			// Refused: the server may also have sent 40 then 41 (Nest behaviour).
			break
		}
	}
	c.SetReadDeadline(time.Time{})
	go s.loop()
	if s.ok {
		// A refused socket is connected and then disconnected at once (as Nest did).
		time.Sleep(150 * time.Millisecond)
	}
	t.Cleanup(s.Close)
	return s
}

func (s *testSocket) connected() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ok
}

func (s *testSocket) handle(m string) {
	switch {
	case m == "2":
		s.mu.Lock()
		s.c.WriteMessage(websocket.TextMessage, []byte("3"))
		s.mu.Unlock()
	case strings.HasPrefix(m, "42"):
		var arr []json.RawMessage
		if json.Unmarshal([]byte(m[2:]), &arr) != nil || len(arr) == 0 {
			return
		}
		var name string
		_ = json.Unmarshal(arr[0], &name)
		var p map[string]any
		if len(arr) > 1 {
			_ = json.Unmarshal(arr[1], &p)
		}
		s.mu.Lock()
		s.events = append(s.events, sockEvent{name, p})
		s.mu.Unlock()
	case strings.HasPrefix(m, "41"):
		s.mu.Lock()
		s.ok = false
		s.mu.Unlock()
	}
}

func (s *testSocket) loop() {
	defer close(s.closed)
	for {
		_, msg, err := s.c.ReadMessage()
		if err != nil {
			return
		}
		s.handle(string(msg))
	}
}

func (s *testSocket) emit(name string, payload any) {
	b, _ := json.Marshal([]any{name, payload})
	s.mu.Lock()
	defer s.mu.Unlock()
	s.c.WriteMessage(websocket.TextMessage, append([]byte("42"), b...))
}

func (s *testSocket) Close() { s.c.Close() }

// waitFor polls the received events until match finds one.
func (s *testSocket) waitFor(t testing.TB, match func(sockEvent) bool) sockEvent {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	for {
		s.mu.Lock()
		for _, e := range s.events {
			if match(e) {
				s.mu.Unlock()
				return e
			}
		}
		s.mu.Unlock()
		select {
		case <-ctx.Done():
			t.Fatalf("timed out waiting for an event; got %v", s.names())
		case <-time.After(20 * time.Millisecond):
		}
	}
}

func (s *testSocket) has(match func(sockEvent) bool) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, e := range s.events {
		if match(e) {
			return true
		}
	}
	return false
}

func (s *testSocket) names() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for _, e := range s.events {
		out = append(out, e.Name)
	}
	return out
}

func named(name string, test func(map[string]any) bool) func(sockEvent) bool {
	return func(e sockEvent) bool { return e.Name == name && (test == nil || test(e.Payload)) }
}
