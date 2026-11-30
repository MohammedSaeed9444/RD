import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Client } from 'pg';
import { Api, ORIGIN, TestEnv, api, createWebApp, identityToken, signupWorkspace, startTestEnv, widgetSession } from './helpers';

let env: TestEnv;
let req: Api;

before(async () => {
  env = await startTestEnv();
  req = api(env.url);
});
after(async () => env?.close());

describe('tenant isolation', () => {
  test('every table with a workspace_id has row-level security enabled and forced', async () => {
    const { rows } = await env.system.query(`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind = 'r'
        and (c.relname = 'workspaces' or exists (
          select 1 from pg_attribute a where a.attrelid = c.oid and a.attname = 'workspace_id' and not a.attisdropped))`);
    assert.ok(rows.length >= 15, `expected tenant tables, got ${rows.length}`);
    for (const r of rows) {
      assert.ok(r.relrowsecurity && r.relforcerowsecurity, `${r.relname} is missing row-level security`);
    }
  });

  test('the app role cannot read or write another workspace', async () => {
    const a = await signupWorkspace(req, 'Alpha');
    const b = await signupWorkspace(req, 'Beta');
    await createWebApp(req, a.token);
    const appB = await createWebApp(req, b.token);

    const db = new Client({ connectionString: env.appDbUrl });
    await db.connect();
    try {
      // No workspace set: nothing is visible.
      assert.equal((await db.query('select count(*)::int as n from apps')).rows[0].n, 0);

      await db.query('begin');
      await db.query(`select set_config('app.workspace_id', $1, true)`, [a.workspaceId]);
      const visible = (await db.query('select workspace_id from apps')).rows;
      assert.equal(visible.length, 1);
      assert.equal(visible[0].workspace_id, a.workspaceId);
      assert.equal((await db.query('select count(*)::int as n from apps where id = $1', [appB.app.id])).rows[0].n, 0);
      await assert.rejects(
        db.query(`insert into apps (id, workspace_id, name, platform, widget_key) values (gen_random_uuid(), $1, 'x', 'web', 'wk_x')`, [b.workspaceId]),
        /row-level security/);
      await db.query('rollback');

      // Audit entries cannot be edited by the app.
      await db.query('begin');
      await db.query(`select set_config('app.workspace_id', $1, true)`, [a.workspaceId]);
      await assert.rejects(db.query(`update audit_logs set action = 'x'`), /permission denied/);
      await db.query('rollback');
    } finally {
      await db.end();
    }
  });

  test('an agent cannot open another workspace\'s conversation through the API', async () => {
    const a = await signupWorkspace(req, 'Gamma');
    const b = await signupWorkspace(req, 'Delta');
    const appB = await createWebApp(req, b.token);
    const s = await widgetSession(req, appB.app.widgetKey);
    const conv = await req('POST', '/v1/widget/conversations', { token: s.body.sessionToken, body: { body: 'hello', clientMessageId: 'cross-tenant-1' } });
    assert.equal(conv.status, 201);
    const peek = await req('GET', `/v1/conversations/${conv.body.conversation.id}`, { token: a.token });
    assert.equal(peek.status, 404);
  });
});

