// Performance analytics: KPIs for a period, per-agent figures and profiles.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { io } from 'socket.io-client';
import { businessClock } from '../api/workspace/business-hours';
import { Api, TestEnv, api, createWebApp, identityToken, signupWorkspace, sleep, startTestEnv, widgetSession } from './helpers';

let env: TestEnv;
let req: Api;

before(async () => {
  env = await startTestEnv();
  req = api(env.url);
});
/** Inbox connections a test opened; closed even when it fails, so the run can end. */
const openSockets: Array<{ disconnect(): void }> = [];
after(async () => { for (const s of openSockets) s.disconnect(); await env?.close(); });
const inboxTab = (token: string) => {
  const s = io(env.url, { path: '/rt', auth: { agentToken: token }, transports: ['websocket'], forceNew: true });
  openSockets.push(s);
  return s;
};

const today = () => new Date().toISOString().slice(0, 10);
const q = (extra = '') => `from=${today()}&to=${today()}&tz=UTC${extra}`;

describe('business-hours clock', () => {
  test('counts only time inside opening hours, in their time zone', () => {
    const weekdays = { start: '09:00', end: '17:00' };
    const clock = businessClock({ timezone: 'Asia/Baghdad', days: { mon: [weekdays], tue: [weekdays], wed: [weekdays], thu: [weekdays], fri: [weekdays] } });
    // Friday 5 Jan 2024 16:00 in Baghdad (13:00 UTC) to Monday 8 Jan 10:00 (07:00 UTC): one hour each side of the weekend.
    assert.equal(clock(Date.parse('2024-01-05T13:00:00Z'), Date.parse('2024-01-08T07:00:00Z')), 7200);
    // Saturday only: nothing.
    assert.equal(clock(Date.parse('2024-01-06T08:00:00Z'), Date.parse('2024-01-06T12:00:00Z')), 0);
    // Always open: plain elapsed time.
    assert.equal(businessClock(null)(0, 90_000), 90);
  });
});

