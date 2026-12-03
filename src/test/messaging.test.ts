import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { io, Socket } from 'socket.io-client';
import { Api, TestEnv, api, createWebApp, identityToken, signupWorkspace, sleep, startTestEnv, widgetSession } from './helpers';

let env: TestEnv;
let req: Api;
let owner: { token: string; workspaceId: string; user: { id: string } };
let widgetKey: string;
let key: { kid: string; secret: string };

before(async () => {
  env = await startTestEnv();
  req = api(env.url);
  owner = await signupWorkspace(req, 'Shop');
  // An agent is on duty, so no automatic away replies appear in these tests.
  await req('POST', '/v1/me/availability', { token: owner.token, body: { available: true } });
  const created = await createWebApp(req, owner.token);
  widgetKey = created.app.widgetKey;
  key = created.signingKey;
});
after(async () => env?.close());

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

async function newCustomer(sub: string, email?: string) {
  const s = await widgetSession(req, widgetKey, { identityToken: identityToken(key, widgetKey, { sub, name: sub, email }) });
  assert.equal(s.status, 200);
  return s.body.sessionToken as string;
}

describe('messages', () => {
  test('a retried message is stored once', async () => {
    const session = await newCustomer('retry-user');
    const body = { body: 'My order has not arrived', clientMessageId: 'msg-retry-0001' };
    const first = await req('POST', '/v1/widget/conversations', { token: session, body });
    const second = await req('POST', '/v1/widget/conversations', { token: session, body });
    assert.equal(first.body.message.id, second.body.message.id);
    assert.equal(first.body.conversation.id, second.body.conversation.id);

    const reply = { body: 'Order 1234', clientMessageId: 'msg-retry-0002' };
    const r1 = await req('POST', `/v1/widget/conversations/${first.body.conversation.id}/messages`, { token: session, body: reply });
    const r2 = await req('POST', `/v1/widget/conversations/${first.body.conversation.id}/messages`, { token: session, body: reply });
    assert.equal(r1.body.message.id, r2.body.message.id);
    const n = await env.system.query('select count(*)::int as n from messages where conversation_id = $1', [first.body.conversation.id]);
    assert.equal(n.rows[0].n, 2);
  });

  test('agent replies arrive over the WebSocket; internal notes never reach the customer', async () => {
    const session = await newCustomer('live-user');
    const start = await req('POST', '/v1/widget/conversations', { token: session, body: { body: 'Hello?', clientMessageId: 'live-0001' } });
    const convId = start.body.conversation.id;
    const widget = await listen({ sessionToken: session });
    const agentSock = await listen({ agentToken: owner.token });
    try {
      await req('POST', `/v1/conversations/${convId}/messages`, { token: owner.token, body: { body: 'Note: VIP customer', isInternal: true } });
      await req('POST', `/v1/conversations/${convId}/messages`, { token: owner.token, body: { body: 'Hi! Looking now.' } });

      const got = await waitFor(() => widget.events.find((e) => e.name === 'message.created' && e.payload.body === 'Hi! Looking now.'));
      assert.equal(got.payload.senderType, 'agent');
      await waitFor(() => agentSock.events.find((e) => e.name === 'message.created' && e.payload.body === 'Note: VIP customer'));
      assert.ok(!widget.events.some((e) => e.payload?.body === 'Note: VIP customer'), 'internal note leaked to the widget');

      const visible = await req('GET', `/v1/widget/conversations/${convId}/messages`, { token: session });
      assert.deepEqual(visible.body.map((m: any) => m.body), ['Hello?', 'Hi! Looking now.']);
    } finally {
      widget.socket.disconnect();
      agentSock.socket.disconnect();
    }
  });

  test('an invalid widget session cannot open a socket', async () => {
    await assert.rejects(new Promise((resolve, reject) => {
      const s = io(env.url, { path: '/rt', auth: { sessionToken: 'ws_bogus' }, transports: ['websocket'], forceNew: true, reconnection: false });
      s.on('disconnect', () => reject(new Error('disconnected')));
      s.on('connect', () => setTimeout(() => resolve(s), 500));
    }), /disconnected/);
  });

  test('a reply to an offline customer is emailed', async () => {
    const { MailerService } = await import('../api/common/mailer.service');
    const mailer = env.app.get(MailerService);
    const session = await newCustomer('offline-user', 'offline@example.com');
    const start = await req('POST', '/v1/widget/conversations', { token: session, body: { body: 'Anyone there?', clientMessageId: 'offline-0001' } });
    await req('POST', `/v1/conversations/${start.body.conversation.id}/messages`, { token: owner.token, body: { body: 'Yes, we can help.' } });
    assert.ok(mailer.sent.some((m: any) => m.to === 'offline@example.com' && m.text === 'Yes, we can help.'));
  });
});

