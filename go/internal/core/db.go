package core

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"log"
	"net/netip"
	"os"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

// DB holds the two pools: App connects as app_user (row-level security always
// applies); System connects as app_jobs (sees every workspace, only for jobs).
type DB struct {
	App    *pgxpool.Pool
	System *pgxpool.Pool
}

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// IsUUID reports whether s is a UUID in canonical form.
func IsUUID(s string) bool { return uuidRe.MatchString(s) }

// PoolConfig parses a URL and, with DATABASE_CA_FILE set, requires TLS checked against that CA.
func PoolConfig(url string, caFile string, max int32) (*pgxpool.Config, error) {
	pc, err := pgxpool.ParseConfig(NodeSSLMode(url))
	if err != nil {
		return nil, err
	}
	if caFile != "" {
		pem, err := os.ReadFile(caFile)
		if err != nil {
			return nil, err
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(pem) {
			return nil, fmt.Errorf("no certificates in %s", caFile)
		}
		pc.ConnConfig.TLSConfig = &tls.Config{RootCAs: pool, ServerName: pc.ConnConfig.Host, MinVersion: tls.VersionTLS12}
		pc.ConnConfig.Fallbacks = nil
	}
	if max > 0 {
		pc.MaxConns = max
	}
	pc.MaxConnIdleTime = 5 * time.Minute
	return pc, nil
}

var noVerifyRe = regexp.MustCompile(`([?&]sslmode=)no-verify(&|$)`)

// NodeSSLMode accepts the Node driver's sslmode=no-verify (the setting the live
// Render service already has): pgx calls the same thing "require", meaning TLS
// without checking the certificate.
func NodeSSLMode(url string) string {
	return noVerifyRe.ReplaceAllString(url, "${1}require${2}")
}

// OpenDB connects both pools.
func OpenDB(ctx context.Context, c *Config) (*DB, error) {
	ac, err := PoolConfig(c.DBApp, c.DBCAFile, c.DBPoolMax)
	if err != nil {
		return nil, fmt.Errorf("DATABASE_URL: %w", err)
	}
	sc, err := PoolConfig(c.DBSystem, c.DBCAFile, c.DBSystemPool)
	if err != nil {
		return nil, fmt.Errorf("DATABASE_URL_SYSTEM: %w", err)
	}
	app, err := pgxpool.NewWithConfig(ctx, ac)
	if err != nil {
		return nil, err
	}
	sys, err := pgxpool.NewWithConfig(ctx, sc)
	if err != nil {
		app.Close()
		return nil, err
	}
	return &DB{App: app, System: sys}, nil
}

func (d *DB) Close() {
	d.App.Close()
	d.System.Close()
}

// Tx is one transaction on one connection. Work registered with After runs
// only once the transaction has committed (events, emails).
type Tx struct {
	ctx   context.Context
	conn  *pgxpool.Conn
	after []func()
}

func (t *Tx) Ctx() context.Context { return t.ctx }

func (t *Tx) Exec(sql string, args ...any) (pgconn.CommandTag, error) {
	return t.conn.Exec(t.ctx, sql, args...)
}

func (t *Tx) Query(sql string, args ...any) (pgx.Rows, error) {
	return t.conn.Query(t.ctx, sql, args...)
}

func (t *Tx) QueryRow(sql string, args ...any) pgx.Row {
	return t.conn.QueryRow(t.ctx, sql, args...)
}

// SendBatch runs several queries in one round trip.
func (t *Tx) SendBatch(b *pgx.Batch) pgx.BatchResults {
	return t.conn.SendBatch(t.ctx, b)
}

// After registers fn to run after commit.
func (t *Tx) After(fn func()) { t.after = append(t.after, fn) }

// Tenant runs fn in a transaction scoped to one workspace.
func (d *DB) Tenant(ctx context.Context, workspaceID string, fn func(*Tx) error) error {
	if !IsUUID(workspaceID) {
		return errors.New("bad workspace id")
	}
	return run(ctx, d.App, workspaceID, "begin", fn)
}

// TenantSnapshot is Tenant with one snapshot for every statement (reports that
// read rollups and the events not yet folded into them must not count twice).
func (d *DB) TenantSnapshot(ctx context.Context, workspaceID string, fn func(*Tx) error) error {
	if !IsUUID(workspaceID) {
		return errors.New("bad workspace id")
	}
	return run(ctx, d.App, workspaceID, "begin isolation level repeatable read read only", fn)
}

// Global runs fn with no workspace set: only global tables and lookup functions are reachable.
func (d *DB) Global(ctx context.Context, fn func(*Tx) error) error {
	return run(ctx, d.App, "", "begin", fn)
}

// SystemTx bypasses row-level security. Only for background jobs.
func (d *DB) SystemTx(ctx context.Context, fn func(*Tx) error) error {
	return run(ctx, d.System, "", "begin", fn)
}

func run(ctx context.Context, pool *pgxpool.Pool, workspaceID, begin string, fn func(*Tx) error) (err error) {
	conn, err := pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	// One round trip: start the transaction and scope it to the workspace together.
	// The id was checked against the UUID pattern, so it is safe to inline.
	if workspaceID != "" {
		begin += "; select set_config('app.workspace_id', '" + workspaceID + "', true)"
	}
	if _, err = conn.Exec(ctx, begin); err != nil {
		return err
	}
	tx := &Tx{ctx: ctx, conn: conn}
	defer func() {
		if p := recover(); p != nil {
			_, _ = conn.Exec(context.Background(), "rollback")
			panic(p)
		}
	}()
	if err = fn(tx); err != nil {
		_, _ = conn.Exec(context.Background(), "rollback")
		return err
	}
	if _, err = conn.Exec(ctx, "commit"); err != nil {
		_, _ = conn.Exec(context.Background(), "rollback")
		return err
	}
	for _, cb := range tx.after {
		func() {
			defer func() {
				if p := recover(); p != nil {
					log.Printf("after-commit task failed: %v", p)
				}
			}()
			cb()
		}()
	}
	return nil
}

// ------------------------------------------------------------------ rows as JSON

// Rows reads every row as a map keyed by column name, with values the way the
// Node driver gave them to JSON: times as JavaScript ISO strings, UUIDs and
// inet as text, jsonb as decoded JSON.
func Rows(t *Tx, sql string, args ...any) ([]map[string]any, error) {
	rows, err := t.Query(sql, args...)
	if err != nil {
		return nil, err
	}
	return CollectMaps(rows)
}

// Row is Rows for one row; nil when there is none.
func Row(t *Tx, sql string, args ...any) (map[string]any, error) {
	rs, err := Rows(t, sql, args...)
	if err != nil || len(rs) == 0 {
		return nil, err
	}
	return rs[0], nil
}

// CollectMaps turns pgx rows into JSON-ready maps.
func CollectMaps(rows pgx.Rows) ([]map[string]any, error) {
	defer rows.Close()
	fields := rows.FieldDescriptions()
	out := []map[string]any{}
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			return nil, err
		}
		m := make(map[string]any, len(vals))
		for i, v := range vals {
			m[fields[i].Name] = JSONValue(v)
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// JSONValue converts a driver value to what encoding/json should print.
func JSONValue(v any) any {
	switch x := v.(type) {
	case nil:
		return nil
	case time.Time:
		return JSTime(x)
	case [16]byte:
		return UUIDString(x)
	case netip.Prefix:
		if x.IsSingleIP() {
			return x.Addr().String()
		}
		return x.String()
	case netip.Addr:
		return x.String()
	case pgtype.Numeric:
		f, _ := x.Float64Value()
		if !f.Valid {
			return nil
		}
		return f.Float64
	case []any:
		for i := range x {
			x[i] = JSONValue(x[i])
		}
		return x
	case map[string]any:
		return x
	default:
		return v
	}
}

// UUIDString formats 16 bytes as a UUID.
func UUIDString(b [16]byte) string {
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// JSTime prints a time the way JavaScript's Date.toJSON does.
func JSTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}

// T returns a nullable time as JSON: a JavaScript ISO string or null.
func T(t *time.Time) any {
	if t == nil {
		return nil
	}
	return JSTime(*t)
}

// S returns a nullable string as JSON.
func S(s *string) any {
	if s == nil {
		return nil
	}
	return *s
}

// IsUniqueViolation reports a unique-constraint error.
func IsUniqueViolation(err error) bool {
	var pe *pgconn.PgError
	return errors.As(err, &pe) && pe.Code == "23505"
}

// NoRows reports pgx.ErrNoRows.
func NoRows(err error) bool { return errors.Is(err, pgx.ErrNoRows) }