describe('analytics', () => {
  test('team KPIs, fair credit for shared work, SLA, reopenings and permissions', async () => {
    const owner = await signupWorkspace(req, 'Perf');
    await req('PATCH', '/v1/workspace', { token: owner.token, body: { autoAssign: false, slaFirstResponseMinutes: 5, slaResolutionMinutes: 60 } });
    const app = await createWebApp(req, owner.token);
    const join = async (name: string) => {
      const inv = await req('POST', '/v1/invitations', { token: owner.token, body: { email: `${name.toLowerCase()}-${Date.now()}@example.com`, role: 'agent' } });
      return (await req('POST', '/v1/auth/accept-invite', { body: { token: inv.body.devToken, name, password: 'a long enough password' } })).body;
    };
    const sara = await join('Sara');
    const ali = await join('Ali');
    const reasonId = (await req('GET', '/v1/contact-reasons', { token: owner.token })).body[0].id;
    const chat = async (sub: string) => {
      const s = await widgetSession(req, app.app.widgetKey, { identityToken: identityToken(app.signingKey, app.app.widgetKey, { sub }) });
      const r = await req('POST', '/v1/widget/conversations', { token: s.body.sessionToken, body: { body: 'help please', clientMessageId: `m-${sub}` } });
      return { id: r.body.conversation.id as string, session: s.body.sessionToken as string };
    };
    const customerSays = (c: { id: string; session: string }, body: string) =>
      req('POST', `/v1/widget/conversations/${c.id}/messages`, { token: c.session, body: { body, clientMessageId: `${c.id}-${body}` } });

    // A: Sara answers first, hands it to Ali, Ali answers and resolves; the customer
    // rates, writes again (reopening it), and Ali resolves it again.
    const a = await chat(`perf-a-${Date.now()}`);
    await req('POST', `/v1/conversations/${a.id}/assign`, { token: owner.token, body: { userId: sara.user.id } });
    await req('POST', `/v1/conversations/${a.id}/messages`, { token: sara.token, body: { body: 'Hello, looking now' } });
    await customerSays(a, 'thanks, any news?');
    await req('POST', `/v1/conversations/${a.id}/assign`, { token: owner.token, body: { userId: ali.user.id } });
    await req('POST', `/v1/conversations/${a.id}/messages`, { token: ali.token, body: { body: 'Fixed it' } });
    await req('POST', `/v1/conversations/${a.id}/status`, { token: ali.token, body: { to: 'resolved', reasonId } });
    await req('POST', `/v1/widget/conversations/${a.id}/rating`, { token: a.session, body: { rating: 5 } });
    await customerSays(a, 'one more thing');
    await req('POST', `/v1/conversations/${a.id}/status`, { token: ali.token, body: { to: 'resolved', reasonId } });

    // B: nobody answered for ten minutes: the first-reply target is missed.
    const b = await chat(`perf-b-${Date.now()}`);
    await env.system.query(`update conversations set created_at = now() - interval '10 minutes' where id = $1`, [b.id]);
    await env.system.query(`update messages set created_at = now() - interval '10 minutes' where conversation_id = $1`, [b.id]);

    const res = await req('GET', `/v1/analytics/overview?${q()}`, { token: owner.token });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const t = res.body.totals;
    assert.equal(t.newConversations, 2);
    assert.equal(t.handled, 1);
    assert.equal(t.resolved, 1, 'a conversation resolved twice counts once');
    assert.equal(t.firstResponses, 1);
    assert.equal(t.nextResponses, 1, "Ali's reply answered the customer's follow-up");
    assert.deepEqual([t.resolves, t.reopened, t.reopenRate], [2, 1, 50]);
    assert.deepEqual([t.sla.firstResponse.met, t.sla.firstResponse.measured], [1, 2]);
    assert.deepEqual([t.sla.resolution.met, t.sla.resolution.measured], [1, 1]);
    assert.equal(t.sla.percent, 67);
    assert.deepEqual([t.csat.count, t.csat.average, t.csat.satisfiedPercent], [1, 5, 100]);
    assert.equal(t.transfers, 1);
    assert.equal(res.body.daily.length, 1);
    assert.equal(res.body.daily[0].newConversations, 2);
    assert.equal(res.body.targets.firstResponseMinutes, 5);
    assert.equal(res.body.previous.newConversations, 0);
    assert.equal(res.body.now.unassigned, 1);

    // Filtered to Sara: only the work she did.
    const s = (await req('GET', `/v1/analytics/overview?${q(`&agent=${sara.user.id}`)}`, { token: owner.token })).body.totals;
    assert.deepEqual([s.handled, s.resolved, s.firstResponses, s.nextResponses, s.csat.count], [1, 0, 1, 0, 0]);

    const rows = (await req('GET', `/v1/analytics/agents?${q()}`, { token: owner.token })).body.agents;
    const rowOf = (id: string) => rows.find((r: any) => r.id === id);
    const rs = rowOf(sara.user.id), ra = rowOf(ali.user.id);
    assert.deepEqual([rs.handled, rs.resolved, rs.firstResponses, rs.transfersOut, rs.transfersIn], [1, 0, 1, 1, 0]);
    assert.deepEqual([ra.handled, ra.resolved, ra.nextResponses, ra.reopenRate, ra.transfersIn, ra.csat.count], [1, 1, 1, 50, 1, 1]);
    assert.equal(rowOf(owner.user.id).handled, 0);

    const profile = (await req('GET', `/v1/analytics/agents/${ali.user.id}?${q()}`, { token: owner.token })).body;
    assert.equal(profile.agent.name, 'Ali');
    assert.equal(profile.conversations.length, 1);
    const row = profile.conversations[0];
    assert.equal(row.id, a.id);
    assert.equal(row.firstResponseByThem, false, 'Sara sent the first reply');
    assert.equal(row.resolvedByThem, true);
    assert.deepEqual([row.replies, row.rating, row.reopened, row.transfers, row.sla], [1, 5, true, 1, 'met']);

    // Agents see nothing unless the workspace allows it, and then only themselves.
    assert.equal((await req('GET', `/v1/analytics/overview?${q()}`, { token: sara.token })).status, 403);
    assert.equal((await req('GET', `/v1/analytics/agents?${q()}`, { token: sara.token })).status, 403);
    assert.equal((await req('GET', `/v1/analytics/agents/${sara.user.id}?${q()}`, { token: sara.token })).status, 403);
    await req('PATCH', '/v1/workspace', { token: owner.token, body: { agentAnalyticsEnabled: true } });
    const own = await req('GET', `/v1/analytics/agents/${sara.user.id}?${q()}`, { token: sara.token });
    assert.equal(own.status, 200);
    assert.equal(own.body.totals.firstResponses, 1);
    assert.equal((await req('GET', `/v1/analytics/agents/${ali.user.id}?${q()}`, { token: sara.token })).status, 403);

    // Another workspace sees none of this.
    const other = await signupWorkspace(req, 'Elsewhere');
    const theirs = (await req('GET', `/v1/analytics/overview?${q()}`, { token: other.token })).body;
    assert.equal(theirs.totals.newConversations, 0);
    assert.equal((await req('GET', `/v1/analytics/agents/${ali.user.id}?${q()}`, { token: other.token })).status, 404);
  });

  test('agents table: log in, away, log out, tickets and average response times', async () => {
    const owner = await signupWorkspace(req, 'Shiftlog');
    await req('PATCH', '/v1/workspace', { token: owner.token, body: { autoAssign: false } });
    const app = await createWebApp(req, owner.token);
    const inv = await req('POST', '/v1/invitations', { token: owner.token, body: { email: `noor-${Date.now()}@example.com`, role: 'agent' } });
    const noor = (await req('POST', '/v1/auth/accept-invite', { body: { token: inv.body.devToken, name: 'Noor', password: 'a long enough password' } })).body;
    const row = async () => (await req('GET', `/v1/analytics/agents?${q()}`, { token: owner.token })).body.agents.find((a: any) => a.id === noor.user.id);
    const presence = async () => (await env.system.query(
      'select online from member_presence_events where user_id = $1 order by id', [noor.user.id])).rows.map((r) => r.online);

    assert.equal((await row()).loggedInAt, null, 'never signed in');

    // Opening the inbox signs her in; a second tab changes nothing.
    const tab1 = inboxTab(noor.token);
    await new Promise<void>((r) => tab1.on('connect', () => r()));
    const tab2 = inboxTab(noor.token);
    await new Promise<void>((r) => tab2.on('connect', () => r()));
    await sleep(300);
    assert.deepEqual(await presence(), [true]);
    let r = await row();
    assert.ok(r.loggedInAt);
    assert.equal(r.signedInNow, true);
    assert.equal(r.loggedOutAt, null);

    // Twenty minutes Away while signed in.
    await env.system.query(`update member_presence_events set created_at = now() - interval '1 hour' where user_id = $1`, [noor.user.id]);
    const backdate = (ago: string) => env.system.query(
      `update member_availability_events set created_at = now() - interval '${ago}' where id = (select max(id) from member_availability_events where user_id = $1)`, [noor.user.id]);
    await req('POST', '/v1/me/availability', { token: noor.token, body: { available: true } });
    await backdate('2 hours');
    await req('POST', '/v1/me/availability', { token: noor.token, body: { available: false } });
    await env.system.query(
      `update member_availability_events set created_at = now() - interval '30 minutes' where id = (select max(id) from member_availability_events where user_id = $1)`, [noor.user.id]);
    await req('POST', '/v1/me/availability', { token: noor.token, body: { available: true } });
    await env.system.query(
      `update member_availability_events set created_at = now() - interval '10 minutes' where id = (select max(id) from member_availability_events where user_id = $1)`, [noor.user.id]);

    // She answers one chat after 30 seconds and creates a ticket.
    const s = await widgetSession(req, app.app.widgetKey, { identityToken: identityToken(app.signingKey, app.app.widgetKey, { sub: `noor-c-${Date.now()}` }) });
    const conv = (await req('POST', '/v1/widget/conversations', { token: s.body.sessionToken, body: { body: 'hello', clientMessageId: 'noor-msg-1' } })).body.conversation.id;
    await env.system.query(`update conversations set created_at = now() - interval '30 seconds' where id = $1`, [conv]);
    await req('POST', `/v1/conversations/${conv}/messages`, { token: noor.token, body: { body: 'Hi' } });
    assert.equal((await req('POST', '/v1/tickets', { token: noor.token, body: { title: 'Refund', conversationId: conv } })).status, 201);

    // Closing both tabs signs her out.
    tab1.disconnect();
    await sleep(200);
    assert.deepEqual(await presence(), [true], 'one tab still open');
    tab2.disconnect();
    await sleep(300);
    assert.deepEqual(await presence(), [true, false]);

    r = await row();
    assert.equal(r.signedInNow, false);
    assert.ok(r.loggedOutAt && r.loggedOutAt > r.loggedInAt);
    assert.ok(Math.abs(r.awaySeconds - 1200) <= 5, `about twenty minutes away, got ${r.awaySeconds}`);
    // Signed in for the last hour: Available for its first 30 minutes and its last 10.
    // The hour before she signed in, switched to Available, does not count.
    assert.ok(Math.abs(r.availableSignedInSeconds - 2400) <= 5, `about forty minutes available, got ${r.availableSignedInSeconds}`);
    assert.equal(r.ticketsCreated, 1);
    assert.ok(r.firstResponseAverageSeconds >= 29 && r.firstResponseAverageSeconds <= 40, String(r.firstResponseAverageSeconds));
    assert.equal(r.averageResponseSeconds, r.firstResponseAverageSeconds);
    assert.equal(r.responses, 1);

    // The summary cards above the table: the team's figures and who is online now.
    const team = (await req('GET', `/v1/analytics/agents?${q()}`, { token: owner.token })).body.team;
    assert.equal(team.firstResponses, 1);
    assert.equal(team.firstResponseAverageSeconds, r.firstResponseAverageSeconds);
    assert.equal(team.averageResponseSeconds, r.averageResponseSeconds);
    assert.equal(team.signedInNow, 0, 'Noor signed out and the owner never opened the inbox');
    assert.ok(team.members >= 2);
    assert.equal(typeof team.previousResolved, 'number');

    // Reopening the inbox straight away continues the same session.
    const tab3 = inboxTab(noor.token);
    await new Promise<void>((res) => tab3.on('connect', () => res()));
    await sleep(300);
    assert.deepEqual(await presence(), [true]);
    tab3.disconnect();
    await sleep(200);
  });

  test('refuses bad periods', async () => {
    const owner = await signupWorkspace(req, 'Ranges');
    const get = (query: string) => req('GET', `/v1/analytics/overview?${query}`, { token: owner.token });
    assert.equal((await get('from=2026-13-01&to=2026-13-02&tz=UTC')).status, 400);
    assert.equal((await get(`from=${today()}&to=2020-01-01&tz=UTC`)).status, 400);
    assert.equal((await get('from=2020-01-01&to=2022-01-01&tz=UTC')).status, 400);
    assert.equal((await get(`from=${today()}&to=${today()}&tz=Not/AZone`)).status, 400);
    assert.equal((await get('from=2999-01-01&to=2999-01-02&tz=UTC')).status, 400);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const r = await get(`from=${yesterday}&to=${today()}&tz=UTC`);
    assert.equal(r.status, 200);
    assert.equal(r.body.daily.length, 2);
  });
});
