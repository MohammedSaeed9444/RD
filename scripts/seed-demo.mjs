// Creates a demo workspace and app on a running API, and writes the
// settings the demo host app needs. Run once: npm run demo:seed
import { writeFileSync } from 'node:fs';

const API = process.env.API_URL ?? 'http://localhost:3000';
const email = process.env.DEMO_EMAIL ?? 'owner@demo.test';
const password = process.env.DEMO_PASSWORD ?? 'demo-password-123';

async function call(method, path, body, token) {
  const res = await fetch(API + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

let auth = await call('POST', '/v1/auth/signup', { email, name: 'Demo Owner', password, workspaceName: 'Demo Company' });
if (auth.status === 409) auth = await call('POST', '/v1/auth/login', { email, password });
if (auth.status >= 300) throw new Error(`Could not sign in: ${JSON.stringify(auth.data)}`);

const app = await call('POST', '/v1/apps', { name: 'Demo website', platform: 'web', allowedDomains: ['localhost:4000'] }, auth.data.token);
if (app.status !== 201) throw new Error(`Could not create app: ${JSON.stringify(app.data)}`);

const config = {
  apiUrl: API,
  widgetKey: app.data.app.widgetKey,
  keyId: app.data.signingKey.kid,
  signingSecret: app.data.signingKey.secret,
};
writeFileSync('examples/host-app/demo-config.json', JSON.stringify(config, null, 2));
console.log(`Demo ready.
  Agent inbox:   ${API}/inbox   (sign in as ${email} / ${password})
  Demo website:  run "npm run demo:host", then open http://localhost:4000`);
