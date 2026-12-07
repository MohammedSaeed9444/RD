// Package core holds what every part of the server shares: configuration,
// the database, crypto, HTTP helpers and the short-lived key store.
package core

import (
	"encoding/base64"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config comes from environment variables, with the same names as the Node
// server. Development defaults let it run locally; production (NODE_ENV or
// APP_ENV = production) refuses to start without the secrets.
//
// Never point it at a .env file: that one holds the live database.
type Config struct {
	IsProd    bool
	Port      int
	PublicURL string

	DBApp        string // app_user: row-level security applies
	DBSystem     string // app_jobs: background jobs across workspaces
	DBMigrate    string // owner: migrations only
	AppUserPass  string
	DBCAFile     string
	DBPoolMax    int32
	DBSystemPool int32

	AgentJWTSecret      []byte
	SecretEncryptionKey []byte

	RedisURL string

	WidgetSessionHours int
	SweepInterval      time.Duration
	FoldInterval       time.Duration
	MaintenanceEvery   time.Duration

	// Widget session limits per minute.
	IPSessionsPerMinute  int64
	SubSessionsPerMinute int64
	AppSessionsPerMinute int64

	WebDir     string // built inbox/admin/widget files (dist/web)
	Migrations string // migrations directory
	Quiet      bool   // no console mail in tests
	TrustProxy bool
}

func env(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func envInt(name string, def int) int {
	if v := os.Getenv(name); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			return n
		}
	}
	return def
}

// LoadConfig reads the environment.
func LoadConfig() (*Config, error) {
	isProd := os.Getenv("NODE_ENV") == "production" || os.Getenv("APP_ENV") == "production"
	var missing []string
	setting := func(name, devDefault string) string {
		if v := os.Getenv(name); v != "" {
			return v
		}
		if isProd {
			missing = append(missing, name)
		}
		return devDefault
	}
	port := envInt("PORT", 3000)
	c := &Config{
		IsProd:       isProd,
		Port:         port,
		PublicURL:    env("PUBLIC_URL", env("RENDER_EXTERNAL_URL", fmt.Sprintf("http://localhost:%d", port))),
		DBApp:        setting("DATABASE_URL", "postgres://app_user:app_dev_password@localhost:54329/support"),
		DBSystem:     setting("DATABASE_URL_SYSTEM", "postgres://postgres:postgres@localhost:54329/support"),
		AppUserPass:  setting("APP_DB_PASSWORD", "app_dev_password"),
		DBCAFile:     os.Getenv("DATABASE_CA_FILE"),
		RedisURL:     os.Getenv("REDIS_URL"),
		DBPoolMax:    int32(envInt("DB_POOL_MAX", 40)),
		DBSystemPool: int32(envInt("DB_SYSTEM_POOL_MAX", 4)),

		WidgetSessionHours: envInt("WIDGET_SESSION_HOURS", 24),
		SweepInterval:      time.Duration(envInt("SWEEP_INTERVAL_MS", 60_000)) * time.Millisecond,
		FoldInterval:       time.Duration(envInt("ANALYTICS_FOLD_INTERVAL_MS", 10_000)) * time.Millisecond,
		MaintenanceEvery:   time.Duration(envInt("MAINTENANCE_INTERVAL_MS", 3_600_000)) * time.Millisecond,

		IPSessionsPerMinute:  int64(envInt("WIDGET_IP_SESSIONS_PER_MINUTE", 1000)),
		SubSessionsPerMinute: int64(envInt("WIDGET_SUB_SESSIONS_PER_MINUTE", 30)),
		AppSessionsPerMinute: int64(envInt("WIDGET_APP_SESSIONS_PER_MINUTE", 100_000)),

		WebDir:     env("WEB_DIR", "../dist/web"),
		Migrations: env("MIGRATIONS_DIR", "../migrations"),
		TrustProxy: env("TRUST_PROXY", "1") != "0",
	}
	c.DBMigrate = env("DATABASE_URL_MIGRATE", env("DATABASE_URL_SYSTEM", "postgres://postgres:postgres@localhost:54329/support"))
	c.AgentJWTSecret = []byte(setting("AGENT_JWT_SECRET", "dev-only-agent-jwt-secret-change-me"))
	keyB64 := setting("SECRET_ENCRYPTION_KEY", base64.StdEncoding.EncodeToString([]byte(strings.Repeat("\x07", 32))))
	if len(missing) > 0 {
		return nil, fmt.Errorf("missing required environment variables: %s", strings.Join(missing, ", "))
	}
	key, err := base64.StdEncoding.DecodeString(keyB64)
	if err != nil || len(key) != 32 {
		return nil, fmt.Errorf("SECRET_ENCRYPTION_KEY must be 32 bytes, base64-encoded")
	}
	c.SecretEncryptionKey = key
	return c, nil
}
