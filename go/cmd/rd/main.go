// Command rd is the RD support platform server.
//
//	rd [serve]                          HTTP API, socket.io and background jobs
//	rd migrate                          apply migrations/NNN_*.sql in order
//	rd platform-admin grant|revoke <email> | list
//	rd backfill-analytics               rebuild the analytics rollups from history
//
// Settings come from the environment only (the same names as the Node server).
// rd never reads a .env file.
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	_ "time/tzdata"

	"github.com/jackc/pgx/v5"

	"rd/internal/app"
	"rd/internal/core"
)

func main() {
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	cmd := "serve"
	args := os.Args[1:]
	if len(args) > 0 {
		cmd, args = args[0], args[1:]
	}
	cfg, err := core.LoadConfig()
	if err != nil {
		log.Fatal(err)
	}
	switch cmd {
	case "serve":
		err = serve(cfg)
	case "migrate":
		err = core.Migrate(context.Background(), cfg.DBMigrate, cfg.DBCAFile, cfg.Migrations, cfg.AppUserPass, log.Printf)
	case "platform-admin":
		err = platformAdmin(cfg, args)
	case "backfill-analytics":
		err = backfill(cfg)
	default:
		fmt.Fprintln(os.Stderr, "usage: rd [serve|migrate|platform-admin|backfill-analytics]")
		os.Exit(2)
	}
	if err != nil {
		log.Fatal(err)
	}
}

func serve(cfg *core.Config) error {
	ctx := context.Background()
	db, err := core.OpenDB(ctx, cfg)
	if err != nil {
		return err
	}
	defer db.Close()
	store, err := core.NewStore(cfg.RedisURL)
	if err != nil {
		return err
	}
	defer store.Close()
	a := app.New(cfg, db, store)
	a.Start()
	srv := &http.Server{
		Addr:              fmt.Sprintf(":%d", cfg.Port),
		Handler:           a.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	ln, err := net.Listen("tcp", srv.Addr)
	if err != nil {
		return err
	}
	log.Printf("API listening on %s  (agent inbox: %s/inbox)", cfg.PublicURL, cfg.PublicURL)
	if !cfg.IsProd {
		log.Printf("Development mode: using default secrets. Set NODE_ENV=production to require real ones.")
	}
	done := make(chan error, 1)
	go func() { done <- srv.Serve(ln) }()
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	select {
	case err := <-done:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
	case <-stop:
		log.Printf("shutting down")
		sctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		_ = srv.Shutdown(sctx)
	}
	a.Close()
	return nil
}

// platformAdmin gives or takes away access to /admin. It connects with the
// migration login (DATABASE_URL_MIGRATE, else DATABASE_URL_SYSTEM).
func platformAdmin(cfg *core.Config, args []string) error {
	if len(args) == 0 || (args[0] != "list" && (len(args) < 2 || (args[0] != "grant" && args[0] != "revoke"))) {
		fmt.Fprintln(os.Stderr, "usage: rd platform-admin grant|revoke <email>   or   rd platform-admin list")
		os.Exit(2)
	}
	ctx := context.Background()
	pc, err := core.PoolConfig(cfg.DBMigrate, cfg.DBCAFile, 1)
	if err != nil {
		return err
	}
	conn, err := pgx.ConnectConfig(ctx, pc.ConnConfig)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)
	if args[0] == "list" {
		rows, err := conn.Query(ctx, `select email, name from users where is_super_admin order by email`)
		if err != nil {
			return err
		}
		n := 0
		for rows.Next() {
			var email, name string
			if err := rows.Scan(&email, &name); err != nil {
				return err
			}
			fmt.Printf("%s  (%s)\n", email, name)
			n++
		}
		if n == 0 {
			fmt.Println("No platform admins.")
		}
		return rows.Err()
	}
	email := args[1]
	tag, err := conn.Exec(ctx, `update users set is_super_admin = $2, updated_at = now() where lower(email) = lower($1)`, email, args[0] == "grant")
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("no account with the email %s; sign up first at /inbox", email)
	}
	if args[0] == "grant" {
		fmt.Printf("%s can now sign in at /admin.\n", email)
	} else {
		fmt.Printf("%s can no longer use /admin.\n", email)
	}
	return nil
}

func backfill(cfg *core.Config) error {
	ctx := context.Background()
	db, err := core.OpenDB(ctx, cfg)
	if err != nil {
		return err
	}
	defer db.Close()
	store, err := core.NewStore("")
	if err != nil {
		return err
	}
	a := app.New(cfg, db, store)
	defer a.Close()
	n, err := a.BackfillAnalytics(ctx, log.Printf)
	if err != nil {
		return err
	}
	log.Printf("backfill done: %d conversations", n)
	return nil
}
