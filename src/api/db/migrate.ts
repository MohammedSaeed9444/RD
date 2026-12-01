import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Client } from 'pg';
import { config, pgConnection } from '../config';

const MIGRATIONS_DIR = resolve(__dirname, '../../../migrations');

/** Applies pending SQL migrations in file-name order, each in its own transaction. */
export async function runMigrations(systemUrl = config.dbMigrate, appUserPassword = config.appUserPassword) {
  const client = new Client(pgConnection(systemUrl));
  await client.connect();
  try {
    // Messages can be in any language (Arabic, for example), so the database must be UTF-8.
    const encoding = (await client.query('show server_encoding')).rows[0].server_encoding;
    if (encoding !== 'UTF8') {
      throw new Error(`The database uses ${encoding}, which cannot store every language. Create it with ENCODING 'UTF8' (for example: initdb --encoding=UTF8).`);
    }
    await client.query(`create table if not exists schema_migrations (
      name text primary key, applied_at timestamptz not null default now())`);
    const done = new Set((await client.query('select name from schema_migrations')).rows.map((r) => r.name));
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      if (done.has(file)) continue;
      await client.query('begin');
      try {
        await client.query(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
        await client.query('insert into schema_migrations (name) values ($1)', [file]);
        await client.query('commit');
        console.log(`applied ${file}`);
      } catch (err) {
        await client.query('rollback');
        throw new Error(`Migration ${file} failed: ${(err as Error).message}`);
      }
    }
    // The password comes from configuration, never from a migration file.
    await client.query(`alter role app_user with password ${client.escapeLiteral(appUserPassword)}`);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  runMigrations().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
