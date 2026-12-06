// Agent essentials: business hours and away replies, saved replies, labels,
// satisfaction ratings, read receipts and typing indicators.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Client } from 'pg';
import { io, Socket } from 'socket.io-client';
import { isWithinHours } from '../api/workspace/business-hours';
import { Api, TestEnv, api, createWebApp, identityToken, signupWorkspace, sleep, startTestEnv, widgetSession } from './helpers';

let env: TestEnv;
let req: Api;
let reasonId: string;
let owner: { token: string; workspaceId: string; user: { id: string } };
let agentToken: string;
let widgetKey: string;
let key: { kid: string; secret: string };

before(async () => {
  env = await startTestEnv();
  req = api(env.url);
  owner = await signupWorkspace(req, 'Store');
  const created = await createWebApp(req, owner.token);
  widgetKey = created.app.widgetKey;
  key = created.signingKey;
  // These tests assign conversations by hand; automatic distribution has its own tests.
  await req('PATCH', '/v1/workspace', { token: owner.token, body: { autoAssign: false } });
  // New workspaces start with contact reasons; resolving needs one.
  reasonId = (await req('GET', '/v1/contact-reasons', { token: owner.token })).body[0].id;
  const inv = await req('POST', '/v1/invitations', { token: owner.token, body: { email: 'helper@example.com', role: 'agent' } });
  agentToken = (await req('POST', '/v1/auth/accept-invite', { body: { token: inv.body.devToken, name: 'Helper', password: 'helper long password' } })).body.token;
});
after(async () => env?.close());

const setAvailable = (available: boolean) => req('POST', '/v1/me/availability', { token: owner.token, body: { available } });

