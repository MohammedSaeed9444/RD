// Gives (or takes away) access to the RD platform dashboard at /admin.
//   npm run platform:admin -- grant person@example.com
//   npm run platform:admin -- revoke person@example.com
//   npm run platform:admin -- list
// Add :env (npm run platform:admin:env -- ...) to use the live database from .env;
// that needs DATABASE_URL_MIGRATE (the database owner) set there.
// The account must already exist (sign up at /inbox, or accept an invitation).
// Connects with the migration login (DATABASE_URL_MIGRATE, else DATABASE_URL_SYSTEM).
import { Client } from 'pg';
import { config, pgConnection } from '../config';

async function main() {
  const [action, email] = process.argv.slice(2);
  if (!['grant', 'revoke', 'list'].includes(action ?? '') || (action !== 'list' && !email)) {
    console.error('Usage: npm run platform:admin -- grant|revoke <email>   or   npm run platform:admin -- list');
    process.exit(2);
  }
  const client = new Client(pgConnection(config.dbMigrate));
  await client.connect();
  try {
    if (action === 'list') {
      const { rows } = await client.query('select email, name from users where is_super_admin order by email');
      console.log(rows.length ? rows.map((r) => `${r.email}  (${r.name})`).join('\n') : 'No platform admins.');
      return;
    }
    const { rowCount } = await client.query('update users set is_super_admin = $2, updated_at = now() where lower(email) = lower($1)', [email, action === 'grant']);
    if (!rowCount) {
      console.error(`No account with the email ${email}. Sign up first at /inbox.`);
      process.exitCode = 1;
      return;
    }
    console.log(action === 'grant' ? `${email} can now sign in at /admin.` : `${email} can no longer use /admin.`);
  } finally {
    await client.end();
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });
