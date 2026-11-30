// Starts a real PostgreSQL 17 server for local development, from the
// embedded-postgres npm package (no Docker or system install needed).
// Data lives in ./.pgdata. Stop with Ctrl+C.
import EmbeddedPostgres from 'embedded-postgres';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const dataDir = resolve(process.env.PGDATA_DIR ?? '.pgdata');
const port = Number(process.env.PGPORT ?? 54329);

const pg = new EmbeddedPostgres({
  databaseDir: dataDir,
  user: 'postgres',
  password: process.env.PG_SUPERUSER_PASSWORD ?? 'postgres',
  port,
  persistent: true,
  // UTF-8 regardless of the computer's locale, so Arabic and every other script can be stored.
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  onLog: () => {},
});

const fresh = !existsSync(dataDir);
if (fresh) await pg.initialise();
await pg.start();
if (fresh) await pg.createDatabase('support');

console.log(`Postgres running on port ${port} (database "support"). Ctrl+C to stop.`);

const stop = async () => {
  await pg.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
