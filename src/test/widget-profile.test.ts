// The website can name its signed-in user, so agents see a name instead of "Visitor".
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

describe('website profile', () => {
  test('a guest takes the name the website sends, and agents see it', async () => {
    const owner = await signupWorkspace(req, 'Profiles');
    const app = await createWebApp(req, owner.token);
    const s = await widgetSession(req, app.app.widgetKey, { profile: { name: 'سارة أحمد', email: 'sara@example.com', username: 'sara_a' } });
    assert.equal(s.status, 200, JSON.stringify(s.body));
    assert.equal(s.body.customer.kind, 'guest');
    assert.equal(s.body.customer.name, 'سارة أحمد');

    const c = await req('POST', '/v1/widget/conversations', { token: s.body.sessionToken, body: { body: 'مرحبا', clientMessageId: `p-${Date.now()}` } });
    const d = (await req('GET', `/v1/conversations/${c.body.conversation.id}`, { token: owner.token })).body;
    assert.equal(d.customer.name, 'سارة أحمد');
    assert.equal(d.customer.email, 'sara@example.com');
    assert.equal(d.customer.attributes.username, 'sara_a');

    // Coming back without a profile keeps the name; a new name replaces it.
    const again = await widgetSession(req, app.app.widgetKey, { guestToken: s.body.guestToken });
    assert.equal(again.body.customer.name, 'سارة أحمد');
    const renamed = await widgetSession(req, app.app.widgetKey, { guestToken: s.body.guestToken, profile: { name: 'Sara' } });
    assert.equal(renamed.body.customer.name, 'Sara');
  });

  test('a signed identity token wins over the website profile', async () => {
    const owner = await signupWorkspace(req, 'Profiles2');
    const app = await createWebApp(req, owner.token);
    const token = identityToken(app.signingKey, app.app.widgetKey, { sub: `u-${Date.now()}`, name: 'Verified Name' });
    const s = await widgetSession(req, app.app.widgetKey, { identityToken: token, profile: { name: 'Someone Else' } });
    assert.equal(s.body.customer.kind, 'identified');
    assert.equal(s.body.customer.name, 'Verified Name');
  });

  test('bad profile values are refused', async () => {
    const owner = await signupWorkspace(req, 'Profiles3');
    const app = await createWebApp(req, owner.token);
    const r = await widgetSession(req, app.app.widgetKey, { profile: { email: 'not-an-email' } });
    assert.equal(r.status, 400);
  });
});
