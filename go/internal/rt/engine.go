// Package rt is a socket.io v4 server (Engine.IO protocol 4, socket.io
// protocol 5) for the default namespace: long-polling, websocket, and the
// polling-to-websocket upgrade. It is what socket.io-client 4.x expects, so the
// existing inbox and widget connect to it unchanged.
//
// Rooms live in memory per instance. With a Broker (Redis pub/sub), emits,
// disconnect orders and room joins reach the sockets on every instance.
package rt

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	pOpen    = '0'
	pClose   = '1'
	pPing    = '2'
	pPong    = '3'
	pMessage = '4'
	pUpgrade = '5'
	pNoop    = '6'
)

const recordSep = "\x1e"

// Options tune the engine.
type Options struct {
	PingInterval time.Duration
	PingTimeout  time.Duration
	MaxPayload   int
}

func sid() string {
	b := make([]byte, 15)
	_, _ = rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}

// Idle sockets must stay small (10k+ per instance): a 1 KB read buffer per
// connection, and write buffers borrowed from a shared pool only while a
// message is being written.
var upgrader = websocket.Upgrader{
	ReadBufferSize:  1024,
	WriteBufferSize: 4096,
	WriteBufferPool: &sync.Pool{},
	CheckOrigin:     func(*http.Request) bool { return true },
}

// maxQueued packets may wait for a websocket client; past that it is cut off.
const maxQueued = 512

// conn is one Engine.IO session.
type conn struct {
	srv *Server
	id  string

	mu        sync.Mutex
	closed    bool
	ws        *websocket.Conn // set once the session runs on a websocket
	wsQ       []string        // packets waiting for the websocket writer
	writing   bool            // a writer goroutine is draining wsQ
	upgrading bool
	buf       []string      // polling: packets waiting for the next GET
	notify    chan struct{} // polling: wakes a waiting GET
	polling   bool          // a GET is waiting
	done      chan struct{}

	lastPong time.Time
	hb       *time.Timer // heartbeat: a timer, not a goroutine per connection
	sock     *Socket
}

// wsPush queues a packet for the websocket (c.mu held). A writer goroutine
// exists only while there is something to write, so idle sockets have none.
func (c *conn) wsPush(packet string) {
	if len(c.wsQ) >= maxQueued {
		// A client that cannot keep up is cut off rather than buffered forever.
		go c.close("slow consumer")
		return
	}
	c.wsQ = append(c.wsQ, packet)
	if !c.writing {
		c.writing = true
		go c.flushWS(c.ws)
	}
}

func (c *conn) flushWS(ws *websocket.Conn) {
	for {
		c.mu.Lock()
		if c.closed || c.ws != ws || len(c.wsQ) == 0 {
			if c.ws == ws {
				c.wsQ = nil // let the backing array go
			}
			c.writing = false
			c.mu.Unlock()
			return
		}
		p := c.wsQ[0]
		c.wsQ[0] = ""
		c.wsQ = c.wsQ[1:]
		c.mu.Unlock()
		_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if err := ws.WriteMessage(websocket.TextMessage, []byte(p)); err != nil {
			c.mu.Lock()
			c.writing = false
			c.mu.Unlock()
			c.close("transport error")
			return
		}
	}
}

func (c *conn) send(packet string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	if c.ws != nil && !c.upgrading {
		c.wsPush(packet)
		return
	}
	c.buf = append(c.buf, packet)
	select {
	case c.notify <- struct{}{}:
	default:
	}
}

func (c *conn) close(reason string) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	ws := c.ws
	close(c.done)
	if c.hb != nil {
		c.hb.Stop()
	}
	c.mu.Unlock()
	if ws != nil {
		_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
		_ = ws.Close()
	}
	c.srv.removeConn(c)
	if c.sock != nil {
		c.sock.onClose(reason)
	}
}

// handlePacket processes one Engine.IO packet from the client.
func (c *conn) handlePacket(p string) {
	if p == "" {
		return
	}
	switch p[0] {
	case pPong:
		c.mu.Lock()
		c.lastPong = time.Now()
		c.mu.Unlock()
	case pPing:
		// Probe pings are handled by the websocket reader; a plain ping gets a pong.
		c.send(string(pPong) + p[1:])
	case pMessage:
		c.srv.onMessage(c, p[1:])
	case pClose:
		c.close("transport close")
	}
}

// beat runs from the heartbeat timer: it closes the session when pongs have
// stopped, otherwise sends a ping and waits for the next interval.
func (c *conn) beat() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	late := time.Since(c.lastPong) > c.srv.opt.PingInterval+c.srv.opt.PingTimeout
	c.mu.Unlock()
	if late {
		c.close("ping timeout")
		return
	}
	c.send(string(pPing))
	c.mu.Lock()
	if !c.closed {
		c.hb.Reset(c.srv.opt.PingInterval)
	}
	c.mu.Unlock()
}

// ------------------------------------------------------------------ HTTP entry

// ServeHTTP handles /rt (both transports).
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if origin := r.Header.Get("Origin"); origin != "" {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Access-Control-Allow-Credentials", "true")
		w.Header().Set("Vary", "Origin")
	} else {
		w.Header().Set("Access-Control-Allow-Origin", "*")
	}
	if r.Method == http.MethodOptions {
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST")
		w.Header().Set("Access-Control-Allow-Headers", r.Header.Get("Access-Control-Request-Headers"))
		w.WriteHeader(204)
		return
	}
	q := r.URL.Query()
	if q.Get("EIO") != "4" {
		engineError(w, 5, "Unsupported protocol version")
		return
	}
	id := q.Get("sid")
	switch q.Get("transport") {
	case "websocket":
		s.serveWebsocket(w, r, id)
	case "polling":
		if id == "" {
			if r.Method != http.MethodGet {
				engineError(w, 2, "Bad handshake method")
				return
			}
			c := s.newConn()
			c.polling = false
			w.Header().Set("Content-Type", "text/plain; charset=UTF-8")
			_, _ = io.WriteString(w, string(pOpen)+s.handshake(c.id, []string{"websocket"}))
			return
		}
		c := s.getConn(id)
		if c == nil {
			engineError(w, 1, "Session ID unknown")
			return
		}
		if r.Method == http.MethodPost {
			s.pollPost(c, w, r)
		} else {
			s.pollGet(c, w, r)
		}
	default:
		engineError(w, 0, "Transport unknown")
	}
}

