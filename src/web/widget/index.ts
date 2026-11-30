// Embeddable chat widget. Loaded on the host site with:
//   <script src="https://API/static/widget.js"></script>
//   <script>Widget.init({ widgetKey: 'wk_...', getIdentityToken: async () => ... })</script>
import { io, Socket } from 'socket.io-client';
import { STYLES } from './styles';

export interface InitOptions {
  widgetKey: string;
  /** Base URL of the API. Defaults to the origin this script was loaded from. */
  apiUrl?: string;
  /** Returns a JWT signed by the host's backend, or null when nobody is logged in. */
  getIdentityToken?: () => Promise<string | null>;
  title?: string;
  greeting?: string;
}

interface Message { id: string; conversationId: string; senderType: string; body: string; createdAt: string; pending?: boolean }
interface Conversation { id: string; status: string }

const scriptOrigin = (() => {
  const src = (document.currentScript as HTMLScriptElement | null)?.src;
  return src ? new URL(src).origin : location.origin;
})();

let opts: InitOptions;
let api = '';
let session: { token: string; expiresAt: string; sub: string | null } | null = null;
let socket: Socket | null = null;
let conversation: Conversation | null = null;
let messages: Message[] = [];
let refreshTimer: number | undefined;
let ui: ReturnType<typeof buildUi> | null = null;

const guestKey = () => `spw_guest_${opts.widgetKey}`;

