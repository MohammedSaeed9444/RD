// Package app is the RD domain: one file per module of the Node server.
package app

import (
	"context"
	"net/http"
	"sync"
	"time"

	"rd/internal/core"
	"rd/internal/rt"
)

// App wires the services together.
type App struct {
	Cfg   *core.Config
	DB    *core.DB
	Store *core.Store
	RT    *rt.Server
	Mail  *Mailer

	counts   sync.Map // room -> *int64 (online counts when there is no Redis)
	countsMu sync.Mutex

	keys    sync.Map // signing key cache: kid -> cachedKey
	wsCache sync.Map // workspace settings cache for the write path

	stop chan struct{}
	wg   sync.WaitGroup
}

// New builds the app; call Start for the background jobs.
func New(cfg *core.Config, db *core.DB, store *core.Store) *App {
	a := &App{Cfg: cfg, DB: db, Store: store, Mail: &Mailer{Quiet: cfg.Quiet}, stop: make(chan struct{})}
	var broker rt.Broker
	if store.Redis != nil {
		broker = rt.NewRedisBroker(store.Redis, "rd:rt")
	}
	a.RT = rt.New(rt.Options{}, rt.Hooks{Connect: a.onConnect, Event: a.onEvent, Disconnect: a.onDisconnect}, broker)
	return a
}

// Close stops jobs and sockets.
func (a *App) Close() {
	select {
	case <-a.stop:
	default:
		close(a.stop)
	}
	a.wg.Wait()
	a.RT.Close(context.Background())
}

func (a *App) ip(r *http.Request) string { return core.ClientIP(r, a.Cfg.TrustProxy) }

// every runs fn on an interval until Close.
func (a *App) every(d time.Duration, fn func(context.Context)) {
	if d <= 0 {
		return
	}
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		t := time.NewTicker(d)
		defer t.Stop()
		for {
			select {
			case <-a.stop:
				return
			case <-t.C:
				ctx, cancel := context.WithTimeout(context.Background(), d+30*time.Second)
				fn(ctx)
				cancel()
			}
		}
	}()
}

// nullStr turns "" into nil for optional text columns.
func nullStr(s *string) any {
	if s == nil || *s == "" {
		return nil
	}
	return *s
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
