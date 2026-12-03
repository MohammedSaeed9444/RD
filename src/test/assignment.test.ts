// Automatic distribution of conversations, and who may move a conversation.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Api, TestEnv, api, createWebApp, identityToken, signupWorkspace, startTestEnv, widgetSession } from './helpers';

let env: TestEnv;
let req: Api;
let n = 0;

before(async () => {
  env = await startTestEnv();
  req = api(env.url);
});
after(async () => env?.close());

type Member = { token: string; id: string };

/** A workspace with a team leader (admin) and the given number of agents. */
async function team(agents: number) {
  const owner = await signupWorkspace(req, `Team${++n}`);
  const app = await createWebApp(req, owner.token);
  const join = async (role: 'admin' | 'agent', i: number): Promise<Member> => {
    const email = `${role}${i}-${n}-${Date.now()}@example.com`;
    const inv = await req('POST', '/v1/invitations', { token: owner.token, body: { email, role } });
    const res = await req('POST', '/v1/auth/accept-invite', { body: { token: inv.body.devToken, name: `${role} ${i}`, password: 'a long enough password' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return { token: res.body.token, id: res.body.user.id };
  };
  const leader = await join('admin', 0);
  const staff: Member[] = [];
  for (let i = 1; i <= agents; i++) staff.push(await join('agent', i));
  let c = 0;
  const chat = async () => {
    const sub = `cust-${n}-${++c}`;
    const s = await widgetSession(req, app.app.widgetKey, { identityToken: identityToken(app.signingKey, app.app.widgetKey, { sub }) });
    const r = await req('POST', '/v1/widget/conversations', { token: s.body.sessionToken, body: { body: 'hello', clientMessageId: `msg-${sub}` } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.conversation.id as string;
  };
  const available = (m: Member, on = true) => req('POST', '/v1/me/availability', { token: m.token, body: { available: on } });
  const detail = async (id: string) => (await req('GET', `/v1/conversations/${id}`, { token: leader.token })).body;
  return { owner, leader, staff, chat, available, detail };
}

describe('automatic distribution', () => {
  test('spreads new conversations evenly across available agents', async () => {
    const t = await team(3);
    for (const a of t.staff) await t.available(a);
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await t.chat());
    const owners = await Promise.all(ids.map(async (id) => (await t.detail(id)).assigneeId));
    for (const a of t.staff) assert.equal(owners.filter((o) => o === a.id).length, 2, 'each agent gets two');
    const events = (await t.detail(ids[0])).events.filter((e: any) => e.kind === 'assigned');
    assert.equal(events[0].actorType, 'system');
    assert.equal(events[0].data.reason, 'auto');
  });

  test('agents who are away get nothing; with nobody available chats wait', async () => {
    const t = await team(2);
    await t.available(t.staff[0]);
    const a = await t.chat();
    const b = await t.chat();
    assert.equal((await t.detail(a)).assigneeId, t.staff[0].id);
    assert.equal((await t.detail(b)).assigneeId, t.staff[0].id);

    await t.available(t.staff[0], false);
    const waiting = await t.chat();
    assert.equal((await t.detail(waiting)).assigneeId, null);
    // Coming back picks up what waited.
    await t.available(t.staff[1]);
    assert.equal((await t.detail(waiting)).assigneeId, t.staff[1].id);
  });

  test('respects the per-agent limit, and resolving frees a slot', async () => {
    const t = await team(1);
    const set = await req('PATCH', '/v1/workspace', { token: t.leader.token, body: { maxOpenPerAgent: 1 } });
    assert.equal(set.body.maxOpenPerAgent, 1);
    await t.available(t.staff[0]);
    const first = await t.chat();
    const second = await t.chat();
    assert.equal((await t.detail(first)).assigneeId, t.staff[0].id);
    assert.equal((await t.detail(second)).assigneeId, null, 'over the limit: waits');
    const reasonId = (await req('GET', '/v1/contact-reasons', { token: t.staff[0].token })).body[0].id;
    const done = await req('POST', `/v1/conversations/${first}/status`, { token: t.staff[0].token, body: { to: 'resolved', reasonId } });
    assert.equal(done.status, 200, JSON.stringify(done.body));
    assert.equal((await t.detail(second)).assigneeId, t.staff[0].id);
  });

  test('can be turned off', async () => {
    const t = await team(1);
    await req('PATCH', '/v1/workspace', { token: t.leader.token, body: { autoAssign: false } });
    await t.available(t.staff[0]);
    assert.equal((await t.detail(await t.chat())).assigneeId, null);
  });
});

describe('moving conversations', () => {
  test('a team leader moves a conversation from one agent to another', async () => {
    const t = await team(2);
    await t.available(t.staff[0]);
    const id = await t.chat();
    assert.equal((await t.detail(id)).assigneeId, t.staff[0].id);
    const moved = await req('POST', `/v1/conversations/${id}/assign`, { token: t.leader.token, body: { userId: t.staff[1].id } });
    assert.equal(moved.status, 200);
    assert.equal((await t.detail(id)).assigneeId, t.staff[1].id);
  });

  test("an agent cannot take or give away someone else's conversation", async () => {
    const t = await team(2);
    await t.available(t.staff[0]);
    const id = await t.chat();
    const [a, b] = t.staff;
    const take = await req('POST', `/v1/conversations/${id}/assign`, { token: b.token, body: { userId: b.id } });
    assert.equal(take.status, 403);
    const give = await req('POST', `/v1/conversations/${id}/assign`, { token: a.token, body: { userId: b.id } });
    assert.equal(give.status, 403);
    assert.equal((await t.detail(id)).assigneeId, a.id);
  });

  test('an agent takes an unassigned conversation for themselves', async () => {
    const t = await team(2);
    const id = await t.chat(); // nobody available: waits
    const [a, b] = t.staff;
    const toOther = await req('POST', `/v1/conversations/${id}/assign`, { token: a.token, body: { userId: b.id } });
    assert.equal(toOther.status, 403);
    const take = await req('POST', `/v1/conversations/${id}/assign`, { token: a.token, body: { userId: a.id } });
    assert.equal(take.status, 200);
    assert.equal((await t.detail(id)).assigneeId, a.id);
  });
});

describe('invitation links', () => {
  test('the inviting admin gets a link that lets the teammate join', async () => {
    const t = await team(0);
    const inv = await req('POST', '/v1/invitations', { token: t.leader.token, body: { email: `link-${Date.now()}@example.com`, role: 'agent' } });
    assert.equal(inv.status, 201, JSON.stringify(inv.body));
    assert.match(inv.body.inviteUrl, /\/inbox#invite=inv_/);
    const token = new URL(inv.body.inviteUrl).hash.split('invite=')[1];
    const joined = await req('POST', '/v1/auth/accept-invite', { body: { token, name: 'Linked', password: 'a long enough password' } });
    assert.equal(joined.status, 200);
    assert.equal(joined.body.role, 'agent');
  });

  test('agents cannot create invitations', async () => {
    const t = await team(1);
    const inv = await req('POST', '/v1/invitations', { token: t.staff[0].token, body: { email: 'x@example.com', role: 'agent' } });
    assert.equal(inv.status, 403);
  });
});
