// Someone in more than one workspace switches between them without signing in again,
// and sees conversations waiting for them in the other one.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Api, TestEnv, api, createWebApp, signupWorkspace, startTestEnv, widgetSession } from './helpers';

let env: TestEnv;
let req: Api;

before(async () => {
  env = await startTestEnv();
  req = api(env.url);
});
after(async () => env?.close());

describe('switching workspace', () => {
  test('a member of two workspaces switches, sees what waits in each, and cannot enter a third', async () => {
    const email = `leader-${randomUUID().slice(0, 8)}@example.com`;
    const password = 'leader long password';
    const first = (await req('POST', '/v1/auth/signup', { body: { email, name: 'Leader', password, workspaceName: 'First Co' } })).body;
    const second = await signupWorkspace(req, 'SecondCo');
    const stranger = await signupWorkspace(req, 'ThirdCo');

    // The leader joins the second company too, with the same account.
    const inv = await req('POST', '/v1/invitations', { token: second.token, body: { email, role: 'admin' } });
    const joined = await req('POST', '/v1/auth/accept-invite', { body: { token: inv.body.devToken, name: 'Leader', password } });
    assert.equal(joined.status, 200, JSON.stringify(joined.body));

    // A customer of the second company writes; the conversation goes to the leader.
    const app = await createWebApp(req, second.token);
    const s = await widgetSession(req, app.app.widgetKey);
    const conv = await req('POST', '/v1/widget/conversations', { token: s.body.sessionToken, body: { body: 'Good morning', clientMessageId: 'switch-0001' } });
    const convId = conv.body.conversation.id;
    const assigned = await req('POST', `/v1/conversations/${convId}/assign`, { token: second.token, body: { userId: first.user.id } });
    assert.equal(assigned.status, 200, JSON.stringify(assigned.body));

    // Signing in opens the first workspace, where the conversation is not visible...
    const login = (await req('POST', '/v1/auth/login', { body: { email, password } })).body;
    assert.equal(login.workspaceId, first.workspaceId);
    const inFirst = await req('GET', '/v1/conversations?view=all', { token: login.token });
    assert.ok(!JSON.stringify(inFirst.body).includes(convId));

    // ...but the switcher says it waits in the second.
    const list = (await req('GET', '/v1/me/workspaces', { token: login.token })).body;
    assert.deepEqual(list.map((w: any) => [w.name, w.current, w.openMine]).sort(), [['First Co', true, 0], ['SecondCo', false, 1]]);

    // Switching needs no password and opens the conversation.
    const switched = await req('POST', '/v1/auth/switch-workspace', { token: login.token, body: { workspaceId: second.workspaceId } });
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
    assert.deepEqual([switched.body.workspaceId, switched.body.role], [second.workspaceId, 'admin']);
    const inSecond = await req('GET', '/v1/conversations?view=mine', { token: switched.body.token });
    assert.ok(JSON.stringify(inSecond.body).includes(convId));
    const after = (await req('GET', '/v1/me/workspaces', { token: switched.body.token })).body;
    assert.equal(after.find((w: any) => w.current).name, 'SecondCo');

    // Signing in can go straight to the workspace used last.
    const back = (await req('POST', '/v1/auth/login', { body: { email, password, workspaceId: second.workspaceId } })).body;
    assert.equal(back.workspaceId, second.workspaceId);

    // A workspace they do not belong to stays closed, and a bad id is refused.
    const third = await req('POST', '/v1/auth/switch-workspace', { token: login.token, body: { workspaceId: stranger.workspaceId } });
    assert.deepEqual([third.status, third.body.error], [403, 'no_workspace']);
    assert.equal((await req('POST', '/v1/auth/switch-workspace', { token: login.token, body: { workspaceId: 'nope' } })).status, 400);
    assert.equal((await req('POST', '/v1/auth/switch-workspace', { body: { workspaceId: second.workspaceId } })).status, 401);

    // Removed from the second company: switching there stops working at once.
    await req('DELETE', `/v1/members/${first.user.id}`, { token: second.token });
    const gone = await req('POST', '/v1/auth/switch-workspace', { token: login.token, body: { workspaceId: second.workspaceId } });
    assert.deepEqual([gone.status, gone.body.error], [403, 'no_workspace']);
    const left = (await req('GET', '/v1/me/workspaces', { token: login.token })).body;
    assert.deepEqual(left.map((w: any) => w.name), ['First Co']);
  });
});
