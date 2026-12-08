package app

// Test environment: a fresh database on the local development PostgreSQL
// (node scripts/dev-db.mjs, port 54329), all migrations, and the server on an
// httptest listener. Never point TEST_PG_ADMIN at a shared or live database:
// the tests create and drop databases and set role passwords.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/jackc/pgx/v5"

	"rd/internal/core"
)

var env *testEnv

type testEnv struct {
	url    string
	app    *App
	sys    *pgx.Conn // superuser on the test database
	dbName string
}

func TestMain(m *testing.M) {
	admin := os.Getenv("TEST_PG_ADMIN")
	if admin == "" {
		admin = "postgres://postgres:postgres@localhost:54329/postgres"
	}
	if strings.Contains(admin, "supabase") || strings.Contains(admin, "render.com") {
		fmt.Println("refusing to run tests against a hosted database")
		os.Exit(2)
	}
	code, err := run(m, admin)
	if err != nil {
		fmt.Println("test setup failed:", err)
		os.Exit(1)
	}
	os.Exit(code)
}

func run(m *testing.M, admin string) (int, error) {
	ctx := context.Background()
	ac, err := pgx.Connect(ctx, admin)
	if err != nil {
		return 0, fmt.Errorf("local database not reachable (start it with: node scripts/dev-db.mjs): %w", err)
	}
	defer ac.Close(ctx)
	// RD_TEST_DB reuses a database kept by an earlier run (RD_KEEP_DB=1), e.g.
	// to time reports again on seeded benchmark data. Only rd_gotest_* names.
	name, reuse := os.Getenv("RD_TEST_DB"), true
	if name == "" {
		name, reuse = fmt.Sprintf("rd_gotest_%d", time.Now().UnixNano()), false
	} else if !strings.HasPrefix(name, "rd_gotest_") {
		return 0, fmt.Errorf("RD_TEST_DB must name an rd_gotest_ database")
	}
	if !reuse {
		if _, err := ac.Exec(ctx, `create database `+name+` encoding 'UTF8' template template0`); err != nil {
			return 0, err
		}
	}
	defer func() {
		if reuse || os.Getenv("RD_KEEP_DB") != "" {
			fmt.Println("kept test database", name)
			return
		}
		_, _ = ac.Exec(context.Background(), `drop database if exists `+name+` with (force)`)
	}()
	base := strings.TrimSuffix(admin, "/postgres")
	sysURL := base + "/" + name
	// Roles and their passwords are shared by every database on the server, so
	// the tests change none: they sign in as the admin and take the app roles
	// with the "role" startup parameter (privileges and row-level security are
	// then exactly those of app_user / app_jobs).
	if err := core.Migrate(ctx, sysURL, "", "../../../migrations", "", func(string, ...any) {}); err != nil {
		return 0, fmt.Errorf("migrate: %w", err)
	}
	t := true
	cfg := &core.Config{
		Port: 0, PublicURL: "http://localhost",
		DBApp:     sysURL + "?role=app_user",
		DBSystem:  sysURL + "?role=app_jobs",
		DBPoolMax: 20, DBSystemPool: 4,
		AgentJWTSecret:      []byte("test-secret"),
		SecretEncryptionKey: bytes.Repeat([]byte{7}, 32),
		WidgetSessionHours:  24,
		IPSessionsPerMinute: 1000, SubSessionsPerMinute: 30, AppSessionsPerMinute: 100000,
		WebDir: "../../../dist/web", Quiet: true, TrustProxy: t,
	}
	db, err := core.OpenDB(ctx, cfg)
	if err != nil {
		return 0, err
	}
	defer db.Close()
	store, _ := core.NewStore("")
	a := New(cfg, db, store)
	srv := httptest.NewServer(a.Handler())
	defer srv.Close()
	defer a.Close()
	sys, err := pgx.Connect(ctx, sysURL)
	if err != nil {
		return 0, err
	}
	defer sys.Close(ctx)
	env = &testEnv{url: srv.URL, app: a, sys: sys, dbName: name}
	return m.Run(), nil
}

// ------------------------------------------------------------------ HTTP helpers

type res struct {
	Status int
	Body   any
	Header http.Header
}

func (r res) M() map[string]any { m, _ := r.Body.(map[string]any); return m }
func (r res) L() []any          { l, _ := r.Body.([]any); return l }

type opts struct {
	token   string
	body    any
	headers map[string]string
}

