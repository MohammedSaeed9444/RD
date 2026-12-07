package rt

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// The polling session upgrades to websocket (probe, upgrade), then socket.io
// connects over the websocket and a room emit arrives.
func TestPollingUpgrade(t *testing.T) {
	srv := New(Options{}, Hooks{Connect: func(s *Socket, _ map[string]any) bool { s.Join("r"); return true }}, nil)
	hs := httptest.NewServer(srv)
	defer hs.Close()

	resp, err := http.Get(hs.URL + "/rt/?EIO=4&transport=polling")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	var hello struct{ Sid string }
	if err := json.Unmarshal(b[1:], &hello); err != nil || hello.Sid == "" {
		t.Fatalf("handshake %q", b)
	}
	ws, _, err := websocket.DefaultDialer.Dial(strings.Replace(hs.URL, "http", "ws", 1)+"/rt/?EIO=4&transport=websocket&sid="+hello.Sid, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	read := func() string {
		_ = ws.SetReadDeadline(time.Now().Add(3 * time.Second))
		_, m, err := ws.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		return string(m)
	}
	ws.WriteMessage(websocket.TextMessage, []byte("2probe"))
	if m := read(); m != "3probe" {
		t.Fatal(m)
	}
	ws.WriteMessage(websocket.TextMessage, []byte("5"))
	ws.WriteMessage(websocket.TextMessage, []byte("40"))
	if m := read(); !strings.HasPrefix(m, `40{"sid":`) {
		t.Fatal(m)
	}
	srv.To([]string{"r"}, "hello", map[string]any{"x": 1})
	if m := read(); m != `42["hello",{"x":1}]` {
		t.Fatal(m)
	}
}
