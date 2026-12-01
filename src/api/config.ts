import { readFileSync } from 'node:fs';

// All settings come from environment variables. Development defaults exist so
// the app runs locally with no setup; production refuses to start without them.
const isProd = process.env.NODE_ENV === 'production';

function setting(name: string, devDefault: string): string {
  const value = process.env[name];
  if (value) return value;
  if (isProd) throw new Error(`Missing required environment variable ${name}`);
  return devDefault;
}

export const config = {
  isProd,
  port: Number(process.env.PORT ?? 3000),
  // Render sets RENDER_EXTERNAL_URL to the service's public https address.
  publicUrl: process.env.PUBLIC_URL ?? process.env.RENDER_EXTERNAL_URL ?? `http://localhost:${process.env.PORT ?? 3000}`,

  // The API connects as app_user, which cannot bypass row-level security.
  dbApp: setting('DATABASE_URL', 'postgres://app_user:app_dev_password@localhost:54329/support'),
  // Background sweeps: a role that bypasses row-level security (on Supabase, app_jobs).
  dbSystem: setting('DATABASE_URL_SYSTEM', 'postgres://postgres:postgres@localhost:54329/support'),
  // Migrations need the owning role. Defaults to DATABASE_URL_SYSTEM, which is the
  // owner in local development; set it only where migrations run.
  dbMigrate: process.env.DATABASE_URL_MIGRATE ?? process.env.DATABASE_URL_SYSTEM ?? 'postgres://postgres:postgres@localhost:54329/support',
  appUserPassword: setting('APP_DB_PASSWORD', 'app_dev_password'),
  // Hosted databases (Supabase) sign their certificates with their own CA.
  // Point this at the downloaded CA file to encrypt and verify the server.
  dbCaFile: process.env.DATABASE_CA_FILE,

  agentJwtSecret: setting('AGENT_JWT_SECRET', 'dev-only-agent-jwt-secret-change-me'),
  // 32 bytes, base64. Stands in for a KMS data key: encrypts signing secrets at rest.
  secretEncryptionKey: setting('SECRET_ENCRYPTION_KEY', Buffer.alloc(32, 7).toString('base64')),

  redisUrl: process.env.REDIS_URL, // optional: enables multi-instance WebSockets and shared replay store

  widgetSessionHours: Number(process.env.WIDGET_SESSION_HOURS ?? 24),
  sweepIntervalMs: Number(process.env.SWEEP_INTERVAL_MS ?? 60_000),
};

// A wrong-length key would only fail later, when a signing secret is first encrypted.
if (Buffer.from(config.secretEncryptionKey, 'base64').length !== 32) {
  throw new Error('SECRET_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
}

/**
 * Connection settings for node-postgres. With DATABASE_CA_FILE set, TLS is
 * required and the server certificate is checked against that CA; any sslmode
 * in the URL is dropped so it cannot weaken the check.
 */
export function pgConnection(url: string): { connectionString: string; ssl?: { ca: string; rejectUnauthorized: true } } {
  if (!config.dbCaFile) return { connectionString: url };
  const parsed = new URL(url);
  parsed.searchParams.delete('sslmode');
  return { connectionString: parsed.toString(), ssl: { ca: readFileSync(config.dbCaFile, 'utf8'), rejectUnauthorized: true } };
}
