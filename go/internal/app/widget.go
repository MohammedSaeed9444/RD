package app

import (
	"net/http"
	"time"

	"rd/internal/core"
)

// Endpoints the embedded widget calls. Everything except /session needs a widget session.

type WidgetHandler func(w http.ResponseWriter, r *http.Request, wc *WidgetCtx) (any, error)

func (a *App) widget(status int, h WidgetHandler) http.HandlerFunc {
	return core.Serve(status, func(w http.ResponseWriter, r *http.Request) (any, error) {
		tok := core.Bearer(r)
		if tok == "" {
			return nil, core.Fail(401, "session_invalid")
		}
		wc, err := a.resolveSession(r.Context(), tok)
		if err != nil {
			return nil, err
		}
		if wc == nil {
			return nil, core.Fail(401, "session_invalid")
		}
		return h(w, r, wc)
	})
}

func (a *App) routesWidget(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/widget/session", core.Serve(200, a.hSession))
	mux.HandleFunc("GET /v1/widget/config", a.widget(200, func(w http.ResponseWriter, r *http.Request, wc *WidgetCtx) (any, error) {
		var out map[string]any
		err := a.DB.Tenant(r.Context(), wc.WorkspaceID, func(tx *core.Tx) error {
			online, s, err := a.availability(tx, wc.WorkspaceID)
			if err != nil {
				return err
			}
			out = map[string]any{"online": online, "greeting": s.Greeting, "awayMessage": s.AwayMessage, "csatEnabled": s.CsatEnabled}
			return nil
		})
		return out, err
	}))
	mux.HandleFunc("POST /v1/widget/logout", a.widget(200, func(w http.ResponseWriter, r *http.Request, wc *WidgetCtx) (any, error) {
		err := a.DB.Tenant(r.Context(), wc.WorkspaceID, func(tx *core.Tx) error {
			tx.After(func() { a.disconnectSessions([]string{wc.SessionID}) })
			_, err := tx.Exec(`update widget_sessions set revoked_at = now(), expires_at = least(expires_at, now()) where id = $1`, wc.SessionID)
			return err
		})
		return map[string]any{"loggedOut": true}, err
	}))
	mux.HandleFunc("GET /v1/widget/conversations", a.widget(200, func(w http.ResponseWriter, r *http.Request, wc *WidgetCtx) (any, error) {
		return a.listForCustomer(r.Context(), wc)
	}))
	mux.HandleFunc("POST /v1/widget/conversations", a.widget(201, func(w http.ResponseWriter, r *http.Request, wc *WidgetCtx) (any, error) {
		body, cid, err := messageBody(r)
		if err != nil {
			return nil, err
		}
		// One chat per customer and app: a customer who still has a chat that is not
		// closed writes into it (reopening it if resolved), even when the widget asks
		// for a new one, for example because it had not loaded that chat yet.
		if id, err := a.latestOpenConversation(r.Context(), wc); err != nil {
			return nil, err
		} else if id != "" {
			return a.replyByCustomer(r.Context(), wc, id, body, cid)
		}
		return a.startByCustomer(r.Context(), wc, body, cid, "")
	}))
	mux.HandleFunc("GET /v1/widget/conversations/{id}/messages", a.widget(200, func(w http.ResponseWriter, r *http.Request, wc *WidgetCtx) (any, error) {
		id, err := core.UUIDParam(r, "id")
		if err != nil {
			return nil, err
		}
		var after *time.Time
		if s := r.URL.Query().Get("after"); s != "" {
			t, err := time.Parse(time.RFC3339Nano, s)
			if err != nil {
				return nil, core.Invalid(core.Issue{Path: "", Message: "Invalid datetime"})
			}
			after = &t
		}
		return a.messagesForCustomer(r.Context(), wc, id, after)
	}))
	mux.HandleFunc("POST /v1/widget/conversations/{id}/messages", a.widget(201, func(w http.ResponseWriter, r *http.Request, wc *WidgetCtx) (any, error) {
		id, err := core.UUIDParam(r, "id")
		if err != nil {
			return nil, err
		}
		body, cid, err := messageBody(r)
		if err != nil {
			return nil, err
		}
		return a.replyByCustomer(r.Context(), wc, id, body, cid)
	}))
	mux.HandleFunc("POST /v1/widget/conversations/{id}/read", a.widget(200, func(w http.ResponseWriter, r *http.Request, wc *WidgetCtx) (any, error) {
		id, err := core.UUIDParam(r, "id")
		if err != nil {
			return nil, err
		}
		return a.markReadByCustomer(r.Context(), wc, id)
	}))
	mux.HandleFunc("POST /v1/widget/conversations/{id}/rating", a.widget(201, func(w http.ResponseWriter, r *http.Request, wc *WidgetCtx) (any, error) {
		in, err := core.Body(r)
		if err != nil {
			return nil, err
		}
		rating := in.Int("rating", 1, 5, true, false, false)
		comment := in.Str("comment", core.StrOpt{Trim: true, Max: 2000})
		if err := in.Err(); err != nil {
			return nil, err
		}
		id, err := core.UUIDParam(r, "id")
		if err != nil {
			return nil, err
		}
		return a.rateByCustomer(r.Context(), wc, id, *rating, comment)
	}))
}

func messageBody(r *http.Request) (string, string, error) {
	in, err := core.Body(r)
	if err != nil {
		return "", "", err
	}
	body := in.Str("body", core.StrOpt{Required: true, Trim: true, Min: 1, Max: 10_000})
	cid := in.Str("clientMessageId", core.StrOpt{Required: true, Min: 8, Max: 100})
	if err := in.Err(); err != nil {
		return "", "", err
	}
	return *body, *cid, nil
}

func (a *App) hSession(w http.ResponseWriter, r *http.Request) (any, error) {
	in, err := core.Body(r)
	if err != nil {
		return nil, err
	}
	req := &SessionRequest{Origin: r.Header.Get("Origin"), IP: a.ip(r), UserAgent: r.Header.Get("User-Agent")}
	req.WidgetKey = deref(in.Str("widgetKey", core.StrOpt{Required: true, Min: 1, Max: 100}))
	req.IdentityToken = deref(in.Str("identityToken", core.StrOpt{Max: 8192}))
	req.GuestToken = deref(in.Str("guestToken", core.StrOpt{Max: 200}))
	if c := in.Object("context"); c != nil {
		req.Context = map[string]string{}
		for k, max := range map[string]int{"locale": 35, "timeZone": 64, "language": 35} {
			if v := c.Str(k, core.StrOpt{Max: max}); v != nil && *v != "" {
				req.Context[k] = *v
			}
		}
		in.Merge("context", c)
	}
	if p := in.Object("profile"); p != nil {
		req.Profile.Name = p.Str("name", core.StrOpt{Trim: true, Min: 1, Max: 100})
		req.Profile.Email = p.Str("email", core.StrOpt{Trim: true, Email: true, Max: 254})
		req.Profile.Username = p.Str("username", core.StrOpt{Trim: true, Min: 1, Max: 64})
		in.Merge("profile", p)
	}
	if err := in.Err(); err != nil {
		return nil, err
	}
	return a.CreateSession(r.Context(), req)
}
