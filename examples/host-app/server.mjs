// A stand-in for a customer's own web app. It has its own (fake) login and
// one backend endpoint that signs identity tokens, exactly as the
// "Identity Token Flow" doc describes. Run: npm run demo:host
// To test another server (such as the live site), pass another config file:
// npm run demo:live uses live-config.json on port 4001. Without a
// signingSecret in the config, the widget runs as a guest only.
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import jwt from 'jsonwebtoken';

const cfg = JSON.parse(readFileSync(process.argv[2] ?? new URL('./demo-config.json', import.meta.url), 'utf8'));
const PORT = cfg.port ?? 4000;

// The host app's own users. In a real app these come from its database.
const USERS = {
  alice: { id: 'user-alice', name: 'Alice Martin', email: 'alice@demo.test', plan: 'pro' },
  bob: { id: 'user-bob', name: 'Bob Chen', email: 'bob@demo.test', plan: 'free' },
};

const currentUser = (req) => {
  const m = /(?:^|;\s*)demo_user=(\w+)/.exec(req.headers.cookie ?? '');
  return m ? USERS[m[1]] : null;
};

const page = (user) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Demo Company</title>
<style>body{font:16px system-ui;margin:40px;max-width:640px} a,button{margin-right:12px}</style></head>
<body>
  <h1>Demo Company</h1>
  <p>This page plays the part of a customer's website with the support widget embedded.</p>
  <p>${user ? `Signed in as <strong>${user.name}</strong>.` : 'Not signed in: the widget runs as a guest.'}</p>
  <p>
    <a href="/login?as=alice">Sign in as Alice</a>
    <a href="/login?as=bob">Sign in as Bob</a>
    <a href="/logout" id="logout">Sign out</a>
  </p>
  <script src="${cfg.apiUrl}/static/widget.js"></script>
  <script>
    Widget.init({
      widgetKey: ${JSON.stringify(cfg.widgetKey)},
      title: 'Demo Company support',
      getIdentityToken: async () => {
        const res = await fetch('/support/identity-token', { credentials: 'include' });
        return res.ok ? (await res.json()).token : null;
      },
    });
    document.getElementById('logout').addEventListener('click', async (e) => {
      e.preventDefault();
      await fetch('/logout');
      await Widget.logout();
      location.reload();
    });
  </script>
</body></html>`;

createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const user = currentUser(req);

  if (url.pathname === '/support/identity-token') {
    if (!user || !cfg.signingSecret) { res.writeHead(401).end(); return; }
    // The signing secret stays on this server; the browser only gets the token.
    const token = jwt.sign(
      { sub: user.id, name: user.name, email: user.email, attrs: { plan: user.plan }, jti: randomUUID() },
      cfg.signingSecret,
      { algorithm: 'HS256', keyid: cfg.keyId, audience: cfg.widgetKey, expiresIn: '5m' },
    );
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token }));
    return;
  }
  if (url.pathname === '/login' && USERS[url.searchParams.get('as')]) {
    res.writeHead(302, { 'set-cookie': `demo_user=${url.searchParams.get('as')}; Path=/; HttpOnly; SameSite=Lax`, location: '/' }).end();
    return;
  }
  if (url.pathname === '/logout') {
    res.writeHead(302, { 'set-cookie': 'demo_user=; Path=/; Max-Age=0', location: '/' }).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page(user));
}).listen(PORT, () => console.log(`Demo website on http://localhost:${PORT}`));
