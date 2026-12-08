package app

import (
	"fmt"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"rd/internal/core"
)

// Handler is the whole HTTP surface: the JSON API under /v1, socket.io at /rt,
// the built inbox, admin and widget files, and the health check.
func (a *App) Handler() http.Handler {
	mux := http.NewServeMux()
	a.routesWidget(mux)
	a.routesAuth(mux)
	a.routesConversations(mux)
	a.routesTickets(mux)
	a.routesApps(mux)
	a.routesCustomers(mux)
	a.routesWorkspace(mux)
	a.routesGroups(mux)
	a.routesAnalytics(mux)
	a.routesPlatform(mux)
	mux.HandleFunc("GET /v1/audit-logs", a.agent(200, a.auditLogs))
	mux.HandleFunc("GET /v1/operator-access-log", a.agent(200, a.operatorAccessLog))

	mux.HandleFunc("GET /health", core.Serve(200, func(w http.ResponseWriter, r *http.Request) (any, error) {
		err := a.DB.Global(r.Context(), func(tx *core.Tx) error {
			_, err := tx.Exec(`select 1`)
			return err
		})
		return map[string]any{"ok": true}, err
	}))

	mux.Handle("/rt/", a.RT)
	mux.Handle("/rt", a.RT)

	web := a.Cfg.WebDir
	static := http.StripPrefix("/static", http.FileServer(noDirs{http.Dir(web)}))
	mux.Handle("GET /static/", cacheFor(a.Cfg.IsProd, static))
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, "/inbox", http.StatusFound) })
	mux.HandleFunc("GET /inbox", func(w http.ResponseWriter, r *http.Request) { http.ServeFile(w, r, filepath.Join(web, "inbox.html")) })
	mux.HandleFunc("GET /admin", func(w http.ResponseWriter, r *http.Request) { http.ServeFile(w, r, filepath.Join(web, "admin.html")) })

	// Anything else answers like Nest did.
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		core.WriteJSON(w, 404, map[string]any{"statusCode": 404, "message": fmt.Sprintf("Cannot %s %s", r.Method, r.URL.Path), "error": "Not Found"})
	})
	return cors(mux)
}

// cors: the widget calls from host sites. Origins are checked when a session
// is created; later calls carry a bearer token, so CORS is open.
func cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/rt") {
			next.ServeHTTP(w, r)
			return
		}
		h := w.Header()
		if o := r.Header.Get("Origin"); o != "" {
			h.Set("Access-Control-Allow-Origin", o)
			h.Add("Vary", "Origin")
		}
		h.Set("Access-Control-Expose-Headers", "X-Next-Cursor")
		if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
			h.Set("Access-Control-Allow-Methods", "GET,HEAD,PUT,PATCH,POST,DELETE")
			if rh := r.Header.Get("Access-Control-Request-Headers"); rh != "" {
				h.Set("Access-Control-Allow-Headers", rh)
				h.Add("Vary", "Access-Control-Request-Headers")
			}
			h.Set("Content-Length", "0")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func cacheFor(prod bool, h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if prod {
			w.Header().Set("Cache-Control", "public, max-age=3600")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=0")
		}
		h.ServeHTTP(w, r)
	})
}

// noDirs hides directory listings.
type noDirs struct{ fs http.FileSystem }

func (n noDirs) Open(name string) (http.File, error) {
	f, err := n.fs.Open(name)
	if err != nil {
		return nil, err
	}
	if st, err := f.Stat(); err == nil && st.IsDir() {
		f.Close()
		return nil, fmt.Errorf("not found")
	}
	return f, nil
}

// ------------------------------------------------------------------ agent conversation routes

var convStatuses = []string{"open", "pending", "resolved", "closed"}

func (a *App) routesConversations(mux *http.ServeMux) {
	mux.HandleFunc("GET /v1/conversations", a.agent(200, func(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
		q := core.Query(r)
		f := ListFilter{}
		f.Status = deref(q.Str("status", core.StrOpt{Enum: convStatuses}))
		f.Assignee = deref(q.Str("assignee", core.StrOpt{Enum: []string{"me", "unassigned"}}))
		f.Q = deref(q.Str("q", core.StrOpt{Max: 200}))
		f.Label = deref(q.Str("label", core.StrOpt{UUID: true}))
		f.App = deref(q.Str("app", core.StrOpt{UUID: true}))
		f.Sort = deref(q.Str("sort", core.StrOpt{Enum: []string{"recent", "waiting"}}))
		if l := q.Int("limit", 1, 200, false, false, true); l != nil {
			f.Limit = int(*l)
		}
		if c := q.Str("cursor", core.StrOpt{Max: 500}); c != nil && *c != "" {
			cur, err := decodeCursor(*c)
			if err != nil {
				q.Fail("cursor", "Invalid cursor")
			}
			f.Cursor = cur
		}
		if err := q.Err(); err != nil {
			return nil, err
		}
		return a.listForAgent(r.Context(), w, ag, f)
	}))
	mux.HandleFunc("GET /v1/conversations/counts", a.agent(200, func(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
		return a.inboxCounts(r.Context(), ag)
	}))
	mux.HandleFunc("GET /v1/conversations/{id}", a.agent(200, func(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
		id, err := core.UUIDParam(r, "id")
		if err != nil {
			return nil, err
		}
		return a.getForAgent(r.Context(), ag, id)
	}))
	mux.HandleFunc("POST /v1/conversations/{id}/messages", a.agent(201, func(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
		in, err := core.Body(r)
		if err != nil {
			return nil, err
		}
		body := in.Str("body", core.StrOpt{Required: true, Trim: true, Min: 1, Max: 10_000})
		internal := in.Bool("isInternal", false)
		cid := in.Str("clientMessageId", core.StrOpt{Min: 8, Max: 100})
		if err := in.Err(); err != nil {
			return nil, err
		}
		id, err := core.UUIDParam(r, "id")
		if err != nil {
			return nil, err
		}
		return a.replyByAgent(r.Context(), ag, id, *body, internal != nil && *internal, deref(cid))
	}))
	mux.HandleFunc("POST /v1/conversations/{id}/status", a.agent(200, func(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
		in, err := core.Body(r)
		if err != nil {
			return nil, err
		}
		// Agents cannot close: closing happens only through the reopen-window timer.
		to := in.Str("to", core.StrOpt{Required: true, Enum: []string{"open", "pending", "resolved"}})
		reason := in.Str("reasonId", core.StrOpt{UUID: true})
		if err := in.Err(); err != nil {
			return nil, err
		}
		id, err := core.UUIDParam(r, "id")
		if err != nil {
			return nil, err
		}
		return a.changeStatus(r.Context(), ag, id, *to, deref(reason))
	}))
	mux.HandleFunc("POST /v1/conversations/{id}/assign", a.agent(200, func(w http.ResponseWriter, r *http.Request, ag *Agent) (any, error) {
		in, err := core.Body(r)
		if err != nil {
			return nil, err
		}
		if !in.Has("userId") {
			in.Fail("userId", "Required")
		}
		user := in.Str("userId", core.StrOpt{UUID: true, Nullable: true})
		if err := in.Err(); err != nil {
			return nil, err
		}
		id, err := core.UUIDParam(r, "id")
		if err != nil {
			return nil, err
		}
		return a.assign(r.Context(), ag, id, user)
	}))
}

var _ = time.Second
