// The RD platform dashboard: platform admins manage every client workspace's team.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Api, TestEnv, api, signupWorkspace, startTestEnv } from './helpers';

let env: TestEnv;
let req: Api;
let platformToken: string;
let clientOwner: { token: string; workspaceId: string; user: { id: string } };

before(async () => {
  env = await startTestEnv();
  req = api(env.url);
  // The RD operator: an ordinary account with the platform flag.
  const op = await signupWorkspace(req, 'RD');
  await env.system.query('update users set is_super_admin = true where id = $1', [op.user.id]);
  const email = (await env.system.query('select email from users where id = $1', [op.user.id])).rows[0].email;
  const login = await req('POST', '/v1/platform/login', { body: { email, password: 'correct horse battery' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  platformToken = login.body.token;
  clientOwner = await signupWorkspace(req, 'Client');
});
after(async () => env?.close());

const P = (method: string, path: string, body?: unknown) => req(method, `/v1/platform${path}`, { token: platformToken, body });

async function join(inviteUrl: string, name: string) {
  const token = new URL(inviteUrl).hash.split('invite=')[1];
  const res = await req('POST', '/v1/auth/accept-invite', { body: { token, name, password: 'a long enough password' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body as { token: string; user: { id: string }; role: string };
}

describe('access', () => {
  test('client accounts cannot sign in or use the platform API', async () => {
    const email = (await env.system.query('select email from users where id = $1', [clientOwner.user.id])).rows[0].email;
    const login = await req('POST', '/v1/platform/login', { body: { email, password: 'correct horse battery' } });
    assert.equal(login.status, 401);
    // An inbox token, even a workspace owner's, does not open the dashboard.
    const res = await req('GET', '/v1/platform/workspaces', { token: clientOwner.token });
    assert.equal(res.status, 401);
    assert.equal((await req('GET', '/v1/platform/workspaces')).status, 401);
  });

  test('a platform token does not open the inbox API', async () => {
    assert.equal((await req('GET', '/v1/conversations', { token: platformToken })).status, 401);
  });

  test('taking the flag away works at once', async () => {
    const op = await signupWorkspace(req, 'Temp');
    await env.system.query('update users set is_super_admin = true where id = $1', [op.user.id]);
    const email = (await env.system.query('select email from users where id = $1', [op.user.id])).rows[0].email;
    const token = (await req('POST', '/v1/platform/login', { body: { email, password: 'correct horse battery' } })).body.token;
    assert.equal((await req('GET', '/v1/platform/workspaces', { token })).status, 200);
    await env.system.query('update users set is_super_admin = false where id = $1', [op.user.id]);
    assert.equal((await req('GET', '/v1/platform/workspaces', { token })).status, 401);
  });
});

describe('managing a client team', () => {
  test('create a workspace, invite a team leader and agents, change roles, remove', async () => {
    const created = await P('POST', '/workspaces', { name: 'Mirsal' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const ws = created.body.id as string;
    const list = await P('GET', '/workspaces');
    assert.ok(list.body.some((w: any) => w.id === ws && w.name === 'Mirsal' && w.members === 0));

    const leaderInv = await P('POST', `/workspaces/${ws}/invitations`, { email: 'leader@mirsal.test', role: 'admin' });
    assert.equal(leaderInv.status, 201, JSON.stringify(leaderInv.body));
    const agentInv = await P('POST', `/workspaces/${ws}/invitations`, { email: 'agent@mirsal.test', role: 'agent' });
    let team = (await P('GET', `/workspaces/${ws}/team`)).body;
    assert.equal(team.invitations.length, 2);

    const leader = await join(leaderInv.body.inviteUrl, 'Leader');
    assert.equal(leader.role, 'admin');
    const agent = await join(agentInv.body.inviteUrl, 'Agent');
    team = (await P('GET', `/workspaces/${ws}/team`)).body;
    assert.deepEqual(team.members.map((m: any) => [m.name, m.role]), [['Leader', 'admin'], ['Agent', 'agent']]);
    assert.equal(team.invitations.length, 0);

    // Promote the agent, then demote again.
    assert.equal((await P('PATCH', `/workspaces/${ws}/members/${agent.user.id}`, { role: 'admin' })).status, 200);
    assert.equal((await req('GET', '/v1/me', { token: agent.token })).body.role, 'admin');
    assert.equal((await P('PATCH', `/workspaces/${ws}/members/${agent.user.id}`, { role: 'agent' })).status, 200);

    // Inviting someone already on the team is refused.
    assert.equal((await P('POST', `/workspaces/${ws}/invitations`, { email: 'agent@mirsal.test', role: 'agent' })).status, 409);

    // Remove: their token stops working at once.
    assert.equal((await P('DELETE', `/workspaces/${ws}/members/${agent.user.id}`)).status, 200);
    assert.equal((await req('GET', '/v1/conversations', { token: agent.token })).status, 401);

    // Changes show in the workspace's own activity log.
    const log = await env.system.query(
      `select action from audit_logs where workspace_id = $1 and data->>'by' = 'platform' order by created_at`, [ws]);
    assert.deepEqual(log.rows.map((r) => r.action),
      ['workspace.created', 'member.invited', 'member.invited', 'member.role_changed', 'member.role_changed']);
  });

  test('a cancelled invitation link no longer works; a new one replaces the old', async () => {
    const ws = (await P('POST', '/workspaces', { name: 'Cancel test' })).body.id;
    const first = await P('POST', `/workspaces/${ws}/invitations`, { email: 'x@client.test', role: 'agent' });
    const second = await P('POST', `/workspaces/${ws}/invitations`, { email: 'x@client.test', role: 'agent' });
    const oldToken = new URL(first.body.inviteUrl).hash.split('invite=')[1];
    const old = await req('POST', '/v1/auth/accept-invite', { body: { token: oldToken, name: 'X', password: 'a long enough password' } });
    assert.equal(old.status, 400, 'the earlier link was replaced');
    assert.equal((await P('DELETE', `/workspaces/${ws}/invitations/${second.body.invitationId}`)).status, 200);
    const token = new URL(second.body.inviteUrl).hash.split('invite=')[1];
    const res = await req('POST', '/v1/auth/accept-invite', { body: { token, name: 'X', password: 'a long enough password' } });
    assert.equal(res.status, 400);
  });

  test("a workspace owner is never changed or removed from the dashboard", async () => {
    const ws = clientOwner.workspaceId;
    assert.equal((await P('PATCH', `/workspaces/${ws}/members/${clientOwner.user.id}`, { role: 'agent' })).status, 403);
    assert.equal((await P('DELETE', `/workspaces/${ws}/members/${clientOwner.user.id}`)).status, 403);
  });

  test('the overview has counts but no conversation content', async () => {
    const list = (await P('GET', '/workspaces')).body;
    const keys = Object.keys(list[0]).sort();
    assert.deepEqual(keys, ['admins', 'agents', 'apps', 'available', 'createdAt', 'id', 'lastMessageAt', 'members', 'name',
      'openConversations', 'pendingInvites', 'unassigned']);
  });
});

describe('activity', () => {
  test('shows team changes with names, and nothing from conversations', async () => {
    const ws = (await P('POST', '/workspaces', { name: 'Activity test' })).body.id;
    await P('POST', `/workspaces/${ws}/invitations`, { email: 'a@act.test', role: 'agent' });
    const res = await P('GET', `/workspaces/${ws}/activity`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.map((e: any) => e.action), ['member.invited', 'workspace.created']);
    assert.equal(res.body[0].data.email, 'a@act.test');
    assert.equal(res.body[0].actor.platform, true);
  });
});

describe('accounts', () => {
  test('each account lists the companies it belongs to, with its role', async () => {
    const ws = (await P('POST', '/workspaces', { name: 'Acme Support' })).body.id;
    const inv = await P('POST', `/workspaces/${ws}/invitations`, { email: 'lina@acme.test', role: 'agent' });
    const lina = await join(inv.body.inviteUrl, 'Lina');
    const list = (await P('GET', '/accounts')).body;
    const row = list.find((a: any) => a.id === lina.user.id);
    assert.deepEqual(row.memberships.map((m: any) => [m.workspaceName, m.role]), [['Acme Support', 'agent']]);
    assert.ok(!('password_hash' in row) && !('passwordHash' in row));
  });

  test('deleting an account removes it everywhere and erases its details', async () => {
    const a = (await P('POST', '/workspaces', { name: 'Del A' })).body.id;
    const b = (await P('POST', '/workspaces', { name: 'Del B' })).body.id;
    const invA = await P('POST', `/workspaces/${a}/invitations`, { email: 'gone@del.test', role: 'admin' });
    const gone = await join(invA.body.inviteUrl, 'Gone');
    // The same person in a second company.
    const invB = await P('POST', `/workspaces/${b}/invitations`, { email: 'gone@del.test', role: 'agent' });
    const tokenB = new URL(invB.body.inviteUrl).hash.split('invite=')[1];
    assert.equal((await req('POST', '/v1/auth/accept-invite', { body: { token: tokenB, name: 'Gone', password: 'a long enough password' } })).status, 200);

    const del = await P('DELETE', `/accounts/${gone.user.id}`);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(del.body.workspacesLeft, 2);

    // Signed out, cannot sign in, gone from both teams and from the list.
    assert.equal((await req('GET', '/v1/conversations', { token: gone.token })).status, 401);
    const login = await req('POST', '/v1/auth/login', { body: { email: 'gone@del.test', password: 'a long enough password' } });
    assert.equal(login.status, 401);
    for (const ws of [a, b]) assert.equal((await P('GET', `/workspaces/${ws}/team`)).body.members.length, 0);
    assert.ok(!(await P('GET', '/accounts')).body.some((x: any) => x.id === gone.user.id));
    const row = (await env.system.query('select name, email, password_hash from users where id = $1', [gone.user.id])).rows[0];
    assert.equal(row.name, 'Deleted user');
    assert.equal(row.password_hash, null);
    assert.ok(!row.email.includes('gone@'));

    // The email can be invited again as a new account.
    const again = await P('POST', `/workspaces/${a}/invitations`, { email: 'gone@del.test', role: 'agent' });
    const back = await join(again.body.inviteUrl, 'Back');
    assert.notEqual(back.user.id, gone.user.id);

    // The workspace activity says who was deleted.
    const act = (await P('GET', `/workspaces/${a}/activity`)).body;
    assert.ok(act.some((e: any) => e.action === 'account.deleted' && e.data.email === 'gone@del.test'));
  });

  test('you cannot delete your own account', async () => {
    const me = (await P('GET', '/me')).body;
    assert.equal((await P('DELETE', `/accounts/${me.userId}`)).status, 400);
  });
});

describe('naming a workspace', () => {
  test('a platform admin renames a workspace; the team sees the new name; it is logged', async () => {
    const ws = (await P('POST', '/workspaces', { name: 'Old name' })).body.id;
    const inv = await P('POST', `/workspaces/${ws}/invitations`, { email: 'lead@rename.test', role: 'admin' });
    const lead = await join(inv.body.inviteUrl, 'Lead');
    const res = await P('PATCH', `/workspaces/${ws}`, { name: '  Mirsal Support  ' });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.name, 'Mirsal Support');
    assert.equal((await req('GET', '/v1/workspace', { token: lead.token })).body.name, 'Mirsal Support');
    const act = (await P('GET', `/workspaces/${ws}/activity`)).body;
    assert.equal(act[0].action, 'workspace.renamed');
    assert.deepEqual([act[0].data.from, act[0].data.to], ['Old name', 'Mirsal Support']);
    assert.equal((await P('PATCH', `/workspaces/${ws}`, { name: '   ' })).status, 400);
    // Client accounts cannot use it.
    assert.equal((await req('PATCH', `/v1/platform/workspaces/${ws}`, { token: lead.token, body: { name: 'x' } })).status, 401);
  });
});
