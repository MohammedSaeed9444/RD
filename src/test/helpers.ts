// Test environment: a throwaway PostgreSQL cluster, migrations, and the API
// listening on a random port. API modules are loaded only after the
// environment variables are set, because config is read at import time.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { Client } from 'pg';

export interface TestEnv {
  url: string;
  app: any;
  system: Client;
  appDbUrl: string;
  close(): Promise<void>;
}

export async function startTestEnv(): Promise<TestEnv> {
  const port = 55000 + Math.floor(Math.random() * 5000);
  const dir = mkdtempSync(join(tmpdir(), 'sp-test-'));
  const { default: EmbeddedPostgres } = await import('embedded-postgres' as string);
  const pg = new EmbeddedPostgres({ databaseDir: dir, user: 'postgres', password: 'postgres', port, persistent: false, initdbFlags: ['--encoding=UTF8', '--locale=C'], onLog: () => {} });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('support');

  const systemUrl = `postgres://postgres:postgres@localhost:${port}/support`;
  const appDbUrl = `postgres://app_user:test_pw@localhost:${port}/support`;
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: appDbUrl,
    DATABASE_URL_SYSTEM: systemUrl,
    APP_DB_PASSWORD: 'test_pw',
    SWEEP_INTERVAL_MS: '0',
  });

  const { runMigrations } = await import('../api/db/migrate');
  const log = console.log;
  console.log = () => {};
  await runMigrations(systemUrl, 'test_pw');
  console.log = log;

  const { createApp } = await import('../api/main');
  // TEST_LOG=1 shows server errors while debugging a test.
  const app = await createApp({ logger: process.env.TEST_LOG ? undefined : false });
  await app.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${app.getHttpServer().address().port}`;

  const system = new Client({ connectionString: systemUrl });
  await system.connect();

  return {
    url, app, system, appDbUrl,
    async close() {
      await system.end();
      await app.close();
      await pg.stop();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface Res { status: number; body: any }

export function api(base: string) {
  return async (method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Res> => {
    const res = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...opts.headers,
      },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}

export type Api = ReturnType<typeof api>;

export async function signupWorkspace(req: Api, name: string) {
  const res = await req('POST', '/v1/auth/signup', {
    body: { email: `${name.toLowerCase()}-${randomUUID().slice(0, 8)}@example.com`, name: `${name} Owner`, password: 'correct horse battery', workspaceName: name },
  });
  if (res.status !== 201) throw new Error(`signup failed: ${JSON.stringify(res.body)}`);
  return res.body as { token: string; workspaceId: string; user: { id: string } };
}

export async function createWebApp(req: Api, token: string, domains = ['host.test']) {
  const res = await req('POST', '/v1/apps', { token, body: { name: 'Web app', platform: 'web', allowedDomains: domains } });
  if (res.status !== 201) throw new Error(`app create failed: ${JSON.stringify(res.body)}`);
  return res.body as { app: { id: string; widgetKey: string }; signingKey: { kid: string; secret: string } };
}

/** What the host app's backend does: sign a short-lived identity token. */
export function identityToken(key: { kid: string; secret: string }, widgetKey: string, claims: Record<string, unknown> = {}, opts: jwt.SignOptions = {}) {
  const options: jwt.SignOptions = { algorithm: 'HS256', keyid: key.kid, audience: widgetKey, expiresIn: '5m', ...opts };
  if ('exp' in claims) delete options.expiresIn;
  for (const k of Object.keys(options) as (keyof jwt.SignOptions)[]) if (options[k] === undefined) delete options[k];
  const payload = { jti: randomUUID(), ...claims };
  for (const k of Object.keys(payload)) if ((payload as any)[k] === undefined) delete (payload as any)[k];
  return jwt.sign(payload, key.secret, options);
}

export const ORIGIN = { origin: 'https://host.test' };

export async function widgetSession(req: Api, widgetKey: string, body: Record<string, unknown> = {}, headers = ORIGIN) {
  return req('POST', '/v1/widget/session', { body: { widgetKey, ...body }, headers });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
