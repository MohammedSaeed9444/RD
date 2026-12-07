package rt

import (
	"bufio"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

// rawWS opens a websocket to /rt with a bare TCP connection and sends the
// socket.io CONNECT, then holds the connection idle. The client keeps no
// goroutine or buffer, so the memory measured is (almost all) the server's.
func rawWS(t testing.TB, addr string) net.Conn {
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	fmt.Fprintf(c, "GET /rt/?EIO=4&transport=websocket HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"+
		"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n", addr)
	br := bufio.NewReaderSize(c, 512)
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if line == "\r\n" {
			break
		}
	}
	// One masked text frame: 40{"sessionToken":"x"} (mask of zeros).
	payload := []byte(`40{"sessionToken":"x"}`)
	frame := []byte{0x81, 0x80 | byte(len(payload)), 0, 0, 0, 0}
	if _, err := c.Write(append(frame, payload...)); err != nil {
		t.Fatal(err)
	}
	return c
}

func heapAndStacks() uint64 {
	for range 3 {
		runtime.GC()
	}
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return m.HeapInuse + m.StackInuse
}

// TestIdleSocketMemory opens RT_MEM_SOCKETS (default 1000) idle widget-like
// sockets, each joined to two rooms, and reports the server's memory per
// connection (heap in use + goroutine stacks). It fails above 20 KB.
func TestIdleSocketMemory(t *testing.T) {
	n := 1000
	if v, err := strconv.Atoi(os.Getenv("RT_MEM_SOCKETS")); err == nil && v > 0 {
		n = v
	}
	srv := New(Options{}, Hooks{Connect: func(s *Socket, _ map[string]any) bool {
		s.Join("customer:"+s.ID, "session:"+s.ID)
		return true
	}}, nil)
	mux := http.NewServeMux()
	mux.Handle("/rt/", srv)
	hs := httptest.NewServer(mux)
	defer hs.Close()
	addr := strings.TrimPrefix(hs.URL, "http://")

	// Warm up so one-time allocations are not counted.
	warm := rawWS(t, addr)
	time.Sleep(50 * time.Millisecond)
	warm.Close()
	time.Sleep(50 * time.Millisecond)

	g0 := runtime.NumGoroutine()
	before := heapAndStacks()
	conns := make([]net.Conn, 0, n)
	for range n {
		conns = append(conns, rawWS(t, addr))
	}
	deadline := time.Now().Add(20 * time.Second)
	for {
		srv.mu.RLock()
		got := len(srv.byID)
		srv.mu.RUnlock()
		if got >= n {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("only %d of %d sockets connected", got, n)
		}
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(200 * time.Millisecond) // let connect goroutines finish
	after := heapAndStacks()
	per := float64(after-before) / float64(n)
	perG := float64(runtime.NumGoroutine()-g0) / float64(n)
	t.Logf("%d idle sockets: %.1f KB per connection (heap + stacks), %.1f goroutines per connection", n, per/1024, perG)
	for _, c := range conns {
		c.Close()
	}
	if per > 20*1024 {
		t.Fatalf("%.1f KB per idle socket, want at most 20 KB", per/1024)
	}
}