async function customer(sub: string) {
  const s = await widgetSession(req, widgetKey, { identityToken: identityToken(key, widgetKey, { sub, name: sub }) });
  return s.body.sessionToken as string;
}
async function startChat(session: string, text: string, id: string) {
  const r = await req('POST', '/v1/widget/conversations', { token: session, body: { body: text, clientMessageId: id } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.conversation.id as string;
}
function listen(auth: Record<string, string>): Promise<{ socket: Socket; events: any[] }> {
  return new Promise((resolve, reject) => {
    const events: any[] = [];
    const socket = io(env.url, { path: '/rt', auth, transports: ['websocket'], forceNew: true });
    socket.onAny((name, payload) => events.push({ name, payload }));
    socket.on('connect', () => setTimeout(() => resolve({ socket, events }), 100));
    socket.on('connect_error', reject);
  });
}
async function waitFor<T>(fn: () => T | undefined, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await sleep(25);
  }
  throw new Error('timed out waiting');
}

describe('business hours', () => {
  const hours = { timezone: 'Asia/Dubai', days: { mon: [{ start: '09:00', end: '17:00' }] } };

  test('reads the time in the workspace time zone', () => {
    // Monday 1 Dec 2025, 06:00 UTC = 10:00 in Dubai (UTC+4)
    assert.equal(isWithinHours(hours, new Date('2025-12-01T06:00:00Z')), true);
    // 04:30 UTC = 08:30 in Dubai: before opening
    assert.equal(isWithinHours(hours, new Date('2025-12-01T04:30:00Z')), false);
    // 13:00 UTC = 17:00 in Dubai: the end time is exclusive
    assert.equal(isWithinHours(hours, new Date('2025-12-01T13:00:00Z')), false);
    // Tuesday has no hours: closed
    assert.equal(isWithinHours(hours, new Date('2025-12-02T06:00:00Z')), false);
    assert.equal(isWithinHours(null), true);
  });

  test('settings are validated', async () => {
    const bad = await req('PATCH', '/v1/workspace', { token: owner.token, body: { businessHours: { timezone: 'Mars/Base', days: {} } } });
    assert.equal(bad.status, 400);
    const backwards = await req('PATCH', '/v1/workspace', { token: owner.token, body: { businessHours: { timezone: 'UTC', days: { mon: [{ start: '17:00', end: '09:00' }] } } } });
    assert.equal(backwards.status, 400);
    const agent = await req('PATCH', '/v1/workspace', { token: agentToken, body: { greeting: 'hi' } });
    assert.equal(agent.status, 403);
  });
});

describe('away replies', () => {
  test('with nobody available, the customer gets the away message once', async () => {
    await setAvailable(false);
    await req('PATCH', '/v1/workspace', { token: owner.token, body: { awayMessage: 'We are away, back at 9.' } });
    const session = await customer('away-1');
    const cfg = await req('GET', '/v1/widget/config', { token: session });
    assert.equal(cfg.body.online, false);

    const conv = await startChat(session, 'Hello?', 'away-msg-0001');
    await req('POST', `/v1/widget/conversations/${conv}/messages`, { token: session, body: { body: 'Anyone?', clientMessageId: 'away-msg-0002' } });
    const msgs = (await req('GET', `/v1/widget/conversations/${conv}/messages`, { token: session })).body;
    assert.deepEqual(msgs.map((m: any) => [m.senderType, m.body]), [
      ['customer', 'Hello?'], ['system', 'We are away, back at 9.'], ['customer', 'Anyone?'],
    ]);
  });

  test('outside business hours, even with an agent available', async () => {
    await setAvailable(true);
    await req('PATCH', '/v1/workspace', { token: owner.token, body: { businessHours: { timezone: 'UTC', days: {} } } });
    const session = await customer('away-2');
    assert.equal((await req('GET', '/v1/widget/config', { token: session })).body.online, false);
    const conv = await startChat(session, 'Hi', 'away-msg-0003');
    const msgs = (await req('GET', `/v1/widget/conversations/${conv}/messages`, { token: session })).body;
    assert.equal(msgs.filter((m: any) => m.senderType === 'system').length, 1);
  });

  test('inside hours with an agent available: no away message', async () => {
    await req('PATCH', '/v1/workspace', { token: owner.token, body: { businessHours: null } });
    const session = await customer('away-3');
    assert.equal((await req('GET', '/v1/widget/config', { token: session })).body.online, true);
    const conv = await startChat(session, 'Hi', 'away-msg-0004');
    const msgs = (await req('GET', `/v1/widget/conversations/${conv}/messages`, { token: session })).body;
    assert.equal(msgs.length, 1);
  });
});

describe('saved replies', () => {
  test('any agent can add one; shortcuts are unique; only the author or an admin can delete', async () => {
    const created = await req('POST', '/v1/canned-responses', { token: owner.token, body: { title: 'Refund', shortcut: 'refund', body: 'Hi {{customer.name}}, your refund is on its way.' } });
    assert.equal(created.status, 201);
    const dup = await req('POST', '/v1/canned-responses', { token: agentToken, body: { title: 'Other', shortcut: 'refund', body: 'x' } });
    assert.deepEqual([dup.status, dup.body.error], [409, 'shortcut_taken']);
    const bad = await req('POST', '/v1/canned-responses', { token: agentToken, body: { title: 'Bad', shortcut: 'Has Spaces', body: 'x' } });
    assert.equal(bad.status, 400);

    const mine = await req('POST', '/v1/canned-responses', { token: agentToken, body: { title: 'Hello', shortcut: 'hello', body: 'Hello!' } });
    assert.equal((await req('DELETE', `/v1/canned-responses/${created.body.id}`, { token: agentToken })).status, 403);
    assert.equal((await req('DELETE', `/v1/canned-responses/${mine.body.id}`, { token: agentToken })).status, 200);
    const list = await req('GET', '/v1/canned-responses', { token: agentToken });
    assert.deepEqual(list.body.map((r: any) => r.shortcut), ['refund']);
  });

  test('saved replies are private to each workspace', async () => {
    const other = await signupWorkspace(req, 'Elsewhere');
    const list = await req('GET', '/v1/canned-responses', { token: other.token });
    assert.deepEqual(list.body, []);
  });
});

describe('labels', () => {
  test('admins create labels; agents tag conversations and filter by them', async () => {
    assert.equal((await req('POST', '/v1/labels', { token: agentToken, body: { name: 'billing' } })).status, 403);
    const billing = await req('POST', '/v1/labels', { token: owner.token, body: { name: 'billing', color: 'blue' } });
    assert.equal(billing.status, 201);
    assert.equal((await req('POST', '/v1/labels', { token: owner.token, body: { name: 'Billing' } })).body.error, 'label_exists');

    const tagged = await startChat(await customer('label-1'), 'Invoice wrong', 'label-msg-0001');
    await startChat(await customer('label-2'), 'Login issue', 'label-msg-0002');
    const add = await req('PUT', `/v1/conversations/${tagged}/labels/${billing.body.id}`, { token: agentToken });
    assert.deepEqual(add.body.labels.map((l: any) => l.name), ['billing']);
    // Adding twice is harmless.
    assert.equal((await req('PUT', `/v1/conversations/${tagged}/labels/${billing.body.id}`, { token: agentToken })).status, 200);

    const filtered = await req('GET', `/v1/conversations?label=${billing.body.id}`, { token: agentToken });
    assert.deepEqual(filtered.body.map((c: any) => c.id), [tagged]);
    assert.equal(filtered.body[0].labels[0].color, 'blue');

    await req('DELETE', `/v1/conversations/${tagged}/labels/${billing.body.id}`, { token: agentToken });
    assert.equal((await req('GET', `/v1/conversations?label=${billing.body.id}`, { token: agentToken })).body.length, 0);
  });

  test('a label from another workspace cannot be attached', async () => {
    const other = await signupWorkspace(req, 'Other');
    const foreign = await req('POST', '/v1/labels', { token: other.token, body: { name: 'vip' } });
    const conv = await startChat(await customer('label-3'), 'Hi', 'label-msg-0003');
    const res = await req('PUT', `/v1/conversations/${conv}/labels/${foreign.body.id}`, { token: owner.token });
    assert.deepEqual([res.status, res.body.error], [404, 'label_not_found']);
  });
});

describe('satisfaction ratings', () => {
  test('only after resolution, once, and they feed the report', async () => {
    const session = await customer('csat-1');
    const conv = await startChat(session, 'Help', 'csat-msg-0001');
    await req('POST', `/v1/conversations/${conv}/assign`, { token: owner.token, body: { userId: owner.user.id } });

    const early = await req('POST', `/v1/widget/conversations/${conv}/rating`, { token: session, body: { rating: 5 } });
    assert.deepEqual([early.status, early.body.error], [409, 'not_resolved']);

    await req('POST', `/v1/conversations/${conv}/status`, { token: owner.token, body: { to: 'resolved', reasonId } });
    const list = await req('GET', '/v1/widget/conversations', { token: session });
    assert.equal(list.body[0].rated, false);

    const ok = await req('POST', `/v1/widget/conversations/${conv}/rating`, { token: session, body: { rating: 4, comment: 'Quick, thanks' } });
    assert.equal(ok.status, 201);
    const again = await req('POST', `/v1/widget/conversations/${conv}/rating`, { token: session, body: { rating: 1 } });
    assert.deepEqual([again.status, again.body.error], [409, 'already_rated']);
    assert.equal((await req('POST', `/v1/widget/conversations/${conv}/rating`, { token: session, body: { rating: 6 } })).status, 400);

    const other = await customer('csat-2');
    const conv2 = await startChat(other, 'Help', 'csat-msg-0002');
    await req('POST', `/v1/conversations/${conv2}/status`, { token: owner.token, body: { to: 'resolved', reasonId } });
    await req('POST', `/v1/widget/conversations/${conv2}/rating`, { token: other, body: { rating: 2 } });

    const report = await req('GET', '/v1/reports/csat?days=30', { token: owner.token });
    assert.equal(report.body.responses, 2);
    assert.equal(report.body.average, 3);
    assert.equal(report.body.satisfiedPercent, 50);
    const mine = report.body.recent.find((r: any) => r.conversationId === conv);
    assert.equal(mine.assigneeId, owner.user.id);
    assert.equal(mine.comment, 'Quick, thanks');

    const detail = await req('GET', `/v1/conversations/${conv}`, { token: owner.token });
    assert.equal(detail.body.csat.rating, 4);
  });

  test('a customer cannot rate someone else\'s conversation, and ratings cannot be edited', async () => {
    const a = await customer('csat-3');
    const conv = await startChat(a, 'Help', 'csat-msg-0003');
    await req('POST', `/v1/conversations/${conv}/status`, { token: owner.token, body: { to: 'resolved', reasonId } });
    const b = await customer('csat-4');
    assert.equal((await req('POST', `/v1/widget/conversations/${conv}/rating`, { token: b, body: { rating: 1 } })).status, 404);

    const db = new Client({ connectionString: env.appDbUrl });
    await db.connect();
    try {
      await db.query('begin');
      await db.query(`select set_config('app.workspace_id', $1, true)`, [owner.workspaceId]);
      await assert.rejects(db.query('update csat_responses set rating = 5'), /permission denied/);
      await db.query('rollback');
    } finally {
      await db.end();
    }
  });

  test('ratings can be turned off', async () => {
    await req('PATCH', '/v1/workspace', { token: owner.token, body: { csatEnabled: false } });
    const s = await customer('csat-5');
    const conv = await startChat(s, 'Help', 'csat-msg-0005');
    await req('POST', `/v1/conversations/${conv}/status`, { token: owner.token, body: { to: 'resolved', reasonId } });
    const res = await req('POST', `/v1/widget/conversations/${conv}/rating`, { token: s, body: { rating: 5 } });
    assert.deepEqual([res.status, res.body.error], [409, 'ratings_disabled']);
    await req('PATCH', '/v1/workspace', { token: owner.token, body: { csatEnabled: true } });
  });
});

describe('inbox details', () => {
  test('the thread shows who resolved, reopened, assigned and labelled', async () => {
    await setAvailable(true);
    const session = await customer('activity-1');
    const conv = await startChat(session, 'Hi', 'activity-0001');
    await req('POST', `/v1/conversations/${conv}/assign`, { token: owner.token, body: { userId: owner.user.id } });
    await req('POST', `/v1/conversations/${conv}/assign`, { token: owner.token, body: { userId: owner.user.id } }); // no change: not logged twice
    const label = await req('POST', '/v1/labels', { token: owner.token, body: { name: 'activity-test' } });
    await req('PUT', `/v1/conversations/${conv}/labels/${label.body.id}`, { token: agentToken });
    await req('POST', `/v1/conversations/${conv}/status`, { token: owner.token, body: { to: 'resolved', reasonId } });
    await req('POST', `/v1/widget/conversations/${conv}/messages`, { token: session, body: { body: 'one more', clientMessageId: 'activity-0002' } });

    const detail = await req('GET', `/v1/conversations/${conv}`, { token: owner.token });
    const events = detail.body.events.map((e: any) => [e.kind, e.actorType, e.toStatus ?? e.data.assigneeId ?? e.data.name]);
    assert.deepEqual(events, [
      ['status', 'customer', 'open'],
      ['assigned', 'agent', owner.user.id],
      ['label_added', 'agent', 'activity-test'],
      ['status', 'agent', 'resolved'],
      ['status', 'customer', 'open'],
    ]);
    assert.equal(detail.body.app.name, 'Web app');
  });

  test('view counts, the longest-wait sort, and the app filter', async () => {
    const before = (await req('GET', '/v1/conversations/counts', { token: owner.token })).body;
    const waiting = await startChat(await customer('wait-1'), 'First, still waiting', 'wait-0001');
    await sleep(20);
    const answered = await startChat(await customer('wait-2'), 'Second', 'wait-0002');
    await req('POST', `/v1/conversations/${answered}/messages`, { token: owner.token, body: { body: 'Answered' } });
    const after = (await req('GET', '/v1/conversations/counts', { token: owner.token })).body;
    assert.equal(after.all, before.all + 2);
    assert.equal(after.unassigned, before.unassigned + 2);

    const byWait = (await req('GET', '/v1/conversations?status=open&sort=waiting', { token: owner.token })).body;
    const ids = byWait.map((c: any) => c.id);
    assert.ok(ids.indexOf(waiting) < ids.indexOf(answered), 'a customer waiting for a reply comes before one already answered');
    const answeredRow = byWait.find((c: any) => c.id === answered);
    assert.equal(answeredRow.lastSender, 'agent');
    assert.equal(answeredRow.appName, 'Web app');

    const secondApp = await createWebApp(req, owner.token);
    const filtered = await req('GET', `/v1/conversations?app=${secondApp.app.id}`, { token: owner.token });
    assert.equal(filtered.body.length, 0);
  });

  test('the list says who is owed a reply: never answered, or written again since the reply', async () => {
    const session = await customer('dot-1');
    const conv = await startChat(session, 'Hello?', 'dot-0001');
    const state = async () => (await req('GET', '/v1/conversations?status=open', { token: owner.token })).body
      .find((c: any) => c.id === conv).replyState;
    assert.equal(await state(), 'unanswered');
    await req('POST', `/v1/conversations/${conv}/messages`, { token: owner.token, body: { body: 'Internal note', isInternal: true } });
    assert.equal(await state(), 'unanswered', 'an internal note is not a reply');
    await req('POST', `/v1/conversations/${conv}/messages`, { token: owner.token, body: { body: 'Hi, how can I help?' } });
    assert.equal(await state(), null);
    await sleep(5);
    await req('POST', `/v1/widget/conversations/${conv}/messages`, { token: session, body: { body: 'One more thing', clientMessageId: 'dot-0002' } });
    assert.equal(await state(), 'awaiting_reply');
    await req('POST', `/v1/conversations/${conv}/messages`, { token: owner.token, body: { body: 'Sure' } });
    assert.equal(await state(), null);
  });

  test('agents edit contact details; the browser\'s language and time zone are recorded', async () => {
    const s = await widgetSession(req, widgetKey, {
      identityToken: identityToken(key, widgetKey, { sub: 'contact-1', name: 'Wael' }),
      context: { locale: 'ar-IQ', language: 'ar', timeZone: 'Asia/Baghdad' },
    });
    const conv = await startChat(s.body.sessionToken, 'مرحبا', 'contact-0001');
    const detail = await req('GET', `/v1/conversations/${conv}`, { token: agentToken });
    const cu = detail.body.customer;
    assert.deepEqual([cu.attributes.locale, cu.attributes.timeZone, cu.attributes.language], ['ar-IQ', 'Asia/Baghdad', 'ar']);
    assert.equal(detail.body.messages[0].body, 'مرحبا');

    const bad = await req('PATCH', `/v1/customers/${cu.id}`, { token: agentToken, body: { phone: 'call me maybe' } });
    assert.equal(bad.status, 400);
    const ok = await req('PATCH', `/v1/customers/${cu.id}`, { token: agentToken, body: { phone: '+964 770 000 0000', email: 'wael@example.com', attributes: { city: 'Baghdad' } } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.attributes.phone, '+964 770 000 0000');
    assert.equal(ok.body.attributes.city, 'Baghdad');
    assert.equal(ok.body.attributes.locale, 'ar-IQ', 'existing properties are kept');
    assert.equal(ok.body.name, 'Wael', 'fields not sent are unchanged');

    const removed = await req('PATCH', `/v1/customers/${cu.id}`, { token: agentToken, body: { attributes: { city: null } } });
    assert.equal(removed.body.attributes.city, undefined);

    const other = await signupWorkspace(req, 'Snoop');
    assert.equal((await req('PATCH', `/v1/customers/${cu.id}`, { token: other.token, body: { name: 'x' } })).status, 404);
  });
});

describe('ticket details', () => {
  test('a ticket keeps reason, user, city, note, ride, status and both IDs; the title comes from the reason', async () => {
    const conv = await startChat(await customer('ticket-fields-1'), 'My ride was charged twice', 'ticket-fields-0001');
    const reasons = (await req('GET', '/v1/contact-reasons', { token: owner.token })).body;
    const res = await req('POST', '/v1/tickets', { token: owner.token, body: {
      conversationId: conv, contactReasonId: reasons[0].id, userType: 'driver', city: 'Baghdad',
      description: 'Charged twice for one ride', rideId: 'R-4821', status: 'in_progress', customerRef: 'C-77', driverRef: 'D-12',
    } });
    assert.equal(res.status, 201);
    assert.equal(res.body.title, `${reasons[0].name} · Ride R-4821`);
    const t = (await req('GET', `/v1/tickets/${res.body.id}`, { token: owner.token })).body;
    assert.deepEqual(
      [t.contactReason, t.userType, t.city, t.description, t.rideId, t.status, t.customerRef, t.driverRef],
      [reasons[0].name, 'driver', 'Baghdad', 'Charged twice for one ride', 'R-4821', 'in_progress', 'C-77', 'D-12']);
    const found = (await req('GET', '/v1/tickets?q=R-4821', { token: owner.token })).body;
    assert.ok(found.some((x: any) => x.id === t.id), 'tickets can be found by ride ID');
  });

  test('a ticket needs a title or a reason; unknown reasons and user types are refused', async () => {
    const none = await req('POST', '/v1/tickets', { token: owner.token, body: { city: 'Basra' } });
    assert.deepEqual([none.status, none.body.error], [400, 'title_or_reason_required']);
    const unknown = await req('POST', '/v1/tickets', { token: owner.token, body: { contactReasonId: '01a00000-0000-7000-8000-000000000000' } });
    assert.deepEqual([unknown.status, unknown.body.error], [400, 'unknown_reason']);
    const badUser = await req('POST', '/v1/tickets', { token: owner.token, body: { title: 'x', userType: 'passenger' } });
    assert.equal(badUser.status, 400);
    const badCity = await req('POST', '/v1/tickets', { token: owner.token, body: { title: 'x', city: 'Erbil' } });
    assert.equal(badCity.status, 400, 'only Baghdad, Basra and Mosul');
    const resolved = await req('POST', '/v1/tickets', { token: owner.token, body: { title: 'Already sorted', status: 'resolved' } });
    assert.equal(resolved.body.status, 'resolved');
    assert.ok(resolved.body.resolvedAt);
  });
});

describe('read receipts and typing', () => {
  test('each side learns when the other has read the conversation', async () => {
    const session = await customer('read-1');
    const conv = await startChat(session, 'Hi', 'read-msg-0001');
    const widget = await listen({ sessionToken: session });
    const agent = await listen({ agentToken: owner.token });
    try {
      await req('GET', `/v1/conversations/${conv}`, { token: owner.token });
      const byAgent = await waitFor(() => widget.events.find((e) => e.name === 'conversation.read'));
      assert.equal(byAgent.payload.by, 'agent');

      await req('POST', `/v1/widget/conversations/${conv}/read`, { token: session });
      const byCustomer = await waitFor(() => agent.events.find((e) => e.name === 'conversation.read' && e.payload.by === 'customer'));
      assert.equal(byCustomer.payload.conversationId, conv);
      const detail = await req('GET', `/v1/conversations/${conv}`, { token: owner.token });
      assert.ok(detail.body.customerLastRead);
    } finally {
      widget.socket.disconnect();
      agent.socket.disconnect();
    }
  });

  test('typing reaches the other side, and only for conversations the sender can see', async () => {
    const session = await customer('typing-1');
    const conv = await startChat(session, 'Hi', 'typing-msg-0001');
    const stranger = await customer('typing-2');
    const widget = await listen({ sessionToken: session });
    const other = await listen({ sessionToken: stranger });
    const owner1 = await listen({ agentToken: owner.token });
    const helper = await listen({ agentToken: agentToken });
    try {
      widget.socket.emit('typing', { conversationId: conv, typing: true });
      const seen = await waitFor(() => owner1.events.find((e) => e.name === 'typing'));
      assert.deepEqual(seen.payload, { conversationId: conv, who: 'customer', typing: true });

      helper.socket.emit('typing', { conversationId: conv, typing: true });
      const toCustomer = await waitFor(() => widget.events.find((e) => e.name === 'typing'));
      assert.deepEqual(toCustomer.payload, { conversationId: conv, who: 'agent', typing: true });
      await waitFor(() => owner1.events.find((e) => e.name === 'typing' && e.payload.who === 'agent'));

      // Another customer cannot fake typing on this conversation.
      owner1.events.length = 0;
      other.socket.emit('typing', { conversationId: conv, typing: true });
      await sleep(300);
      assert.equal(owner1.events.filter((e) => e.name === 'typing').length, 0);
      assert.equal(other.events.filter((e) => e.name === 'typing').length, 0);
    } finally {
      for (const s of [widget, other, owner1, helper]) s.socket.disconnect();
    }
  });
});
