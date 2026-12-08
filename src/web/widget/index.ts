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
  /**
   * The person signed in to the website, if any. Agents see this name instead of
   * "Visitor", marked as not verified. Call Widget.setUser() when it changes.
   */
  user?: WidgetUser | null;
}

/** id is the website's own user ID; it keeps each person's chats apart on a shared browser. */
export interface WidgetUser { id: string; name?: string; email?: string; username?: string }

interface Message { id: string; conversationId: string; senderType: string; body: string; createdAt: string; clientMessageId?: string | null; pending?: boolean; failed?: boolean }
interface Conversation { id: string; status: string; agentLastRead?: string | null; rated?: boolean }
interface WidgetConfig { online: boolean; greeting: string; awayMessage: string; csatEnabled: boolean }

const scriptOrigin = (() => {
  const src = (document.currentScript as HTMLScriptElement | null)?.src;
  return src ? new URL(src).origin : location.origin;
})();

let opts: InitOptions;
let api = '';
let session: { token: string; expiresAt: string; sub: string | null } | null = null;
// False until the customer's existing chat has loaded, so a quick first message joins it instead of starting another.
let loaded = false;
let socket: Socket | null = null;
let config: WidgetConfig | null = null;
let conversation: Conversation | null = null;
let messages: Message[] = [];
let agentTyping = false;
let agentTypingTimer: number | undefined;
let ratingState: 'hidden' | 'ask' | 'thanks' = 'hidden';
let refreshTimer: number | undefined;
let ui: ReturnType<typeof buildUi> | null = null;
/** Bumped by destroy(), so a start that is still retrying knows to give up. */
let generation = 0;

const guestKey = () => `spw_guest_${opts.widgetKey}${opts.user?.id ? `_${opts.user.id}` : ''}`;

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
  if (!conversation) loaded = false; // a session refresh keeps the chat it already has
  const identityToken = opts.getIdentityToken ? await opts.getIdentityToken().catch(() => null) : null;
  const guestToken = localStorage.getItem(guestKey()) ?? undefined;
  const res = await call<{ sessionToken: string; expiresAt: string; guestToken?: string; customer: { kind: string } }>(
    'POST', '/v1/widget/session', {
      widgetKey: opts.widgetKey, identityToken: identityToken ?? undefined, guestToken,
      // Shown to agents as contact properties.
      context: {
        locale: navigator.language,
        language: (navigator.language || '').split('-')[0] || undefined,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      profile: opts.user ? clean({ name: opts.user.name, email: opts.user.email, username: opts.user.username }) : undefined,
    });
  session = { token: res.sessionToken, expiresAt: res.expiresAt, sub: tokenSub(identityToken) };
  if (res.guestToken) localStorage.setItem(guestKey(), res.guestToken);
  // Once identified, the guest has been merged: its token is no longer needed.
  if (res.customer.kind === 'identified') localStorage.removeItem(guestKey());

  config = await call<WidgetConfig>('GET', '/v1/widget/config').catch(() => null);
  connect();
  await loadLatestConversation();
  loaded = true;
  scheduleRefresh();
}

function connect() {
  socket?.disconnect();
  socket = io(api, { path: '/rt', auth: { sessionToken: session!.token }, transports: ['websocket', 'polling'] });
  socket.on('message.created', (m: Message) => {
    if (!conversation) conversation = { id: m.conversationId, status: 'open' };
    if (m.conversationId !== conversation.id) return;
    if (m.senderType !== 'customer') setAgentTyping(false);
    upsert(m);
    if (m.senderType !== 'customer' && ui?.isOpen()) void markRead();
  });
  socket.on('conversation.updated', (c: Conversation) => {
    if (!conversation || c.id !== conversation.id) return;
    conversation.status = c.status;
    if (c.status === 'resolved' && config?.csatEnabled && !conversation.rated) ratingState = 'ask';
    if (c.status === 'open' || c.status === 'pending') ratingState = ratingState === 'thanks' ? 'thanks' : 'hidden';
    render();
  });
  socket.on('conversation.read', (r: { conversationId: string; by: string; at: string }) => {
    if (conversation && r.conversationId === conversation.id && r.by === 'agent') {
      conversation.agentLastRead = r.at;
      render();
    }
  });
  socket.on('typing', (t: { conversationId: string; who: string; typing: boolean }) => {
    if (conversation && t.conversationId === conversation.id && t.who === 'agent') setAgentTyping(t.typing);
  });
  // Catch up on anything missed while disconnected.
  socket.on('connect', () => { if (conversation) void fetchMessages(); });
}