func engineError(w http.ResponseWriter, code int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(400)
	_ = json.NewEncoder(w).Encode(map[string]any{"code": code, "message": msg})
}

func (s *Server) handshake(id string, upgrades []string) string {
	b, _ := json.Marshal(map[string]any{
		"sid": id, "upgrades": upgrades,
		"pingInterval": s.opt.PingInterval.Milliseconds(), "pingTimeout": s.opt.PingTimeout.Milliseconds(),
		"maxPayload": s.opt.MaxPayload,
	})
	return string(b)
}

func (s *Server) newConn() *conn {
	c := &conn{srv: s, id: sid(), notify: make(chan struct{}, 1), done: make(chan struct{}), lastPong: time.Now()}
	s.mu.Lock()
	s.conns[c.id] = c
	s.mu.Unlock()
	c.mu.Lock()
	c.hb = time.AfterFunc(s.opt.PingInterval, c.beat)
	c.mu.Unlock()
	return c
}

func (s *Server) getConn(id string) *conn {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.conns[id]
}

func (s *Server) removeConn(c *conn) {
	s.mu.Lock()
	delete(s.conns, c.id)
	s.mu.Unlock()
}

func (s *Server) pollGet(c *conn, w http.ResponseWriter, r *http.Request) {
	c.mu.Lock()
	if c.polling || (c.ws != nil && !c.upgrading) {
		c.mu.Unlock()
		engineError(w, 3, "Bad request")
		c.close("multiple polls")
		return
	}
	c.polling = true
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.polling = false
		c.mu.Unlock()
	}()
	for {
		c.mu.Lock()
		if len(c.buf) > 0 || c.closed {
			out := c.buf
			c.buf = nil
			closed := c.closed
			c.mu.Unlock()
			if closed && len(out) == 0 {
				out = []string{string(pClose)}
			}
			w.Header().Set("Content-Type", "text/plain; charset=UTF-8")
			_, _ = io.WriteString(w, strings.Join(out, recordSep))
			return
		}
		c.mu.Unlock()
		select {
		case <-c.notify:
		case <-c.done:
		case <-r.Context().Done():
			return
		case <-time.After(s.opt.PingInterval + s.opt.PingTimeout):
			// Nothing to say: the ping that the heartbeat queues will normally arrive first.
		}
	}
}

func (s *Server) pollPost(c *conn, w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, int64(s.opt.MaxPayload)+1))
	if err != nil || len(body) > s.opt.MaxPayload {
		engineError(w, 3, "Bad request")
		c.close("payload too large")
		return
	}
	for _, p := range strings.Split(string(body), recordSep) {
		c.handlePacket(p)
	}
	w.Header().Set("Content-Type", "text/html")
	_, _ = io.WriteString(w, "ok")
}

func (s *Server) serveWebsocket(w http.ResponseWriter, r *http.Request, id string) {
	var c *conn
	if id != "" {
		c = s.getConn(id)
		if c == nil {
			engineError(w, 1, "Session ID unknown")
			return
		}
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	ws.SetReadLimit(int64(s.opt.MaxPayload))
	if c == nil {
		// Straight to websocket: the open packet goes first.
		c = s.newConn()
		c.mu.Lock()
		c.ws = ws
		c.wsPush(string(pOpen) + s.handshake(c.id, []string{}))
		c.mu.Unlock()
	} else {
		c.mu.Lock()
		if c.ws != nil {
			c.mu.Unlock()
			_ = ws.Close()
			return
		}
		c.ws, c.upgrading = ws, true
		c.mu.Unlock()
	}
	// The reader gets its own goroutine and the HTTP handler returns, so an idle
	// socket keeps one small stack instead of the whole net/http call chain.
	go wsReader(c, ws)
}

func wsReader(c *conn, ws *websocket.Conn) {
	for {
		_, data, err := ws.ReadMessage()
		if err != nil {
			c.mu.Lock()
			upgrading := c.upgrading
			c.mu.Unlock()
			if upgrading {
				// A failed probe leaves the polling session as it was.
				c.mu.Lock()
				c.ws, c.wsQ, c.upgrading = nil, nil, false
				c.mu.Unlock()
				return
			}
			c.close("transport close")
			return
		}
		p := string(data)
		c.mu.Lock()
		upgrading := c.upgrading
		c.mu.Unlock()
		if upgrading {
			switch {
			case p == "2probe":
				c.mu.Lock()
				c.wsPush("3probe")
				c.mu.Unlock()
				// Let the waiting poll return so the client can pause polling.
				c.mu.Lock()
				c.buf = append(c.buf, string(pNoop))
				c.mu.Unlock()
				select {
				case c.notify <- struct{}{}:
				default:
				}
			case p == string(pUpgrade):
				c.mu.Lock()
				c.upgrading = false
				pending := c.buf
				c.buf = nil
				c.mu.Unlock()
				for _, q := range pending {
					if q != string(pNoop) {
						c.send(q)
					}
				}
			default:
				c.handlePacket(p)
			}
			continue
		}
		c.handlePacket(p)
	}
}

func logf(format string, args ...any) { log.Printf("rt: "+format, args...) }
