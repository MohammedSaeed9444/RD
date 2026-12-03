// The team leader's dashboard report.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Api, TestEnv, api, createWebApp, identityToken, signupWorkspace, startTestEnv, widgetSession } from './helpers';

let env: TestEnv;
let req: Api;

before(async () => {
  env = await startTestEnv();
  req = api(env.url);
});
after(async () => env?.close());

describe('dashboard', () => {
  test('admins see the team, the period, reasons, agents and what needs attention', async () => {
    const owner = await signupWorkspace(req, 'Dash');
    await req('PATCH', '/v1/workspace', { token: owner.token, body: { autoAssign: false } });
    const app = await createWebApp(req, owner.token);
    const inv = await req('POST', '/v1/invitations', { token: owner.token, body: { email: `dash-agent-${Date.now()}@example.com`, role: 'agent' } });
    const agent = (await req('POST', '/v1/auth/accept-invite', { body: { token: inv.body.devToken, name: 'Sara', password: 'a long enough password' } })).body;

    const chat = async (sub: string) => {
      const s = await widgetSession(req, app.app.widgetKey, { identityToken: identityToken(app.signingKey, app.app.widgetKey, { sub }) });
      const r = await req('POST', '/v1/widget/conversations', { token: s.body.sessionToken, body: { body: 'help please', clientMessageId: `m-${sub}` } });
      return { id: r.body.conversation.id as string, session: s.body.sessionToken as string };
    };
    const a = await chat(`dash-a-${Date.now()}`);
    await chat(`dash-b-${Date.now()}`); // left waiting, unassigned

    await req('POST', `/v1/conversations/${a.id}/assign`, { token: owner.token, body: { userId: agent.user.id } });
    await req('POST', `/v1/conversations/${a.id}/messages`, { token: agent.token, body: { body: 'On it' } });
    const reasonId = (await req('GET', '/v1/contact-reasons', { token: owner.token })).body[0].id;
    await req('POST', `/v1/conversations/${a.id}/status`, { token: agent.token, body: { to: 'resolved', reasonId } });
    await req('POST', `/v1/widget/conversations/${a.id}/rating`, { token: a.session, body: { rating: 2, comment: 'slow' } });

    const denied = await req('GET', '/v1/reports/dashboard', { token: agent.token });
    assert.equal(denied.status, 403);
    assert.equal((await req('GET', '/v1/reports/dashboard?days=5', { token: owner.token })).status, 400);

    const d = (await req('GET', '/v1/reports/dashboard?days=7', { token: owner.token })).body;
    assert.equal(d.now.open, 1);
    assert.equal(d.now.unassigned, 1);
    assert.equal(d.now.awaitingReply, 1);
    assert.equal(d.now.team.length, 2);

    assert.equal(d.current.newConversations, 2);
    assert.equal(d.current.resolved, 1);
    assert.equal(typeof d.current.firstResponseSeconds, 'number');
    assert.equal(d.current.ratings, 1);
    assert.equal(d.current.satisfiedPercent, 0);
    assert.equal(d.previous.newConversations, 0);

    const used = d.reasons.find((r: any) => r.id === reasonId);
    assert.equal(used.count, 1);

    const sara = d.agents.find((x: any) => x.id === agent.user.id);
    assert.deepEqual([sara.handled, sara.resolved, sara.ratings, sara.openNow], [1, 1, 1, 0]);

    assert.equal(d.attention.lowRatings.length, 1);
    assert.equal(d.attention.lowRatings[0].conversationId, a.id);
    // The waiting chat is younger than the attention threshold, so it is not listed yet.
    assert.equal(d.attention.unassigned.length, 0);
  });
});