function setAgentTyping(on: boolean) {
  agentTyping = on;
  window.clearTimeout(agentTypingTimer);
  if (on) agentTypingTimer = window.setTimeout(() => setAgentTyping(false), 6000);
  render();
}

async function loadLatestConversation() {
  const list = await call<Conversation[]>('GET', '/v1/widget/conversations');
  conversation = list.find((c) => c.status !== 'closed') ?? null;
  messages = [];
  ratingState = conversation?.status === 'resolved' && config?.csatEnabled && !conversation.rated ? 'ask' : 'hidden';
  if (conversation) await fetchMessages();
  render();
}

async function fetchMessages() {
  if (!conversation) return;
  const last = messages.filter((m) => !m.pending).at(-1)?.createdAt;
  const fresh = await call<Message[]>('GET', `/v1/widget/conversations/${conversation.id}/messages${last ? `?after=${encodeURIComponent(last)}` : ''}`);
  fresh.forEach(upsert);
}

async function markRead() {
  if (conversation) await call('POST', `/v1/widget/conversations/${conversation.id}/read`).catch(() => undefined);
}

function upsert(m: Message) {
  // The saved copy of a message replaces its "sending" placeholder, whichever arrives
  // first (the send response, the live event or a refresh), so it never shows twice.
  let i = messages.findIndex((x) => x.id === m.id);
  if (i < 0 && m.clientMessageId) i = messages.findIndex((x) => x.pending && x.id === m.clientMessageId);
  if (i >= 0) messages[i] = m;
  else messages.push(m);
  render();
}

// Typing: tell agents at most every 2 seconds, and stop after 3 idle seconds.
let lastTypingSent = 0;
let typingIdle: number | undefined;
function onUserTyping() {
  if (!socket || !conversation) return;
  const now = Date.now();
  if (now - lastTypingSent > 2000) {
    socket.emit('typing', { conversationId: conversation.id, typing: true });
    lastTypingSent = now;
  }
  window.clearTimeout(typingIdle);
  typingIdle = window.setTimeout(stopTyping, 3000);
}
function stopTyping() {
  window.clearTimeout(typingIdle);
  if (socket && conversation && lastTypingSent) socket.emit('typing', { conversationId: conversation.id, typing: false });
  lastTypingSent = 0;
}

async function send(text: string) {
  stopTyping();
  const clientMessageId = crypto.randomUUID();
  const temp: Message = { id: clientMessageId, conversationId: conversation?.id ?? '', senderType: 'customer', body: text, createdAt: new Date().toISOString(), pending: true };
  messages.push(temp);
  ratingState = 'hidden';
  render();
  try {
    const path = conversation && conversation.status !== 'closed' ? `/v1/widget/conversations/${conversation.id}/messages` : '/v1/widget/conversations';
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
    } else {
      conversation.status = res.conversation.status;
    }
    messages = messages.filter((m) => m.id !== clientMessageId);
    upsert(res.message);
  } catch (err: any) {
    if (err.code === 'session_invalid') {
      await restart();
      return;
    }
    temp.pending = false;
    temp.failed = true;
    render();
  }
}

async function rate(rating: number, comment: string) {
  if (!conversation) return;
  try {
    await call('POST', `/v1/widget/conversations/${conversation.id}/rating`, { rating, comment: comment || undefined });
    conversation.rated = true;
    ratingState = 'thanks';
  } catch (err: any) {
    ratingState = err.code === 'already_rated' ? 'thanks' : 'hidden';
  }
  render();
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
  if (wasIdentified && (!token || tokenSub(token) !== session?.sub)) return logout();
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
  ratingState = 'hidden';
  localStorage.removeItem(guestKey());
  window.clearTimeout(refreshTimer);
  render();
  await start();
}