func call(t testing.TB, method, path string, o opts) res {
	t.Helper()
	var rd io.Reader
	if o.body != nil {
		b, _ := json.Marshal(o.body)
		rd = bytes.NewReader(b)
	}
	req, _ := http.NewRequest(method, env.url+path, rd)
	req.Header.Set("Content-Type", "application/json")
	if o.token != "" {
		req.Header.Set("Authorization", "Bearer "+o.token)
	}
	for k, v := range o.headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	var body any
	_ = json.Unmarshal(b, &body)
	return res{Status: resp.StatusCode, Body: body, Header: resp.Header}
}

func expect(t testing.TB, r res, status int) res {
	t.Helper()
	if r.Status != status {
		b, _ := json.Marshal(r.Body)
		t.Fatalf("status %d, want %d: %s", r.Status, status, b)
	}
	return r
}

func get(m any, path ...string) any {
	cur := m
	for _, p := range path {
		mm, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		cur = mm[p]
	}
	return cur
}

func str(m any, path ...string) string { s, _ := get(m, path...).(string); return s }
func num(m any, path ...string) float64 {
	f, _ := get(m, path...).(float64)
	return f
}

var seq atomic.Int64

func uniq() string { return fmt.Sprintf("%d%d", time.Now().UnixNano()%1_000_000, seq.Add(1)) }

// testIP is a different client address for each call.
func testIP() string {
	n := seq.Add(1)
	return fmt.Sprintf("10.%d.%d.%d", (n>>16)&255, (n>>8)&255, n&255)
}

type workspace struct {
	token, id, userID, email string
}

func signup(t testing.TB, name string) workspace {
	t.Helper()
	email := strings.ToLower(name) + "-" + uniq() + "@example.com"
	r := expect(t, call(t, "POST", "/v1/auth/signup", opts{body: map[string]any{
		"email": email, "name": name + " Owner", "password": "correct horse battery", "workspaceName": name}}), 201)
	return workspace{token: str(r.Body, "token"), id: str(r.Body, "workspaceId"), userID: str(r.Body, "user", "id"), email: email}
}

type webApp struct {
	id, widgetKey, kid, secret string
}

func createWebApp(t testing.TB, token string, domains ...string) webApp {
	t.Helper()
	if len(domains) == 0 {
		domains = []string{"host.test"}
	}
	r := expect(t, call(t, "POST", "/v1/apps", opts{token: token, body: map[string]any{"name": "Web app", "platform": "web", "allowedDomains": domains}}), 201)
	return webApp{id: str(r.Body, "app", "id"), widgetKey: str(r.Body, "app", "widgetKey"), kid: str(r.Body, "signingKey", "kid"), secret: str(r.Body, "signingKey", "secret")}
}

func identityToken(app webApp, claims map[string]any) string {
	c := jwt.MapClaims{"jti": uniq() + "-jti", "aud": app.widgetKey, "exp": time.Now().Add(5 * time.Minute).Unix(), "iat": time.Now().Unix()}
	for k, v := range claims {
		if v == nil {
			delete(c, k)
		} else {
			c[k] = v
		}
	}
	tok := jwt.NewWithClaims(jwt.SigningMethodHS256, c)
	tok.Header["kid"] = app.kid
	s, _ := tok.SignedString([]byte(app.secret))
	return s
}

var origin = map[string]string{"Origin": "https://host.test"}

// session opens a widget session; each call uses its own client IP so the
// per-IP guest limit does not leak between tests.
func session(t testing.TB, app webApp, body map[string]any) res {
	t.Helper()
	return sessionFrom(t, app, body, map[string]string{"Origin": "https://host.test", "X-Forwarded-For": testIP()})
}

func sessionFrom(t testing.TB, app webApp, body map[string]any, headers map[string]string) res {
	t.Helper()
	b := map[string]any{"widgetKey": app.widgetKey}
	for k, v := range body {
		b[k] = v
	}
	return call(t, "POST", "/v1/widget/session", opts{body: b, headers: headers})
}

func driverSession(t testing.TB, app webApp, sub string) string {
	t.Helper()
	r := expect(t, session(t, app, map[string]any{"identityToken": identityToken(app, map[string]any{"sub": sub, "name": "Driver " + sub})}), 200)
	return str(r.Body, "sessionToken")
}

func sysExec(t testing.TB, sql string, args ...any) {
	t.Helper()
	if _, err := env.sys.Exec(context.Background(), sql, args...); err != nil {
		t.Fatal(err)
	}
}

func sysInt(t testing.TB, sql string, args ...any) int64 {
	t.Helper()
	var n int64
	if err := env.sys.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}