describe('state machine', () => {
  test('a customer reply reopens a resolved conversation', async () => {
    const session = await newCustomer('reopen-user');
    const start = await req('POST', '/v1/widget/conversations', { token: session, body: { body: 'Help', clientMessageId: 'reopen-0001' } });
    const id = start.body.conversation.id;
    const resolved = await req('POST', `/v1/conversations/${id}/status`, { token: owner.token, body: { to: 'resolved', reasonId: await firstReason(owner.token) } });
    assert.equal(resolved.body.conversation.status, 'resolved');

    await req('POST', `/v1/widget/conversations/${id}/messages`, { token: session, body: { body: 'Still broken', clientMessageId: 'reopen-0002' } });
    const conv = await req('GET', `/v1/conversations/${id}`, { token: owner.token });
    assert.equal(conv.body.status, 'open');
    const events = await env.system.query('select actor_type, from_status, to_status from conversation_events where conversation_id = $1 order by created_at', [id]);
    assert.deepEqual(events.rows.at(-1), { actor_type: 'customer', from_status: 'resolved', to_status: 'open' });
  });

  test('moves not in the state machine are refused', async () => {
    const session = await newCustomer('invalid-move');
    const start = await req('POST', '/v1/widget/conversations', { token: session, body: { body: 'Hi', clientMessageId: 'invalid-0001' } });
    const res = await req('POST', `/v1/conversations/${start.body.conversation.id}/status`, { token: owner.token, body: { to: 'open' } });
    assert.deepEqual([res.status, res.body.error], [409, 'transition_not_allowed']);
    const close = await req('POST', `/v1/conversations/${start.body.conversation.id}/status`, { token: owner.token, body: { to: 'closed' } });
    assert.equal(close.status, 400, 'agents cannot close conversations');
  });

  test('tickets post internal notes, and resolving the last one asks about the conversation', async () => {
    const session = await newCustomer('ticket-user');
    const start = await req('POST', '/v1/widget/conversations', { token: session, body: { body: 'Refund please', clientMessageId: 'ticket-0001' } });
    const convId = start.body.conversation.id;

    const t1 = await req('POST', '/v1/tickets', { token: owner.token, body: { conversationId: convId, title: 'Refund order 77', priority: 'high' } });
    const t2 = await req('POST', '/v1/tickets', { token: owner.token, body: { conversationId: convId, title: 'Fix address' } });
    assert.equal(t1.status, 201);
    assert.equal(t2.body.number, t1.body.number + 1);

    const first = await req('POST', `/v1/tickets/${t1.body.id}/status`, { token: owner.token, body: { to: 'resolved' } });
    assert.equal(first.body.promptResolveConversation, false, 'another ticket is still open');

    const resolveConv = await req('POST', `/v1/conversations/${convId}/status`, { token: owner.token, body: { to: 'pending' } });
    assert.equal(resolveConv.status, 200);
    await req('POST', `/v1/tickets/${t2.body.id}/status`, { token: owner.token, body: { to: 'in_progress' } });
    const last = await req('POST', `/v1/tickets/${t2.body.id}/status`, { token: owner.token, body: { to: 'resolved' } });
    assert.equal(last.body.promptResolveConversation, true);

    const conv = await req('GET', `/v1/conversations/${convId}`, { token: owner.token });
    assert.equal(conv.body.status, 'pending', 'resolving a ticket never changes the conversation by itself');
    const notes = conv.body.messages.filter((m: any) => m.senderType === 'system').map((m: any) => m.body);
    assert.ok(notes.includes(`Ticket #${t1.body.number} created: Refund order 77`));
    assert.ok(notes.includes(`Ticket #${t2.body.number} moved to In progress`));
    assert.ok(conv.body.messages.filter((m: any) => m.senderType === 'system').every((m: any) => m.isInternal));

    const customerView = await req('GET', `/v1/widget/conversations/${convId}/messages`, { token: session });
    assert.ok(customerView.body.every((m: any) => m.senderType !== 'system'));
  });

  test('resolving a conversation with open tickets is allowed, with a warning', async () => {
    const session = await newCustomer('warn-user');
    const start = await req('POST', '/v1/widget/conversations', { token: session, body: { body: 'Bug', clientMessageId: 'warn-0001' } });
    await req('POST', '/v1/tickets', { token: owner.token, body: { conversationId: start.body.conversation.id, title: 'Bug in checkout' } });
    const res = await req('POST', `/v1/conversations/${start.body.conversation.id}/status`, { token: owner.token, body: { to: 'resolved', reasonId: await firstReason(owner.token) } });
    assert.equal(res.status, 200);
    assert.equal(res.body.openTickets.length, 1);
  });

  test('timers resolve, close, and a message after closing starts a linked conversation', async () => {
    const { SweeperService } = await import('../api/conversations/sweeper.service');
    const sweeper = env.app.get(SweeperService);
    const session = await newCustomer('timer-user');
    const start = await req('POST', '/v1/widget/conversations', { token: session, body: { body: 'Question', clientMessageId: 'timer-0001' } });
    const id = start.body.conversation.id;
    const ticket = await req('POST', '/v1/tickets', { token: owner.token, body: { conversationId: id, title: 'Follow up' } });

    await req('POST', `/v1/conversations/${id}/status`, { token: owner.token, body: { to: 'pending' } });
    await env.system.query(`update conversations set pending_since = now() - interval '4 days' where id = $1`, [id]);
    await sweeper.runOnce();
    assert.equal((await env.system.query('select status from conversations where id = $1', [id])).rows[0].status, 'resolved');

    await env.system.query(`update conversations set resolved_at = now() - interval '8 days' where id = $1`, [id]);
    await sweeper.runOnce();
    assert.equal((await env.system.query('select status from conversations where id = $1', [id])).rows[0].status, 'closed');
    const timerEvents = await env.system.query(`select count(*)::int as n from conversation_events where conversation_id = $1 and actor_type = 'timer'`, [id]);
    assert.equal(timerEvents.rows[0].n, 2);

    const after = await req('POST', `/v1/widget/conversations/${id}/messages`, { token: session, body: { body: 'One more thing', clientMessageId: 'timer-0002' } });
    assert.equal(after.status, 201);
    assert.notEqual(after.body.conversation.id, id);
    assert.equal(after.body.conversation.previousConversationId, id);

    // Ticket on the closed conversation: resolving it offers to notify the customer.
    await req('POST', `/v1/tickets/${ticket.body.id}/status`, { token: owner.token, body: { to: 'in_progress' } });
    const done = await req('POST', `/v1/tickets/${ticket.body.id}/status`, { token: owner.token, body: { to: 'resolved' } });
    assert.equal(done.body.canNotifyCustomer, true);
    const notified = await req('POST', `/v1/tickets/${ticket.body.id}/notify-customer`, { token: owner.token, body: { body: 'Fixed!' } });
    assert.equal(notified.body.conversation.previousConversationId, id);

    await env.system.query(`update tickets set resolved_at = now() - interval '8 days' where id = $1`, [ticket.body.id]);
    const swept = await sweeper.runOnce();
    assert.equal(swept.tickets, 1);
  });
});

/** New workspaces start with contact reasons, and resolving a conversation needs one. */
async function firstReason(token: string): Promise<string> {
  return (await req('GET', '/v1/contact-reasons', { token })).body[0].id;
}