/** Drops empty and over-long values so one bad field does not stop the chat from starting. */
function clean(p: Record<string, string | undefined>) {
  const limits: Record<string, number> = { name: 100, email: 254, username: 64 };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(p)) {
    const t = typeof v === 'string' ? v.trim() : '';
    if (t && t.length <= limits[k] && (k !== 'email' || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(t))) out[k] = t;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Tells the chat who is signed in to the website (or null after sign-out).
 * A different person gets their own chat history; the same person just updates their name.
 */
export async function setUser(user: WidgetUser | null) {
  if (!opts) return;
  const before = opts.user ?? null;
  const same = before?.id === user?.id;
  if (same && before?.name === user?.name && before?.email === user?.email && before?.username === user?.username) return;
  opts.user = user;
  socket?.disconnect();
  socket = null;
  session = null;
  if (!same) {
    conversation = null;
    messages = [];
    ratingState = 'hidden';
    render();
  }
  window.clearTimeout(refreshTimer);
  await startWithRetry();
}

/** Call after the host app's user logs in, to switch from guest to identified. */
export async function identify() {
  await start();
}

/**
 * Removes the chat from the page and forgets this page's session, so another
 * person signing in on the same device starts clean. init() may be called again.
 */
export function destroy() {
  generation++;
  stopTyping();
  socket?.disconnect();
  socket = null;
  session = null;
  config = null;
  conversation = null;
  messages = [];
  agentTyping = false;
  ratingState = 'hidden';
  window.clearTimeout(refreshTimer);
  window.clearTimeout(agentTypingTimer);
  document.getElementById('support-widget-root')?.remove();
  ui = null;
}

/** Opens the chat panel, for pages that are about support and should show the chat at once. */
export function open() {
  ui?.open();
}

export function init(options: InitOptions) {
  if (ui) return;
  opts = options;
  api = (options.apiUrl ?? scriptOrigin).replace(/\/$/, '');
  ui = buildUi();
  void startWithRetry();
}

/**
 * Starts the chat, retrying while the server is unreachable or busy, for example
 * while it wakes up or restarts after an update (up to about a minute and a half).
 * Errors that retrying cannot fix, such as a wrong widget key, are shown at once.
 */
async function startWithRetry() {
  const gen = generation;
  for (let attempt = 0; ; attempt++) {
    if (gen !== generation) return;
    try {
      await start();
      if (gen !== generation) { socket?.disconnect(); socket = null; session = null; return; }
      ui?.clearError();
      return;
    } catch (err: any) {
      if (gen !== generation) return;
      console.warn('[support widget] could not start:', err.code ?? err.message);
      const temporary = !err.status || err.status >= 500 || err.status === 408 || err.status === 429;
      if (!temporary || attempt >= 8) {
        ui?.setError('Chat is unavailable right now.');
        return;
      }
      ui?.setError('Connecting…');
      await new Promise((r) => setTimeout(r, Math.min(2000 * 2 ** attempt, 15_000)));
    }
  }
}

// ------------------------------------------------------------------ UI

function el(tag: string, cls?: string, text?: string) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text; // never innerHTML: message text is untrusted
  return e;
}