describe('identity token checks', () => {
  let owner: { token: string; workspaceId: string };
  let widgetKey: string;
  let appId: string;
  let key: { kid: string; secret: string };

  before(async () => {
    owner = await signupWorkspace(req, 'Acme');
    const created = await createWebApp(req, owner.token);
    widgetKey = created.app.widgetKey;
    appId = created.app.id;
    key = created.signingKey;
  });

  const session = (token?: string, extra: Record<string, unknown> = {}, headers = ORIGIN) =>
    widgetSession(req, widgetKey, { ...(token ? { identityToken: token } : {}), ...extra }, headers);

  test('unknown widget key', async () => {
    const res = await widgetSession(req, 'wk_nope');
    assert.deepEqual([res.status, res.body.error], [404, 'app_not_found']);
  });

  test('origin not on the allowed list, with the detail kept in the audit log', async () => {
    const res = await session(undefined, {}, { origin: 'https://evil.test' });
    assert.deepEqual([res.status, res.body.error], [403, 'origin_not_allowed']);
    assert.equal(Object.keys(res.body).length, 1, 'the widget gets only the code');
    const logged = await env.system.query(`select data from audit_logs where action = 'widget.session_rejected' and data->>'code' = 'origin_not_allowed'`);
    assert.match(logged.rows[0].data.detail, /evil\.test/);
  });

  test('a valid token creates an identified customer, and works only once', async () => {
    const token = identityToken(key, widgetKey, { sub: 'user-1', name: 'Ada', email: 'ada@example.com' });
    const ok = await session(token);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.customer.kind, 'identified');
    assert.equal(ok.body.customer.name, 'Ada');
    assert.match(ok.body.sessionToken, /^ws_/);

    const again = await session(token);
    assert.deepEqual([again.status, again.body.error], [401, 'token_reused']);
  });

  test('rejects alg "none"', async () => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${b64({ alg: 'none', kid: key.kid })}.${b64({ sub: 'x', aud: widgetKey, iat: now, exp: now + 60, jti: 'n1' })}.`;
    const res = await session(unsigned);
    assert.deepEqual([res.status, res.body.error], [401, 'token_invalid']);
  });

  test('rejects a wrong secret, a wrong audience and a missing jti', async () => {
    const wrongSecret = identityToken({ kid: key.kid, secret: 'sk_live_not_the_secret' }, widgetKey, { sub: 'u' });
    assert.equal((await session(wrongSecret)).body.error, 'token_invalid');
    const wrongAud = identityToken(key, 'wk_other_app', { sub: 'u' });
    assert.equal((await session(wrongAud)).body.error, 'token_invalid');
    const noJti = identityToken(key, widgetKey, { sub: 'u', jti: undefined });
    assert.equal((await session(noJti)).body.error, 'token_invalid');
  });

  test('rejects expired tokens and lifetimes over 10 minutes', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = identityToken(key, widgetKey, { sub: 'u', iat: now - 700, exp: now - 100 }, { expiresIn: undefined });
    assert.equal((await session(expired)).body.error, 'token_expired');
    const tooLong = identityToken(key, widgetKey, { sub: 'u' }, { expiresIn: '20m' });
    assert.equal((await session(tooLong)).body.error, 'token_expired');
  });

  test('a guest who signs in keeps their conversation, and the guest session ends', async () => {
    const guest = await session();
    assert.equal(guest.body.customer.kind, 'guest');
    assert.match(guest.body.guestToken, /^gt_/);
    const conv = await req('POST', '/v1/widget/conversations', {
      token: guest.body.sessionToken, body: { body: 'question as guest', clientMessageId: 'guest-msg-1' },
    });
    assert.equal(conv.status, 201);

    const signedIn = await session(identityToken(key, widgetKey, { sub: 'user-merge' }), { guestToken: guest.body.guestToken });
    assert.equal(signedIn.status, 200);
    const list = await req('GET', '/v1/widget/conversations', { token: signedIn.body.sessionToken });
    assert.deepEqual(list.body.map((c: any) => c.id), [conv.body.conversation.id]);

    const old = await req('GET', '/v1/widget/conversations', { token: guest.body.sessionToken });
    assert.equal(old.status, 401);

    // The same guest token cannot be merged a second time.
    const second = await session(identityToken(key, widgetKey, { sub: 'someone-else' }), { guestToken: guest.body.guestToken });
    const theirs = await req('GET', '/v1/widget/conversations', { token: second.body.sessionToken });
    assert.equal(theirs.body.length, 0);
  });

  test('logout ends the session', async () => {
    const s = await session(identityToken(key, widgetKey, { sub: 'user-logout' }));
    assert.equal((await req('POST', '/v1/widget/logout', { token: s.body.sessionToken })).status, 200);
    assert.equal((await req('GET', '/v1/widget/conversations', { token: s.body.sessionToken })).status, 401);
  });

  test('revoking a key ends its sessions and rejects its tokens', async () => {
    const extra = await req('POST', `/v1/apps/${appId}/keys`, { token: owner.token });
    assert.equal(extra.status, 201);
    const tooMany = await req('POST', `/v1/apps/${appId}/keys`, { token: owner.token });
    assert.deepEqual([tooMany.status, tooMany.body.error], [409, 'too_many_active_keys']);

    const s = await session(identityToken(extra.body, widgetKey, { sub: 'user-rotate' }));
    assert.equal(s.status, 200);
    const revoke = await req('DELETE', `/v1/apps/${appId}/keys/${extra.body.kid}`, { token: owner.token });
    assert.equal(revoke.body.sessionsRevoked, 1);
    assert.equal((await req('GET', '/v1/widget/conversations', { token: s.body.sessionToken })).status, 401);
    assert.equal((await session(identityToken(extra.body, widgetKey, { sub: 'user-rotate' }))).body.error, 'token_invalid');
  });

  test('apps that require identity refuse guests', async () => {
    await req('PATCH', `/v1/apps/${appId}`, { token: owner.token, body: { requireIdentity: true } });
    const res = await session();
    assert.deepEqual([res.status, res.body.error], [401, 'identity_required']);
    await req('PATCH', `/v1/apps/${appId}`, { token: owner.token, body: { requireIdentity: false } });
  });

  test('agents cannot manage apps', async () => {
    const inv = await req('POST', '/v1/invitations', { token: owner.token, body: { email: 'agent@example.com', role: 'agent' } });
    const joined = await req('POST', '/v1/auth/accept-invite', { body: { token: inv.body.devToken, name: 'Agent', password: 'another long password' } });
    assert.equal(joined.status, 200);
    const res = await req('POST', '/v1/apps', { token: joined.body.token, body: { name: 'x', allowedDomains: [] } });
    assert.equal(res.status, 403);
  });

  test('a removed member loses access at once, even with an unexpired token', async () => {
    const inv = await req('POST', '/v1/invitations', { token: owner.token, body: { email: 'leaver@example.com', role: 'agent' } });
    const leaver = (await req('POST', '/v1/auth/accept-invite', { body: { token: inv.body.devToken, name: 'Leaver', password: 'leaver long password' } })).body;
    assert.equal((await req('GET', '/v1/conversations', { token: leaver.token })).status, 200);

    // Give them an open conversation, to check it is released.
    const s = await session(identityToken(key, widgetKey, { sub: 'leaver-customer' }));
    const conv = await req('POST', '/v1/widget/conversations', { token: s.body.sessionToken, body: { body: 'hi', clientMessageId: 'leaver-0001' } });
    await req('POST', `/v1/conversations/${conv.body.conversation.id}/assign`, { token: owner.token, body: { userId: leaver.user.id } });

    const { io } = await import('socket.io-client');
    const sock = io(env.url, { path: '/rt', auth: { agentToken: leaver.token }, transports: ['websocket'], forceNew: true, reconnection: false });
    await new Promise<void>((resolve, reject) => { sock.on('connect', () => resolve()); sock.on('connect_error', reject); });
    const cut = new Promise((resolve) => sock.on('disconnect', resolve));

    const removed = await req('DELETE', `/v1/members/${leaver.user.id}`, { token: owner.token });
    assert.deepEqual(removed.body, { removed: leaver.user.id, conversationsUnassigned: 1 });
    await cut; // their open inbox connection is closed

    assert.equal((await req('GET', '/v1/conversations', { token: leaver.token })).status, 401);
    const relogin = await req('POST', '/v1/auth/login', { body: { email: 'leaver@example.com', password: 'leaver long password' } });
    assert.deepEqual([relogin.status, relogin.body.error], [403, 'no_workspace']);
    const detail = await req('GET', `/v1/conversations/${conv.body.conversation.id}`, { token: owner.token });
    assert.equal(detail.body.assigneeId, null);
    const log = await env.system.query(`select data from audit_logs where action = 'member.removed' and target_id = $1`, [leaver.user.id]);
    assert.equal(log.rows[0].data.conversationsUnassigned, 1);
  });

  test('roles come from the database: a demoted admin loses admin rights at once', async () => {
    const inv = await req('POST', '/v1/invitations', { token: owner.token, body: { email: 'admin2@example.com', role: 'admin' } });
    const admin = (await req('POST', '/v1/auth/accept-invite', { body: { token: inv.body.devToken, name: 'Admin Two', password: 'admin two long password' } })).body;
    assert.equal((await req('GET', '/v1/audit-logs', { token: admin.token })).status, 200);

    // Admins cannot change roles, remove the owner, or remove another admin.
    assert.equal((await req('PATCH', `/v1/members/${admin.user.id}`, { token: admin.token, body: { role: 'admin' } })).status, 403);
    const ownerId = (await req('GET', '/v1/me', { token: owner.token })).body.userId;
    assert.equal((await req('DELETE', `/v1/members/${ownerId}`, { token: admin.token })).status, 403);
    assert.equal((await req('DELETE', `/v1/members/${admin.user.id}`, { token: admin.token })).body.error, 'cannot_remove_self');

    await req('PATCH', `/v1/members/${admin.user.id}`, { token: owner.token, body: { role: 'agent' } });
    assert.equal((await req('GET', '/v1/audit-logs', { token: admin.token })).status, 403, 'the old token still says admin, but the database wins');
    assert.equal((await req('GET', '/v1/me', { token: admin.token })).body.role, 'agent');
  });

  test('rate limit: over 30 session requests a minute from one address', async () => {
    let last = 0;
    for (let i = 0; i < 35; i++) last = (await session()).status;
    assert.equal(last, 429);
  });
});