function tokenSub(jwt: string | null): string | null {
  if (!jwt) return null;
  try {
    const payload = JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(session ? { authorization: `Bearer ${session.token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error ?? `http_${res.status}`), { status: res.status, code: data.error });
  return data as T;
}

/** Starts (or restarts) a session: asks the host for an identity token, then our API. */
async function start() {
  const identityToken = opts.getIdentityToken ? await opts.getIdentityToken().catch(() => null) : null;
  const guestToken = localStorage.getItem(guestKey()) ?? undefined;
  const res = await call<{ sessionToken: string; expiresAt: string; guestToken?: string; customer: { kind: string } }>(
    'POST', '/v1/widget/session', { widgetKey: opts.widgetKey, identityToken: identityToken ?? undefined, guestToken });
  session = { token: res.sessionToken, expiresAt: res.expiresAt, sub: tokenSub(identityToken) };
  if (res.guestToken) localStorage.setItem(guestKey(), res.guestToken);
  // Once identified, the guest has been merged: its token is no longer needed.
  if (res.customer.kind === 'identified') localStorage.removeItem(guestKey());

  connect();
  await loadLatestConversation();
  scheduleRefresh();
}

function connect() {
  socket?.disconnect();
  socket = io(api, { path: '/rt', auth: { sessionToken: session!.token }, transports: ['websocket', 'polling'] });
  socket.on('message.created', (m: Message) => {
    if (!conversation) conversation = { id: m.conversationId, status: 'open' };
    if (m.conversationId !== conversation.id) return;
    upsert(m);
  });
  socket.on('conversation.updated', (c: Conversation) => {
    if (conversation && c.id === conversation.id) conversation.status = c.status;
  });
  // Catch up on anything missed while disconnected.
  socket.on('connect', () => { if (conversation) void fetchMessages(); });
}

async function loadLatestConversation() {
  const list = await call<Conversation[]>('GET', '/v1/widget/conversations');
  conversation = list.find((c) => c.status !== 'closed') ?? null;
  messages = [];
  if (conversation) await fetchMessages();
  render();
}

async function fetchMessages() {
  if (!conversation) return;
  const last = messages.filter((m) => !m.pending).at(-1)?.createdAt;
  const fresh = await call<Message[]>('GET', `/v1/widget/conversations/${conversation.id}/messages${last ? `?after=${encodeURIComponent(last)}` : ''}`);
  fresh.forEach(upsert);
}

function upsert(m: Message) {
  const i = messages.findIndex((x) => x.id === m.id);
  if (i >= 0) messages[i] = m;
  else messages.push(m);
  render();
}

async function send(text: string) {
  const clientMessageId = crypto.randomUUID();
  const temp: Message = { id: clientMessageId, conversationId: conversation?.id ?? '', senderType: 'customer', body: text, createdAt: new Date().toISOString(), pending: true };
  messages.push(temp);
  render();
  try {
    const path = conversation ? `/v1/widget/conversations/${conversation.id}/messages` : '/v1/widget/conversations';
    // Retries reuse clientMessageId, so the server never stores the message twice.
    let res: { conversation: Conversation; message: Message } | undefined;
    for (let attempt = 0; attempt < 3 && !res; attempt++) {
      try {
        res = await call('POST', path, { body: text, clientMessageId });
      } catch (err: any) {
        if (err.status && err.status < 500) throw err;
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
    if (!res) throw new Error('send_failed');
    if (!conversation || conversation.id !== res.conversation.id) {
      conversation = res.conversation;
      messages = messages.filter((m) => m.pending);
      await fetchMessages();
    }
    messages = messages.filter((m) => m.id !== clientMessageId);
    upsert(res.message);
  } catch (err: any) {
    if (err.code === 'session_invalid') {
      await restart();
      return;
    }
    temp.body = `${text}  (not sent)`;
    render();
  }
}

function scheduleRefresh() {
  window.clearTimeout(refreshTimer);
  const ms = new Date(session!.expiresAt).getTime() - Date.now() - 60 * 60 * 1000;
  refreshTimer = window.setTimeout(() => void refresh(), Math.max(ms, 60_000));
}

/** An hour before expiry: get a fresh identity token. No token means the host user logged out. */
async function refresh() {
  const wasIdentified = !!session?.sub;
  const token = opts.getIdentityToken ? await opts.getIdentityToken().catch(() => null) : null;
  if (wasIdentified && !token) return logout();
  if (wasIdentified && tokenSub(token) !== session?.sub) {
    await logout();
    return;
  }
  await start();
}

async function restart() {
  session = null;
  await start();
}

/** Call when the host app's user logs out. Ends the session and forgets the guest. */
export async function logout() {
  try {
    if (session) await call('POST', '/v1/widget/logout');
  } catch { /* already invalid */ }
  socket?.disconnect();
  socket = null;
  session = null;
  conversation = null;
  messages = [];
  localStorage.removeItem(guestKey());
  window.clearTimeout(refreshTimer);
  render();
  await start();
}

/** Call after the host app's user logs in, to switch from guest to identified. */
export async function identify() {
  await start();
}

export function init(options: InitOptions) {
  if (ui) return;
  opts = options;
  api = (options.apiUrl ?? scriptOrigin).replace(/\/$/, '');
  ui = buildUi();
  start().catch((err) => {
    console.warn('[support widget] could not start:', err.code ?? err.message);
    ui?.setError('Chat is unavailable right now.');
  });
}

// ------------------------------------------------------------------ UI

function buildUi() {
  const host = document.createElement('div');
  host.id = 'support-widget-root';
  document.body.appendChild(host);
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${STYLES}</style>
    <button class="launcher" aria-label="Open chat" aria-expanded="false">Chat</button>
    <section class="panel" role="dialog" aria-label="Support chat" hidden>
      <header><span class="title"></span><button class="close" aria-label="Close chat">×</button></header>
      <div class="messages" role="log" aria-live="polite"></div>
      <p class="error" hidden></p>
      <form class="composer">
        <label class="sr-only" for="spw-input">Message</label>
        <textarea id="spw-input" rows="2" maxlength="10000" placeholder="Write a message"></textarea>
        <button type="submit">Send</button>
      </form>
    </section>`;
  const $ = <T extends Element>(s: string) => root.querySelector(s) as T;
  const launcher = $<HTMLButtonElement>('.launcher');
  const panel = $<HTMLElement>('.panel');
  const list = $<HTMLDivElement>('.messages');
  const input = $<HTMLTextAreaElement>('textarea');
  const error = $<HTMLParagraphElement>('.error');
  $<HTMLSpanElement>('.title').textContent = opts.title ?? 'Support';

  const toggle = (open: boolean) => {
    panel.hidden = !open;
    launcher.setAttribute('aria-expanded', String(open));
    if (open) input.focus();
  };
  launcher.addEventListener('click', () => toggle(panel.hidden));
  $<HTMLButtonElement>('.close').addEventListener('click', () => { toggle(false); launcher.focus(); });
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') { toggle(false); launcher.focus(); } });

  const submit = () => {
    const text = input.value.trim();
    if (!text || !session) return;
    input.value = '';
    void send(text);
  };
  $<HTMLFormElement>('form').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });

  return {
    renderMessages() {
      list.replaceChildren();
      if (!messages.length) {
        const p = document.createElement('p');
        p.className = 'empty';
        p.textContent = opts.greeting ?? 'Hi! How can we help?';
        list.appendChild(p);
      }
      for (const m of messages) {
        const div = document.createElement('div');
        div.className = `msg ${m.senderType === 'customer' ? 'mine' : 'theirs'}${m.pending ? ' pending' : ''}`;
        div.textContent = m.body; // never innerHTML: message text is untrusted
        list.appendChild(div);
      }
      list.scrollTop = list.scrollHeight;
    },
    setError(text: string) {
      error.textContent = text;
      error.hidden = false;
    },
  };
}

function render() {
  ui?.renderMessages();
}
