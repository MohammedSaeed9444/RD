package core

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/jackc/pgx/v5"
)

// Migrate applies pending SQL migrations in file-name order, each in its own
// transaction, recording them in schema_migrations (same table as the Node
// migrator). It then sets app_user's password from configuration.
func Migrate(ctx context.Context, url, caFile, dir, appUserPassword string, logf func(string, ...any)) error {
	pc, err := PoolConfig(url, caFile, 1)
	if err != nil {
		return err
	}
	conn, err := pgx.ConnectConfig(ctx, pc.ConnConfig)
	if err != nil {
		return err
	}
	defer conn.Close(ctx)

	var enc string
	if err := conn.QueryRow(ctx, "show server_encoding").Scan(&enc); err != nil {
		return err
	}
	if enc != "UTF8" {
		return fmt.Errorf("the database uses %s, which cannot store every language; create it with ENCODING 'UTF8'", enc)
	}
	if _, err := conn.Exec(ctx, `create table if not exists schema_migrations (
      name text primary key, applied_at timestamptz not null default now())`); err != nil {
		return err
	}
	done := map[string]bool{}
	rows, err := conn.Query(ctx, "select name from schema_migrations")
	if err != nil {
		return err
	}
	for rows.Next() {
		var n string
		_ = rows.Scan(&n)
		done[n] = true
	}
	rows.Close()

	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var files []string
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".sql") {
			files = append(files, e.Name())
		}
	}
	sort.Strings(files)
	for _, f := range files {
		if done[f] {
			continue
		}
		sql, err := os.ReadFile(filepath.Join(dir, f))
		if err != nil {
			return err
		}
		tx, err := conn.Begin(ctx)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, string(sql)); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("migration %s failed: %w", f, err)
		}
		if _, err := tx.Exec(ctx, "insert into schema_migrations (name) values ($1)", f); err != nil {
			_ = tx.Rollback(ctx)
			return err
		}
		if err := tx.Commit(ctx); err != nil {
			return err
		}
		if logf != nil {
			logf("applied %s", f)
		}
	}
	// The password comes from configuration, never from a migration file.
	// Roles are cluster-wide: an empty password leaves app_user's as it is.
	if appUserPassword == "" {
		return nil
	}
	if _, err := conn.Exec(ctx, "alter role app_user with password "+quoteLiteral(appUserPassword)); err != nil {
		return err
	}
	return nil
}

func quoteLiteral(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}
