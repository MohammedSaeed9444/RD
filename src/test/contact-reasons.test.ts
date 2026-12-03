// Contact reasons: chosen by the agent when resolving a conversation.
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

async function setup() {
  const owner = await signupWorkspace(req, `Reasons${++n}`);
  await req('PATCH', '/v1/workspace', { token: owner.token, body: { autoAssign: false } });
  const app = await createWebApp(req, owner.token);
  const email = `agent-${n}-${Date.now()}@example.com`;
  const inv = await req('POST', '/v1/invitations', { token: owner.token, body: { email, role: 'agent' } });
  const agent = (await req('POST', '/v1/auth/accept-invite', { body: { token: inv.body.devToken, name: 'Agent', password: 'a long enough password' } })).body;
  let c = 0;
  const chat = async () => {
    const sub = `cust-r${n}-${++c}`;
    const s = await widgetSession(req, app.app.widgetKey, { identityToken: identityToken(app.signingKey, app.app.widgetKey, { sub }) });
    const r = await req('POST', '/v1/widget/conversations', { token: s.body.sessionToken, body: { body: 'hello', clientMessageId: `msg-${sub}` } });
    return r.body.conversation.id as string;
  };
  return { owner, agent, chat };
}

describe('contact reasons', () => {
  test('a new workspace starts with three reasons, so resolving asks for one', async () => {
    const t = await setup();
    const list = (await req('GET', '/v1/contact-reasons', { token: t.agent.token })).body;
    assert.deepEqual(list.map((r: any) => r.name).sort(), ['Account or sign-in issue', 'General question', 'Technical problem']);
    const id = await t.chat();
    const r = await req('POST', `/v1/conversations/${id}/status`, { token: t.agent.token, body: { to: 'resolved' } });
    assert.equal(r.status, 400);
  });

  test('with every reason deleted, resolving works without one', async () => {
    const t = await setup();
    for (const r of (await req('GET', '/v1/contact-reasons', { token: t.owner.token })).body) {
      assert.equal((await req('DELETE', `/v1/contact-reasons/${r.id}`, { token: t.owner.token })).status, 200);
    }
    const id = await t.chat();
    const r = await req('POST', `/v1/conversations/${id}/status`, { token: t.agent.token, body: { to: 'resolved' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.conversation.contactReasonId, null);
  });

  test('only admins manage the list; everyone can read it', async () => {
    const t = await setup();
    const denied = await req('POST', '/v1/contact-reasons', { token: t.agent.token, body: { name: 'Billing' } });
    assert.equal(denied.status, 403);
    const made = await req('POST', '/v1/contact-reasons', { token: t.owner.token, body: { name: 'Billing' } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const dup = await req('POST', '/v1/contact-reasons', { token: t.owner.token, body: { name: 'billing' } });
    assert.equal(dup.status, 409);
    const list = await req('GET', '/v1/contact-reasons', { token: t.agent.token });
    assert.ok(list.body.some((r: any) => r.name === 'Billing'));
    const edit = await req('PATCH', `/v1/contact-reasons/${made.body.id}`, { token: t.agent.token, body: { name: 'X' } });
    assert.equal(edit.status, 403);
    assert.equal((await req('DELETE', `/v1/contact-reasons/${made.body.id}`, { token: t.agent.token })).status, 403);
  });

  test('once reasons exist, resolving needs one, and it is recorded', async () => {
    const t = await setup();
    const billing = (await req('POST', '/v1/contact-reasons', { token: t.owner.token, body: { name: 'Billing' } })).body;
    const id = await t.chat();
    const missing = await req('POST', `/v1/conversations/${id}/status`, { token: t.agent.token, body: { to: 'resolved' } });
    assert.equal(missing.status, 400);
    assert.match(JSON.stringify(missing.body), /reason_required/);
    const wrong = await req('POST', `/v1/conversations/${id}/status`, { token: t.agent.token, body: { to: 'resolved', reasonId: '01900000-0000-7000-8000-000000000000' } });
    assert.equal(wrong.status, 400);
    const ok = await req('POST', `/v1/conversations/${id}/status`, { token: t.agent.token, body: { to: 'resolved', reasonId: billing.id } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.conversation.contactReasonId, billing.id);

    const detail = (await req('GET', `/v1/conversations/${id}`, { token: t.owner.token })).body;
    assert.equal(detail.contactReason.name, 'Billing');
    const ev = detail.events.find((e: any) => e.toStatus === 'resolved');
    assert.equal(ev.data.reason, 'Billing');
    const list = (await req('GET', '/v1/contact-reasons', { token: t.owner.token })).body;
    assert.equal(list.find((r: any) => r.id === billing.id).usedLast30Days, 1);

    // Other moves do not take a reason.
    const reopen = await req('POST', `/v1/conversations/${id}/status`, { token: t.agent.token, body: { to: 'open', reasonId: billing.id } });
    assert.equal(reopen.status, 400);
  });

  test('a removed reason can no longer be chosen, but old conversations keep it', async () => {
    const t = await setup();
    const billing = (await req('POST', '/v1/contact-reasons', { token: t.owner.token, body: { name: 'Billing' } })).body;
    const other = (await req('POST', '/v1/contact-reasons', { token: t.owner.token, body: { name: 'Other' } })).body;
    const id = await t.chat();
    await req('POST', `/v1/conversations/${id}/status`, { token: t.agent.token, body: { to: 'resolved', reasonId: billing.id } });
    assert.equal((await req('DELETE', `/v1/contact-reasons/${billing.id}`, { token: t.owner.token })).status, 200);
    const renamed = await req('PATCH', `/v1/contact-reasons/${other.id}`, { token: t.owner.token, body: { name: 'Something else' } });
    assert.equal(renamed.body.name, 'Something else');

    const id2 = await t.chat();
    const r = await req('POST', `/v1/conversations/${id2}/status`, { token: t.agent.token, body: { to: 'resolved', reasonId: billing.id } });
    assert.equal(r.status, 400);
    assert.equal((await req('GET', `/v1/conversations/${id}`, { token: t.owner.token })).body.contactReason.name, 'Billing');
    // The same name can be added again after removal.
    assert.equal((await req('POST', '/v1/contact-reasons', { token: t.owner.token, body: { name: 'Billing' } })).status, 201);
  });
});