function buildUi() {
  const host = document.createElement('div');
  host.id = 'support-widget-root';
  document.body.appendChild(host);
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${STYLES}</style>
    <button class="launcher" aria-label="Open chat" aria-expanded="false">Chat</button>
    <section class="panel" role="dialog" aria-label="Support chat" hidden>
      <header>
        <div><div class="title" dir="auto"></div><div class="status" dir="auto"></div></div>
        <button class="close" aria-label="Close chat">×</button>
      </header>
      <div class="messages" role="log" aria-live="polite"></div>
      <div class="typing" aria-live="polite"></div>
      <div class="rating"></div>
      <p class="error" hidden></p>
      <form class="composer">
        <label class="sr-only" for="spw-input">Message</label>
        <textarea id="spw-input" rows="2" maxlength="10000" dir="auto" placeholder="Write a message"></textarea>
        <button type="submit">Send</button>
      </form>
    </section>`;
  const $ = <T extends Element>(s: string) => root.querySelector(s) as T;
  const launcher = $<HTMLButtonElement>('.launcher');
  const panel = $<HTMLElement>('.panel');
  const list = $<HTMLDivElement>('.messages');
  const typing = $<HTMLDivElement>('.typing');
  const ratingBox = $<HTMLDivElement>('.rating');
  const status = $<HTMLDivElement>('.status');
  const input = $<HTMLTextAreaElement>('textarea');
  const error = $<HTMLParagraphElement>('.error');
  $<HTMLDivElement>('.title').textContent = opts.title ?? 'Support';

  const toggle = (open: boolean) => {
    panel.hidden = !open;
    launcher.setAttribute('aria-expanded', String(open));
    if (open) {
      input.focus();
      void markRead();
    }
  };
  launcher.addEventListener('click', () => toggle(panel.hidden));
  $<HTMLButtonElement>('.close').addEventListener('click', () => { toggle(false); launcher.focus(); });
  panel.addEventListener('keydown', (e) => { if (e.key === 'Escape') { toggle(false); launcher.focus(); } });

  const submit = () => {
    const text = input.value.trim();
    if (!text || !session || !loaded) return;
    input.value = '';
    void send(text);
  };
  $<HTMLFormElement>('form').addEventListener('submit', (e) => { e.preventDefault(); submit(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
  input.addEventListener('input', onUserTyping);

  function renderRating() {
    ratingBox.replaceChildren();
    if (ratingState === 'thanks') {
      ratingBox.append(el('p', 'rating-thanks', 'Thanks for your feedback!'));
      return;
    }
    if (ratingState !== 'ask') return;
    let chosen = 0;
    const stars = el('div', 'stars');
    stars.setAttribute('role', 'radiogroup');
    stars.setAttribute('aria-label', 'Rate this conversation from 1 to 5');
    const comment = el('textarea', 'rating-comment') as HTMLTextAreaElement;
    comment.placeholder = 'Anything to add? (optional)';
    comment.maxLength = 2000;
    comment.setAttribute('aria-label', 'Comment');
    const submitBtn = el('button', 'rating-submit', 'Send rating') as HTMLButtonElement;
    submitBtn.disabled = true;
    for (let n = 1; n <= 5; n++) {
      const b = el('button', 'star', '★') as HTMLButtonElement;
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-label', `${n} out of 5`);
      b.setAttribute('aria-checked', 'false');
      b.addEventListener('click', () => {
        chosen = n;
        submitBtn.disabled = false;
        stars.querySelectorAll('.star').forEach((s, i) => {
          s.classList.toggle('on', i < n);
          s.setAttribute('aria-checked', String(i + 1 === n));
        });
      });
      stars.append(b);
    }
    submitBtn.addEventListener('click', () => void rate(chosen, comment.value.trim()));
    ratingBox.append(el('p', 'rating-q', 'How did we do?'), stars, comment, submitBtn);
  }

  return {
    isOpen: () => !panel.hidden,
    open: () => toggle(true),
    render() {
      status.textContent = !config ? '' : config.online ? 'We are online' : 'We are away. Leave a message.';
      list.replaceChildren();
      if (!messages.length) { const p = el('p', 'empty', config?.greeting ?? 'Hi! How can we help?'); p.dir = 'auto'; list.append(p); }
      const lastMine = [...messages].reverse().find((m) => m.senderType === 'customer' && !m.pending && !m.failed);
      for (const m of messages) {
        const kind = m.senderType === 'customer' ? 'mine' : m.senderType === 'system' ? 'system' : 'theirs';
        const div = el('div', `msg ${kind}${m.pending ? ' pending' : ''}${m.failed ? ' failed' : ''}`, m.body);
        div.dir = 'auto'; // Arabic and other right-to-left text reads correctly
        list.append(div);
        if (m.failed) list.append(el('div', 'meta', 'Not sent. Check your connection and try again.'));
        if (m === lastMine && conversation?.agentLastRead && conversation.agentLastRead >= m.createdAt) list.append(el('div', 'meta seen', 'Seen'));
      }
      typing.textContent = agentTyping ? 'Support is typing…' : '';
      renderRating();
      list.scrollTop = list.scrollHeight;
    },
    setError(text: string) {
      error.textContent = text;
      error.hidden = false;
    },
    clearError() {
      error.textContent = '';
      error.hidden = true;
    },
  };
}

function render() {
  ui?.render();
}
