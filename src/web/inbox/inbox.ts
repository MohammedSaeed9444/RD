// Agent inbox: conversations, tickets and workspace settings. Plain DOM, no framework.
import { io, Socket } from 'socket.io-client';

type Props = Record<string, any>;
type Child = Node | string | null | undefined | false;

/** Creates an element. Text is always set as text, never parsed as HTML. */
function h(tag: string, props: Props = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k in el && k !== 'list') (el as any)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

const app = document.getElementById('app')!;
let auth: { token: string; userId: string; role: string; name?: string } | null = JSON.parse(localStorage.getItem('inbox_auth') ?? 'null');
let socket: Socket | null = null;
let view: 'conversations' | 'tickets' | 'dashboard' | 'settings' = 'conversations';
let ticketFilter = '';
let selectedConv: string | null = null;
let selectedTicket: string | null = null;
// A link like /inbox#ticket=<id> opens straight on that ticket (used to open tickets in a new tab).
const ticketLink = (id: string) => `/inbox#ticket=${id}`;
{
  const m = /^#ticket=([0-9a-f-]{36})$/i.exec(location.hash);
  if (m) { view = 'tickets'; selectedTicket = m[1]; }
}
let members: Array<{ id: string; name: string; email: string; role: string; is_available: boolean }> = [];
let labels: Array<{ id: string; name: string; color: string }> = [];
let reasons: Array<{ id: string; name: string; usedLast30Days: number }> = [];
let groups: Array<{ id: string; name: string; memberIds: string[]; appIds: string[] }> = [];
let replies: Array<{ id: string; title: string; shortcut: string; body: string; createdBy: string }> = [];
/** Workspace settings; agents read agentAnalyticsEnabled from it. */
let wsSettings: any = null;
/** Unsent reply text per conversation, so live updates never wipe a draft. */
const drafts = new Map<string, string>();
/** Messages on their way to the server, per conversation: shown at once, replaced by the saved copy. */
const sending = new Map<string, Array<{ key: string; body: string; isInternal: boolean; at: string }>>();
/** Who is typing in which conversation: conversationId -> text. */
const typingNow = new Map<string, { text: string; until: number }>();
let typingEl: HTMLElement | null = null;

async function call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && auth) { signOut(); throw new Error('Signed out'); }
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString() : '');
const memberName = (id?: string | null) => (id ? members.find((m) => m.id === id)?.name ?? 'Someone' : 'Unassigned');
const badge = (s: string) => h('span', { class: `badge ${s}` }, s.replace('_', ' '));

function setAuth(res: { token: string; user: { id: string; name?: string }; role: string }) {
  auth = { token: res.token, userId: res.user.id, role: res.role, name: res.user.name };
  localStorage.setItem('inbox_auth', JSON.stringify(auth));
  location.hash = '';
  void boot();
}

function signOut() {
  auth = null;
  localStorage.removeItem('inbox_auth');
  socket?.disconnect();
  renderAuth('login');
}

// ------------------------------------------------------------------ sign in

function renderAuth(mode: 'login' | 'signup' | 'invite', note?: string) {
  const err = h('p', { class: 'error', hidden: true });
  const fail = (e: Error) => { err.textContent = e.message.replace(/_/g, ' '); err.hidden = false; };
  const field = (name: string, label: string, type = 'text') =>
    h('label', { class: 'stack' }, label, h('input', { name, type, required: true, autocomplete: type === 'password' ? 'current-password' : name }));
  const inviteToken = new URLSearchParams(location.hash.slice(1)).get('invite');

  const form = h('form', {
    onsubmit: (e: Event) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target as HTMLFormElement)) as Record<string, string>;
      const req = mode === 'login' ? call('POST', '/v1/auth/login', d)
        : mode === 'signup' ? call('POST', '/v1/auth/signup', d)
        : call('POST', '/v1/auth/accept-invite', { ...d, token: inviteToken });
      req.then(setAuth).catch(fail);
    },
  },
  mode !== 'login' ? field('name', 'Your name') : null,
  mode !== 'invite' ? field('email', 'Email', 'email') : null,
  field('password', mode === 'login' ? 'Password' : 'Password (10+ characters)', 'password'),
  mode === 'signup' ? field('workspaceName', 'Company or team name') : null,
  err,
  h('button', { class: 'primary', type: 'submit' }, mode === 'login' ? 'Sign in' : mode === 'signup' ? 'Create workspace' : 'Join workspace'));

  app.replaceChildren(h('main', { class: 'auth' },
    h('h1', {}, mode === 'login' ? 'Sign in' : mode === 'signup' ? 'Create your workspace' : 'Join your team'),
    note ? h('p', { class: 'notice' }, note) : null,
    form,
    mode !== 'invite' ? h('p', { class: 'switch' },
      h('a', { href: '#', onclick: (e: Event) => { e.preventDefault(); renderAuth(mode === 'login' ? 'signup' : 'login'); } },
        mode === 'login' ? 'New here? Create a workspace' : 'Have an account? Sign in')) : null));
}

// ------------------------------------------------------------------ shell

async function boot() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (params.get('verify')) {
    await call('POST', '/v1/auth/verify-email', { token: params.get('verify') }).catch(() => undefined);
    location.hash = '';
    if (!auth) return renderAuth('login', 'Email verified. Sign in to continue.');
  }
  if (params.get('invite')) return renderAuth('invite');
  if (!auth) return renderAuth('login');

  await loadLookups();
  connectSocket();
  render();
}

async function loadLookups() {
  // The role can change after sign-in; the server is the source of truth.
  const me = await call<{ role: string }>('GET', '/v1/me');
  if (auth && me.role !== auth.role) {
    auth.role = me.role;
    localStorage.setItem('inbox_auth', JSON.stringify(auth));
  }
  [members, labels, replies, reasons, wsSettings, groups] = await Promise.all([
    call('GET', '/v1/members').catch(() => []),
    call('GET', '/v1/labels').catch(() => []),
    call('GET', '/v1/canned-responses').catch(() => []),
    call('GET', '/v1/contact-reasons').catch(() => []),
    call('GET', '/v1/workspace').catch(() => null),
    call('GET', '/v1/groups').catch(() => []),
  ]);
}

function connectSocket() {
  socket?.disconnect();
  socket = io({ path: '/rt', auth: { agentToken: auth!.token } });
  let pending: number | undefined;
  const refresh = () => { window.clearTimeout(pending); pending = window.setTimeout(render, 150); };
  socket.on('message.created', (m: { conversationId: string; senderType: string }) => {
    if (m.senderType === 'customer') typingNow.delete(m.conversationId);
    refresh();
  });
  socket.on('conversation.updated', refresh);
  socket.on('conversation.labels', refresh);
  socket.on('conversation.read', refresh);
  socket.on('csat.created', refresh);
  socket.on('ticket.updated', refresh);
  socket.on('notification', (n: { kind: string }) => { if (n.kind === 'customer_replied' || n.kind === 'assigned') refresh(); });
  // Typing updates only the indicator line, never the whole page.
  socket.on('typing', (t: { conversationId: string; who: string; userId?: string; typing: boolean }) => {
    if (!t.typing) typingNow.delete(t.conversationId);
    else typingNow.set(t.conversationId, {
      text: t.who === 'customer' ? 'Customer is typing…' : `${memberName(t.userId)} is also replying…`,
      until: Date.now() + 6000,
    });
    showTyping();
    window.setTimeout(showTyping, 6100);
  });
}

function showTyping() {
  if (!typingEl || !selectedConv) return;
  const t = typingNow.get(selectedConv);
  typingEl.textContent = t && t.until > Date.now() ? t.text : '';
}

/** Fills {{customer.name}}, {{customer.email}} and {{agent.name}} in a saved reply. */
function fillReply(body: string, customer: { name?: string | null; email?: string | null }) {
  const me = members.find((m) => m.id === auth!.userId);
  return body
    .replace(/\{\{\s*customer\.name\s*\}\}/g, customer.name ?? 'there')
    .replace(/\{\{\s*customer\.email\s*\}\}/g, customer.email ?? '')
    .replace(/\{\{\s*agent\.name\s*\}\}/g, me?.name ?? '');
}

const labelChip = (l: { name: string; color: string }, onRemove?: () => void) =>
  h('span', { class: `label ${l.color}` }, l.name,
    onRemove ? h('button', { class: 'chip-x', 'aria-label': `Remove label ${l.name}`, onclick: onRemove }, '×') : null);

const stars = (n: number) => h('span', { class: 'stars', 'aria-label': `Rated ${n} out of 5` }, '★'.repeat(n) + '☆'.repeat(5 - n));

// ------------------------------------------------------------------ shell

type InboxView = 'mine' | 'unassigned' | 'open' | 'pending' | 'resolved' | 'closed' | 'everything';
const VIEWS: Array<[InboxView, string]> = [
  ['mine', 'My open conversations'], ['unassigned', 'Unassigned'], ['open', 'All open'],
  ['pending', 'Waiting on customer'], ['resolved', 'Resolved'], ['closed', 'Closed'], ['everything', 'All conversations'],
];
let inboxView: InboxView = 'mine';
let sortBy: 'recent' | 'waiting' = 'recent';
let apps: Array<{ id: string; name: string }> = [];
let counts: { mine: number; unassigned: number; all: number } = { mine: 0, unassigned: 0, all: 0 };
let composeMode: 'reply' | 'note' = 'reply';
let editingContact = false;

const PALETTE = ['#8250df', '#1f883d', '#bf8700', '#cf222e', '#0969da', '#bc4c00', '#1b7c83'];
function avatar(name: string | null | undefined, size: 'sm' | 'md' | 'lg' = 'md') {
  const n = (name ?? '?').trim() || '?';
  let hash = 0;
  for (const ch of n) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  const initial = [...n][0].toUpperCase();
  return h('span', { class: `avatar ${size}`, style: `--c:${PALETTE[hash % PALETTE.length]}`, 'aria-hidden': 'true' }, initial);
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
function ago(iso?: string | null) {
  if (!iso) return '';
  const s = (new Date(iso).getTime() - Date.now()) / 1000;
  if (Math.abs(s) < 45) return 'now';
  const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [['minute', 60], ['hour', 3600], ['day', 86400], ['week', 604800]];
  let unit: Intl.RelativeTimeFormatUnit = 'minute';
  let div = 60;
  for (const [u, d] of steps) if (Math.abs(s) >= d) { unit = u; div = d; }
  return rtf.format(Math.round(s / div), unit);
}
/** Short age for the inbox list: 3s, 5m, 2h, 4d, then the date. */
function shortAgo(iso?: string | null) {
  if (!iso) return '';
  const s = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
// List times tick on their own, so "3s" does not sit still until the next refresh.
setInterval(() => {
  document.querySelectorAll<HTMLElement>('[data-at]').forEach((el) => { el.textContent = shortAgo(el.dataset.at); });
}, 1000);
const clock = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
const customerName = (c: { name?: string | null; kind?: string }) => c.name ?? (c.kind === 'guest' ? 'Visitor' : 'Customer');

// Line icons for the rail. Fixed strings written here, never user content.
const ICONS = {
  logo: '<path d="M5 5h14v10H9l-4 4z"/>',
  inbox: '<path d="M3 13h5l1.5 3h5L16 13h5"/><path d="M5.5 5h13L21 13v6H3v-6z"/>',
  dashboard: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  tickets: '<path d="M4 6h16v4a2 2 0 0 0 0 4v4H4v-4a2 2 0 0 0 0-4z"/><path d="M14 7v2M14 11v2M14 15v2"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/>',
  system: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
  logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5M21 12H9"/>',
};
function icon(name: keyof typeof ICONS, fill = false) {
  const el = h('span', { 'aria-hidden': 'true' });
  el.innerHTML = `<svg class="ico" viewBox="0 0 24 24" fill="${fill ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
  return el;
}

// ------------------------------------------------------------------ theme
// "system" follows the computer's light or dark setting; the choice is kept in this browser.
type ThemeChoice = 'system' | 'light' | 'dark';
const THEME_KEY = 'inbox_theme';
const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
let themeChoice: ThemeChoice = (['light', 'dark'].includes(localStorage.getItem(THEME_KEY) ?? '') ? localStorage.getItem(THEME_KEY) : 'system') as ThemeChoice;
function applyTheme() {
  const dark = themeChoice === 'dark' || (themeChoice === 'system' && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}
darkQuery.addEventListener('change', () => { if (themeChoice === 'system') applyTheme(); });
applyTheme();
function cycleTheme() {
  themeChoice = themeChoice === 'system' ? 'light' : themeChoice === 'light' ? 'dark' : 'system';
  if (themeChoice === 'system') localStorage.removeItem(THEME_KEY); else localStorage.setItem(THEME_KEY, themeChoice);
  applyTheme();
  render();
}
function themeButton() {
  const label = { system: 'Theme: match my computer', light: 'Theme: light', dark: 'Theme: dark' }[themeChoice];
  return h('button', { class: 'nav theme-btn', title: `${label} (click to change)`, 'aria-label': label, onclick: cycleTheme },
    icon(themeChoice === 'system' ? 'system' : themeChoice === 'light' ? 'sun' : 'moon'));
}

function sidebar() {
  const me = members.find((m) => m.id === auth!.userId);
  const nav = (id: typeof view, label: string, ico: keyof typeof ICONS) =>
    h('button', { class: 'nav', title: label, 'aria-label': label, 'aria-current': view === id ? 'page' : undefined, onclick: () => { view = id; if (location.hash) history.replaceState(null, '', location.pathname); render(); } }, icon(ico));
  return h('nav', { class: 'sidebar', 'aria-label': 'Main' },
    h('div', { class: 'logo', 'aria-hidden': 'true' }, icon('logo', true)),
    nav('conversations', 'Inbox', 'inbox'),
    nav('tickets', 'Tickets', 'tickets'),
    auth!.role !== 'agent' ? nav('dashboard', 'Analytics', 'dashboard')
      : wsSettings?.agentAnalyticsEnabled ? nav('dashboard', 'My performance', 'dashboard') : null,
    auth!.role !== 'agent' ? nav('settings', 'Settings', 'settings') : null,
    h('div', { class: 'grow' }),
    themeButton(),
    h('button', { class: 'nav logout-btn', title: 'Log out', 'aria-label': 'Log out', onclick: signOut }, icon('logout')),
    h('div', { class: 'side-me', title: me?.name ?? '' }, avatar(me?.name, 'sm')));
}

function header(title: string) {
  const me = members.find((m) => m.id === auth!.userId);
  const available = h('input', {
    type: 'checkbox', role: 'switch', class: 'switch', checked: !!me?.is_available,
    onchange: async (e: Event) => {
      await call('POST', '/v1/me/availability', { available: (e.target as HTMLInputElement).checked });
      members = await call('GET', '/v1/members');
      render();
    },
  });
  return h('header', { class: 'appbar' },
    h('h1', {}, title),
    h('label', { class: `presence${me?.is_available ? ' on' : ''}`, title: me?.is_available ? 'You are receiving new conversations' : 'You will not be assigned new conversations' },
      h('span', { class: 'dot', 'aria-hidden': 'true' }), me?.is_available ? 'Available' : 'Away', available),
    h('span', { class: 'who-am-i' }, me?.name ?? ''));
}

async function render() {
  if (!auth) return;
  let main: HTMLElement;
  // Remember focus and caret in the reply box across the redraw.
  const active = document.activeElement as HTMLTextAreaElement | null;
  const caret = active?.id === 'reply' ? active.selectionStart : null;
  const scroller = document.querySelector('.thread');
  const atBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  try {
    main = view === 'conversations' ? await conversationsView() : view === 'tickets' ? await ticketsView()
      : view === 'dashboard' ? await dashboardView() : await settingsView();
  } catch (e) {
    main = h('p', { class: 'error' }, (e as Error).message);
  }
  const title = view === 'conversations' ? 'Team Inbox' : view === 'tickets' ? 'Tickets' : view === 'dashboard' ? (auth.role === 'agent' ? 'My performance' : 'Analytics') : 'Settings';
  app.replaceChildren(sidebar(), h('div', { class: 'main' }, header(title), main));
  const thread = document.querySelector('.thread');
  if (thread && atBottom) thread.scrollTop = thread.scrollHeight;
  if (caret !== null) {
    const box = document.getElementById('reply') as HTMLTextAreaElement | null;
    if (box) {
      box.focus();
      box.setSelectionRange(caret, caret);
    }
  }
}

// ------------------------------------------------------------------ conversation list

function viewParams(): URLSearchParams {
  const p = new URLSearchParams();
  const status = { mine: 'open', unassigned: 'open', open: 'open', pending: 'pending', resolved: 'resolved', closed: 'closed', everything: '' }[inboxView];
  if (status) p.set('status', status);
  if (inboxView === 'mine') p.set('assignee', 'me');
  if (inboxView === 'unassigned') p.set('assignee', 'unassigned');
  p.set('sort', sortBy);
  return p;
}

const REPLY_DOTS: Record<string, string> = {
  unanswered: 'Not answered yet',
  awaiting_reply: 'Customer wrote again after your reply',
};

/** Red: the team has not answered yet. Bright green: answered, but the customer has written since. */
function replyDot(state: string | null | undefined) {
  if (!state || !REPLY_DOTS[state]) return null;
  return h('span', { class: `reply-dot ${state}`, title: REPLY_DOTS[state], role: 'img', 'aria-label': REPLY_DOTS[state] });
}

const isDriverApp = (appName: string | null | undefined) => /captain|driver|كابتن|سائق/i.test(appName ?? '');
const groupName = (id: string | null | undefined) => groups.find((g) => g.id === id)?.name ?? null;

/** Driver (teal) or Customer (gray), from the chat's app; the group shows on hover. */
function userTypeTag(appName: string | null | undefined, groupId?: string | null) {
  const driver = isDriverApp(appName);
  const group = groupName(groupId);
  return h('span', { class: `user-tag ${driver ? 'driver' : 'customer'}`, title: group ? `${group} · ${appName ?? ''}` : appName ?? undefined, dir: 'auto' },
    driver ? 'Driver' : 'Customer');
}

async function conversationsView() {
  // The open conversation loads at the same time as the list, not after it.
  const openId = selectedConv;
  const detailData = openId ? call('GET', `/v1/conversations/${openId}`) : null;
  detailData?.catch(() => {});
  const [list, c, appList] = await Promise.all([
    call<any[]>('GET', `/v1/conversations?${viewParams()}`),
    call('GET', '/v1/conversations/counts'),
    apps.length ? Promise.resolve(apps) : call<any[]>('GET', '/v1/apps').catch(() => []),
  ]);
  counts = c;
  apps = appList;
  const countFor: Partial<Record<InboxView, number>> = { mine: counts.mine, unassigned: counts.unassigned, open: counts.all };

  const viewPicker = h('select', {
    class: 'view-picker', 'aria-label': 'Inbox view',
    onchange: (e: Event) => { inboxView = (e.target as HTMLSelectElement).value as InboxView; render(); },
  }, ...VIEWS.map(([id, label]) => h('option', { value: id, selected: id === inboxView }, countFor[id] !== undefined ? `${label} (${countFor[id]})` : label)));

  const items = list.map((cv) => {
    const needsReply = cv.replyState === 'unanswered' || cv.replyState === 'awaiting_reply';
    const agent = cv.assigneeId ? memberName(cv.assigneeId) : 'Unassigned';
    const extras = [
      cv.customer.kind === 'guest' && !cv.customer.name ? h('span', { class: 'tag' }, 'Visitor') : null,
      ...cv.labels.map((l: any) => labelChip(l)),
    ].filter(Boolean);
    return h('button', {
      class: `item conv-item${cv.id === selectedConv ? ' selected' : ''}${needsReply ? ' needs-reply' : ''}`,
      'aria-current': cv.id === selectedConv ? 'true' : undefined,
      'aria-description': cv.assigneeId ? `Assigned to ${agent}` : agent,
      onclick: () => { selectedConv = cv.id; editingContact = false; render(); },
    },
    // The agent's name shows only while the pointer is over the card.
    h('span', { class: 'hover-agent', 'aria-hidden': 'true' }, agent),
    h('div', { class: 'item-body' },
      h('div', { class: 'row between' },
        h('div', { class: 'name-line' },
          replyDot(cv.replyState),
          h('strong', { class: 'name' }, customerName(cv.customer))),
        h('span', { class: 'row top-right' },
          cv.lastSender === 'agent' ? h('span', { class: 'replied', title: 'Last reply was from your team', 'aria-label': 'Replied' }, '↩') : null,
          h('span', {
          class: 'time', 'data-at': cv.lastAt ?? cv.lastMessageAt ?? undefined,
          title: cv.lastAt ?? cv.lastMessageAt ? new Date(cv.lastAt ?? cv.lastMessageAt).toLocaleString() : undefined,
        }, shortAgo(cv.lastAt ?? cv.lastMessageAt)))),
      h('div', { class: 'type-line' },
        userTypeTag(cv.appName, cv.groupId),
        h('span', { class: 'preview' }, cv.lastMessage ?? '')),
      extras.length ? h('div', { class: 'row tags' }, ...extras) : null));
  });

  const detail = selectedConv ? await conversationDetail(selectedConv, selectedConv === openId ? detailData! : undefined)
    : h('div', { class: 'empty detail-empty' }, 'Select a conversation');
  return h('div', { class: 'layout' },
    h('section', { class: 'list', 'aria-label': 'Conversations' },
      h('div', { class: 'list-head' },
        viewPicker,
        h('button', {
          class: 'icon', title: sortBy === 'recent' ? 'Sorted by latest activity' : 'Sorted by longest wait',
          'aria-label': 'Change sort order', onclick: () => { sortBy = sortBy === 'recent' ? 'waiting' : 'recent'; render(); },
        }, '⇅')),
      ...(items.length ? items : [h('p', { class: 'empty' }, 'No conversations here')])),
    detail);
}

// ------------------------------------------------------------------ conversation

const STATUS_WORDS: Record<string, string> = { open: 'reopened', pending: 'set to waiting on customer', resolved: 'resolved', closed: 'closed' };

function activityText(e: any, customer: string): string {
  const who = e.actorType === 'agent' ? memberName(e.actorUserId) : e.actorType === 'customer' ? customer : 'the system';
  if (e.kind === 'assigned') {
    if (e.data.reason === 'auto') return `Assigned automatically to ${memberName(e.data.assigneeId)}`;
    if (e.data.reason === 'group') return `Handed back from ${memberName(e.data.previousAssigneeId)} for the new group`;
    return e.data.assigneeId ? `Assigned to ${memberName(e.data.assigneeId)} by ${who}` : `Unassigned by ${who}`;
  }
  if (e.kind === 'group_changed') return `${who} moved this chat to ${e.data.to ?? 'no group'}`;
  if (e.kind === 'label_added') return `${who} added the label "${e.data.name}"`;
  if (e.kind === 'label_removed') return `${who} removed the label "${e.data.name}"`;
  if (!e.fromStatus) return '';
  if (e.toStatus === 'open' && e.actorType === 'customer') return 'Conversation was reopened by an incoming message';
  if (e.actorType === 'timer') {
    return e.toStatus === 'resolved' ? 'Resolved automatically: no reply from the customer' : 'Closed automatically after the reopen window';
  }
  const text = `${STATUS_WORDS[e.toStatus] ? `${e.toStatus === 'resolved' ? 'Resolved' : `Conversation ${STATUS_WORDS[e.toStatus]}`}` : e.toStatus} by ${who}`;
  return e.data?.reason ? `${text} · Reason: ${e.data.reason}` : text;
}

/**
 * The chat's group, as a tag the agent can click to move the chat to another group.
 * The chat then goes to that group's agents. Agents move their own and unassigned chats.
 */
function groupPicker(c: any, id: string) {
  const tag = userTypeTag(c.app?.name, c.groupId);
  const canMove = auth!.role !== 'agent' || !c.assigneeId || c.assigneeId === auth!.userId;
  if (!groups.length) return tag;
  // A driver's chat never goes to Customer, and a customer's chat never to Captain (the server refuses it too).
  const wrongSide = isDriverApp(c.app?.name) ? 'customer' : 'captain';
  const allowed = groups.filter((g) => g.id === c.groupId || g.name.trim().toLowerCase() !== wrongSide);
  return h('select', {
    class: `group-picker ${tag.className}`, 'aria-label': 'Group', disabled: !canMove,
    title: canMove ? 'Move this chat to another group' : 'Only its agent or a team leader can move this chat',
    onchange: async (e: Event) => {
      const groupId = (e.target as HTMLSelectElement).value || null;
      try { await call('POST', `/v1/conversations/${id}/group`, { groupId }); } catch (err) { alert((err as Error).message); }
      render();
    },
  },
  c.groupId ? null : h('option', { value: '' }, 'No group'),
  ...allowed.map((g) => h('option', { value: g.id, selected: g.id === c.groupId }, g.name)));
}

/**
 * Asks why the customer got in touch. Resolves with the chosen reason's id,
 * undefined when the workspace has no reasons (nothing to ask), or null if cancelled.
 */
async function pickContactReason(): Promise<string | undefined | null> {
  await loadLookups().catch(() => {});
  if (!reasons.length) return undefined;
  return new Promise((done) => {
    const dialog = h('dialog', { class: 'reason-dialog', 'aria-labelledby': 'reason-title' }) as HTMLDialogElement;
    const finish = (value: string | null) => { dialog.close(); dialog.remove(); done(value); };
    // Clicking a reason resolves at once; there is no separate confirm step.
    const list = h('div', { class: 'reason-list', role: 'list', 'aria-label': 'Contact reason' });
    const draw = (q: string) => {
      const shown = reasons.filter((r) => r.name.toLowerCase().includes(q.trim().toLowerCase()));
      list.replaceChildren(...(shown.length ? shown.map((r) => h('button', {
        type: 'button', class: 'reason-option', role: 'listitem', dir: 'auto', onclick: () => finish(r.id),
      }, r.name)) : [h('p', { class: 'meta' }, 'No reason matches.')]));
    };
    const search = reasons.length > 6 ? h('input', {
      type: 'search', placeholder: 'Search reasons', 'aria-label': 'Search reasons',
      oninput: (e: Event) => draw((e.target as HTMLInputElement).value),
      onkeydown: (e: KeyboardEvent) => {
        // Enter picks the only match.
        const only = list.querySelectorAll('button');
        if (e.key === 'Enter' && only.length === 1) { e.preventDefault(); (only[0] as HTMLButtonElement).click(); }
      },
    }) : null;
    draw('');
    dialog.append(h('div', { class: 'stack' },
      h('h3', { id: 'reason-title' }, 'Why did the customer contact us?'),
      h('p', { class: 'meta' }, 'Click a reason to resolve the conversation.'),
      search, list));
    // Escape, or a click anywhere outside the list, goes back to the conversation.
    dialog.addEventListener('cancel', (e) => { e.preventDefault(); finish(null); });
    dialog.addEventListener('click', (e) => {
      const r = dialog.getBoundingClientRect();
      const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      if (e.target === dialog && outside) finish(null);
    });
    document.body.append(dialog);
    dialog.showModal();
    (search ?? list.querySelector('button'))?.focus();
  });
}

/** Resolves a conversation, asking for the contact reason first when the workspace uses them. */
async function resolveConversation(id: string) {
  const reasonId = await pickContactReason();
  if (reasonId === null) return null;
  return call('POST', `/v1/conversations/${id}/status`, reasonId ? { to: 'resolved', reasonId } : { to: 'resolved' });
}

async function conversationDetail(id: string, data?: Promise<any>) {
  const c = await (data ?? call('GET', `/v1/conversations/${id}`));
  const custName = customerName(c.customer);
  const setStatus = async (to: string) => {
    try {
      const res = to === 'resolved' ? await resolveConversation(id) : await call('POST', `/v1/conversations/${id}/status`, { to });
      if (!res) return;
    } catch (e) { alert((e as Error).message); }
    render();
  };

  // Primary action plus a menu of the other allowed moves.
  const primary = c.status === 'open' || c.status === 'pending'
    ? h('button', { class: 'primary', onclick: () => setStatus('resolved') }, '✓ Resolve')
    : c.status === 'resolved' ? h('button', { class: 'primary', onclick: () => setStatus('open') }, 'Reopen') : null;

  // Admins and the owner move any conversation to anyone. Agents take unassigned
  // conversations for themselves and hand back their own; the server enforces this too.
  const isAgent = auth!.role === 'agent';
  const choices = !isAgent ? members
    : members.filter((m) => m.id === auth!.userId || m.id === c.assigneeId);
  const lockedForMe = isAgent && !!c.assigneeId && c.assigneeId !== auth!.userId;
  const assign = h('select', {
    class: 'assign', 'aria-label': 'Assignee', disabled: lockedForMe,
    title: lockedForMe ? 'Only a team leader can move this conversation' : '',
    onchange: (e: Event) => call('POST', `/v1/conversations/${id}/assign`, { userId: (e.target as HTMLSelectElement).value || null })
      .catch((err) => alert(err.message)).then(render),
  }, h('option', { value: '' }, 'Unassigned'), ...choices.map((m) => h('option', { value: m.id, selected: m.id === c.assigneeId }, m.id === auth!.userId ? `${m.name} (me)` : m.name)));

  // Messages and activity, in time order.
  type Entry = { at: string; el: HTMLElement[] };
  const entries: Entry[] = [];
  const lastAgent = [...c.messages].reverse().find((m: any) => m.senderType === 'agent' && !m.isInternal);
  // Messages from the same person within a few minutes share one name and avatar.
  let prev: { who: string; at: number } | null = null;
  for (const m of c.messages) {
    let el: HTMLElement[];
    if (m.senderType === 'system') {
      el = [h('div', { class: m.isInternal ? 'activity' : 'msg system', dir: 'auto' },
        m.isInternal ? '' : h('span', { class: 'who' }, 'Automatic reply'), m.body)];
      prev = null;
    } else {
      const mine = m.senderType === 'agent';
      const name = mine ? memberName(m.senderUserId) : custName;
      const seen = mine && !m.isInternal && c.customerLastRead && c.customerLastRead >= m.createdAt;
      const who = `${m.senderType}:${m.senderUserId ?? ''}:${m.isInternal ? 'note' : ''}`;
      const at = Date.parse(m.createdAt);
      const cont = !!prev && prev.who === who && at - prev.at < 5 * 60_000;
      prev = { who, at };
      // Under each message: its time, and for replies the sent/seen ticks.
      const meta = h('div', { class: 'bubble-meta' },
        h('time', { datetime: m.createdAt, title: when(m.createdAt) }, clock(m.createdAt)),
        mine && !m.isInternal ? h('span', { class: `ticks${seen ? ' seen' : ''}`, title: seen ? 'Seen' : 'Sent', 'aria-label': seen ? 'Seen' : 'Sent' }, seen ? '✓✓' : '✓') : null,
        mine && !m.isInternal && m === lastAgent && seen ? h('span', { class: 'seen-word' }, 'Seen') : null);
      el = [h('div', { class: `bubble-row ${mine ? 'out' : 'in'}${cont ? ' cont' : ''}` },
        mine ? null : (cont ? h('span', { class: 'avatar-gap' }) : avatar(name, 'md')),
        h('div', { class: 'bubble-col' },
          cont ? null : h('div', { class: 'bubble-name' },
            h('strong', { dir: 'auto' }, name),
            m.isInternal ? h('span', { class: 'note-tag' }, 'Private note') : null),
          h('div', { class: `msg ${mine ? (m.isInternal ? 'internal' : 'agent') : 'customer'}`, dir: 'auto' }, m.body),
          meta),
        mine ? (cont ? h('span', { class: 'avatar-gap' }) : avatar(name, 'md')) : null)];
    }
    entries.push({ at: m.createdAt, el });
  }
  for (const e of c.events) {
    // A resolution is a box with who resolved it and why, and the time under it.
    if (e.toStatus === 'resolved' && e.fromStatus && e.actorType !== 'timer') {
      entries.push({ at: e.createdAt, el: [h('div', { class: 'resolve-card' },
        h('div', { class: 'resolve-box', dir: 'auto' },
          `✓ Resolved by ${e.actorType === 'agent' ? memberName(e.actorUserId) : custName}${e.data?.reason ? ` · ${e.data.reason}` : ''}`),
        h('time', { class: 'resolve-time', datetime: e.createdAt, title: when(e.createdAt) }, clock(e.createdAt)))] });
      continue;
    }
    const text = activityText(e, custName);
    if (text) entries.push({ at: e.createdAt, el: [h('div', { class: 'activity' }, text)] });
  }
  entries.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const thread = h('div', { class: 'thread', role: 'log', 'aria-label': 'Messages' }, ...entries.flatMap((e) => e.el));
  const myName = memberName(auth!.userId);
  const pendingBubble = (p: { body: string; isInternal: boolean }) => h('div', { class: 'bubble-row out pending' },
    h('div', { class: 'bubble-col' },
      h('div', { class: 'bubble-name' }, h('strong', { dir: 'auto' }, myName),
        p.isInternal ? h('span', { class: 'note-tag' }, 'Private note') : null),
      h('div', { class: `msg ${p.isInternal ? 'internal' : 'agent'}`, dir: 'auto' }, p.body),
      h('div', { class: 'bubble-meta' }, h('time', {}, 'Sending…'), h('span', { class: 'ticks', title: 'Sending', 'aria-label': 'Sending' }, '◷'))),
    avatar(myName, 'md'));
  // Still sending (and not yet in the saved thread): keep showing it across redraws.
  const saved = new Set(c.messages.map((m: any) => m.clientMessageId).filter(Boolean));
  for (const p of sending.get(id) ?? []) if (!saved.has(p.key)) thread.append(pendingBubble(p));
  queueMicrotask(() => { thread.scrollTop = thread.scrollHeight; });

  // ---------------- composer: Reply / Private note tabs, Enter sends, Shift+Enter new line, "/" saved replies
  const closed = c.status === 'closed';
  const text = h('textarea', {
    id: 'reply', value: drafts.get(id) ?? '', disabled: closed, dir: 'auto', 'aria-label': composeMode === 'note' ? 'Private note' : 'Reply',
    placeholder: closed ? 'This conversation is closed. A new message from the customer starts a new one.'
      : composeMode === 'note' ? 'Write a private note. Only your team sees it.'
        : `Reply to ${custName}…`,
  }) as HTMLTextAreaElement;
  const picker = h('div', { class: 'reply-picker', hidden: true, role: 'listbox', 'aria-label': 'Saved replies' });
  let matches: typeof replies = [];
  let pickIndex = 0;

  const insertReply = (r: (typeof replies)[number]) => {
    text.value = fillReply(r.body, c.customer);
    drafts.set(id, text.value);
    picker.hidden = true;
    text.focus();
  };
  const showPicker = () => {
    const m = /^\/([a-z0-9_-]*)$/.exec(text.value);
    matches = m ? replies.filter((r) => r.shortcut.startsWith(m[1]) || r.title.toLowerCase().includes(m[1])).slice(0, 8) : [];
    pickIndex = Math.min(pickIndex, Math.max(matches.length - 1, 0));
    picker.hidden = !matches.length;
    picker.replaceChildren(...matches.map((r, i) => h('button', {
      type: 'button', role: 'option', class: `pick${i === pickIndex ? ' on' : ''}`, 'aria-selected': String(i === pickIndex),
      onmousedown: (e: Event) => { e.preventDefault(); insertReply(r); },
    }, h('code', {}, `/${r.shortcut}`), ` ${r.title}`, h('div', { class: 'pick-body', dir: 'auto' }, r.body))));
  };

  let lastSent = 0;
  let idle: number | undefined;
  const stopTyping = () => { if (lastSent) socket?.emit('typing', { conversationId: id, typing: false }); lastSent = 0; };
  const send = async () => {
    if (!text.value.trim() || closed) return;
    stopTyping();
    // Show it straight away; the server's copy replaces it when saved.
    const item = { key: crypto.randomUUID(), body: text.value, isInternal: composeMode === 'note', at: new Date().toISOString() };
    sending.set(id, [...(sending.get(id) ?? []), item]);
    text.value = '';
    drafts.delete(id);
    thread.append(pendingBubble(item));
    thread.scrollTop = thread.scrollHeight;
    const done = () => sending.set(id, (sending.get(id) ?? []).filter((x) => x.key !== item.key));
    try {
      await call('POST', `/v1/conversations/${id}/messages`, { body: item.body, isInternal: item.isInternal, clientMessageId: item.key });
      done();
    } catch (err) {
      done();
      // Not sent: put the text back so nothing is lost.
      drafts.set(id, `${item.body}${drafts.get(id) ? `
${drafts.get(id)}` : ''}`);
      alert(`Not sent: ${(err as Error).message}`);
    }
    render();
  };
  text.addEventListener('input', () => {
    drafts.set(id, text.value);
    pickIndex = 0;
    showPicker();
    // Typing indicator for the customer: never while writing a private note.
    if (composeMode === 'note' || !text.value) return stopTyping();
    if (Date.now() - lastSent > 2000) { socket?.emit('typing', { conversationId: id, typing: true }); lastSent = Date.now(); }
    window.clearTimeout(idle);
    idle = window.setTimeout(stopTyping, 3000);
  });
  text.addEventListener('keydown', (e) => {
    if (!picker.hidden && matches.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        pickIndex = (pickIndex + (e.key === 'ArrowDown' ? 1 : matches.length - 1)) % matches.length;
        showPicker();
        return;
      }
      if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault();
        insertReply(matches[pickIndex]);
        return;
      }
      if (e.key === 'Escape') { picker.hidden = true; return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void send();
    }
  });

  typingEl = h('div', { class: 'typing', 'aria-live': 'polite' });
  queueMicrotask(showTyping);
  const tab = (mode: typeof composeMode, label: string) => h('button', {
    type: 'button', role: 'tab', class: `tab${composeMode === mode ? ' on' : ''}`, 'aria-selected': String(composeMode === mode),
    onclick: () => { composeMode = mode; render(); },
  }, label);

  const composer = h('form', {
    class: `composer${composeMode === 'note' ? ' note' : ''}`,
    onsubmit: (e: Event) => { e.preventDefault(); void send(); },
  },
  h('div', { class: 'composer-top' },
    h('div', { class: 'tabs', role: 'tablist' }, tab('reply', 'Reply'), tab('note', 'Private note')),
    typingEl),
  picker, text,
  h('div', { class: 'composer-foot' },
    h('div', { class: 'row' },
      replies.length ? h('button', { type: 'button', class: 'icon', title: 'Saved replies (type /)', 'aria-label': 'Saved replies', onclick: () => { text.value = '/'; text.focus(); showPicker(); } }, '⚡') : null,
      h('span', { class: 'composer-hint' }, 'Enter to send · Shift + Enter for a new line')),
    h('button', { class: 'primary send', type: 'submit', disabled: closed }, composeMode === 'note' ? 'Add note' : 'Send ➤')));

  return h('section', { class: 'conversation', 'aria-label': 'Conversation' },
    h('div', { class: 'conv-main' },
      // Header: the group (Driver or Customer) and the agent on the left, the resolve button on the right.
      h('div', { class: 'conv-head' },
        h('label', { class: 'head-field' }, h('span', { class: 'head-label' }, 'Group'), groupPicker(c, id)),
        h('label', { class: 'head-field grow' }, h('span', { class: 'head-label' }, 'Agent'), assign),
        primary),
      thread, floatComposer(thread, composer)),
    contactPanel(c, id));
}

/**
 * The message box floats over the bottom of the thread, so messages scroll behind its
 * frosted background. The thread keeps room below its last message for the box, and
 * stays at the bottom when the box grows.
 */
function floatComposer(thread: HTMLElement, composer: HTMLElement) {
  const wrap = h('div', { class: 'composer-wrap' }, composer);
  new ResizeObserver(() => {
    const atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40;
    thread.style.paddingBottom = `${wrap.offsetHeight + 12}px`;
    if (atBottom) thread.scrollTop = thread.scrollHeight;
  }).observe(wrap);
  return wrap;
}

// ------------------------------------------------------------------ contact panel

/** "plateNumber" or "plate_number" → "Plate number", for properties an app sends. */
const humanize = (key: string) => {
  const words = key.replace(/[_-]+/g, ' ').replace(/([a-z0-9])([A-Z])/g, '$1 $2').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};
const PROPERTY_LABELS: Record<string, string> = { locale: 'Locale', timeZone: 'Time zone', language: 'Language', phone: 'Phone', username: 'Username' };

function contactPanel(c: any, id: string) {
  const cu = c.customer;
  const attrs: Record<string, unknown> = cu.attributes ?? {};
  const phone = typeof attrs.phone === 'string' ? attrs.phone : null;

  const idLine = cu.kind === 'identified' ? `Signed in · ${cu.external_id}` : cu.name ? 'Name from the website · not verified' : 'Visitor (not signed in)';
  const head = editingContact
    ? h('form', {
      class: 'contact-head stack',
      onsubmit: async (e: Event) => {
        e.preventDefault();
        const d = Object.fromEntries(new FormData(e.target as HTMLFormElement)) as Record<string, string>;
        try {
          await call('PATCH', `/v1/customers/${cu.id}`, { name: d.name || null, email: d.email || null, phone: d.phone || null });
          editingContact = false;
        } catch (err) { alert((err as Error).message); }
        render();
      },
    },
    h('label', { class: 'stack' }, 'Name', h('input', { name: 'name', value: cu.name ?? '', dir: 'auto' })),
    h('label', { class: 'stack' }, 'Email', h('input', { name: 'email', type: 'email', value: cu.email ?? '' })),
    h('label', { class: 'stack' }, 'Phone', h('input', { name: 'phone', type: 'tel', value: phone ?? '' })),
    h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, 'Save'),
      h('button', { type: 'button', onclick: () => { editingContact = false; render(); } }, 'Cancel')))
    : h('div', { class: 'contact-head' },
      avatar(customerName(cu), 'lg'),
      h('div', { class: 'grow contact-name' },
        h('strong', { dir: 'auto' }, customerName(cu)),
        h('div', {
          class: 'meta ellipsis',
          title: cu.kind === 'guest' && cu.name ? 'The website sent this name; RD has not verified who the person is.' : idLine,
        }, idLine)),
      h('button', { class: 'link', onclick: () => { editingContact = true; render(); } }, 'Edit'));

  const props = Object.entries(attrs).filter(([k, v]) => k !== 'phone' && v !== null && typeof v !== 'object');
  /** A titled group: the title sits above a white card, as in the rest of the side panel. */
  const group = (title: string, ...children: Child[]) =>
    h('section', { class: 'side-group' }, h('h3', {}, title), h('div', { class: 'side-card' }, ...children));
  const kv = (label: string, value: Child, cls = '') =>
    h('div', { class: 'kv' }, h('span', { class: 'kv-label' }, label), h('span', { class: `kv-value ${cls}`, dir: 'auto' }, value));
  // The ID the app signed the user in with (for ATaxi, the driver's ID).
  const userId = cu.kind === 'identified' && cu.external_id ? String(cu.external_id) : null;

  return h('aside', { class: 'side', 'aria-label': 'Contact and conversation details' },
    head,
    h('section', { class: 'side-group' }, h('div', { class: 'side-card' },
      kv('User ID', userId ? copyValue(userId, 'user ID') : 'Not available', userId ? '' : 'muted'),
      kv('Phone', phone ? copyValue(phone, 'phone number') : 'Not available', phone ? '' : 'muted'))),
    props.length ? group('Contact properties',
      ...props.map(([k, v]) => kv(PROPERTY_LABELS[k] ?? humanize(k), String(v), statusTone(String(v))))) : null,
    group('New ticket', newTicketForm(id, ticketPrefill(c))),
    c.tickets.length ? group('Previous tickets', ...c.tickets.map((t: any) => ticketRow(t))) : null,
    c.csat ? group('Rating', stars(c.csat.rating), c.csat.comment ? h('p', { dir: 'auto' }, c.csat.comment) : null) : null);
}

/** The value itself is the button: a click copies it, and it reads "Copied" for a moment. */
function copyValue(value: string, what: string) {
  const btn = h('button', {
    type: 'button', class: 'copy-value', title: `Click to copy the ${what}`, 'aria-label': `${value}, click to copy the ${what}`,
    onclick: async () => {
      try { await navigator.clipboard.writeText(value); } catch {
        const t = h('textarea', { style: 'position:fixed;opacity:0' }, value) as HTMLTextAreaElement;
        document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
      }
      btn.textContent = 'Copied ✓';
      btn.classList.add('copied');
      setTimeout(() => { btn.textContent = value; btn.classList.remove('copied'); }, 1500);
    },
  }, value);
  return btn;
}

/** Colours status-like property values an app sends, such as a captain's registration status. */
function statusTone(value: string): string {
  const v = value.trim().toLowerCase();
  if (['approved', 'active', 'verified', 'enabled', 'yes', 'true'].includes(v)) return 'good';
  if (['pending', 'in review', 'review', 'waiting'].includes(v)) return 'warn';
  if (['rejected', 'blocked', 'suspended', 'banned', 'disabled', 'inactive'].includes(v)) return 'bad';
  return '';
}

const ticketTargets: Record<string, string[]> = {
  open: ['in_progress', 'resolved'], in_progress: ['pending', 'resolved'], pending: ['in_progress'], resolved: ['open'], closed: [],
};

function ticketStatusControl(t: any) {
  return h('select', {
    'aria-label': `Status of ticket ${t.number}`,
    onchange: async (e: Event) => {
      const to = (e.target as HTMLSelectElement).value;
      try {
        const res = await call('POST', `/v1/tickets/${t.id}/status`, { to });
        if (res.promptResolveConversation && t.conversationId !== undefined) {
          const convId = res.ticket.conversationId;
          if (confirm('That was the last open ticket. Resolve the conversation too?')) {
            await resolveConversation(convId);
          }
        }
        if (res.canNotifyCustomer) {
          const body = prompt('The conversation is closed. Send the customer an update? (leave empty to skip)');
          if (body) await call('POST', `/v1/tickets/${t.id}/notify-customer`, { body });
        }
      } catch (err) { alert((err as Error).message); }
      render();
    },
  }, h('option', { value: t.status, selected: true }, t.status.replace('_', ' ')),
  ...ticketTargets[t.status].map((s) => h('option', { value: s }, `→ ${s.replace('_', ' ')}`)));
}

/** A past ticket in the conversation panel: its number, which opens the ticket in a new tab, and its reason. */
function ticketRow(t: any) {
  return h('div', { class: 'ticket-row' },
    h('a', { class: 'ticket-no', href: ticketLink(t.id), target: '_blank', rel: 'noopener', title: `Open ticket #${t.number} in a new tab` }, `#${t.number}`),
    h('span', { class: 'ticket-reason', dir: 'auto' }, t.contactReason ?? t.title));
}

type TicketPrefill = { userType?: 'driver' | 'customer'; customerRef?: string; driverRef?: string; city?: string };

const CITIES = ['Baghdad', 'Basra', 'Mosul'];
/** An app may send the city in Arabic or English; match it to one of the choices. */
const CITY_NAMES: Record<string, string> = { baghdad: 'Baghdad', 'بغداد': 'Baghdad', basra: 'Basra', basrah: 'Basra', 'البصرة': 'Basra', 'بصرة': 'Basra', mosul: 'Mosul', 'الموصل': 'Mosul', 'موصل': 'Mosul' };
const matchCity = (v: unknown) => (typeof v === 'string' ? CITY_NAMES[v.trim().toLowerCase()] : undefined);

const TICKET_STATUSES: Array<[string, string]> = [['open', 'Open'], ['in_progress', 'In progress'], ['pending', 'Pending'], ['resolved', 'Resolved']];

/** What a conversation tells us for a new ticket: who the person is, and their ID in the company's systems. */
function ticketPrefill(c: any): TicketPrefill {
  const cu = c.customer;
  const attrs: Record<string, unknown> = cu.attributes ?? {};
  const isDriver = isDriverApp(c.app?.name);
  const ref = cu.kind === 'identified' ? String(cu.external_id ?? '') : '';
  return {
    userType: isDriver ? 'driver' : 'customer',
    ...(isDriver ? { driverRef: ref } : { customerRef: ref }),
    city: matchCity(attrs.city),
  };
}

function newTicketForm(conversationId: string | null, prefill: TicketPrefill = {}) {
  const field = (label: string, control: HTMLElement, cls = '') => h('label', { class: `tf-field ${cls}` }, h('span', { class: 'tf-label' }, label), control);
  const userType = (value: 'driver' | 'customer', label: string) => h('label', { class: 'seg-option' },
    h('input', { type: 'radio', name: 'userType', value, checked: (prefill.userType ?? 'customer') === value }), h('span', {}, label));
  return h('form', {
    class: 'ticket-form',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target as HTMLFormElement)) as Record<string, string>;
      const body: Record<string, string> = {};
      for (const [k, v] of Object.entries(d)) if (v.trim()) body[k] = v.trim();
      await call('POST', '/v1/tickets', { ...body, ...(conversationId ? { conversationId } : {}) }).catch((err) => alert(err.message));
      render();
    },
  },
  reasons.length
    ? field('Reason', h('select', { name: 'contactReasonId', required: true },
      h('option', { value: '' }, 'Choose a reason…'), ...reasons.map((r) => h('option', { value: r.id }, r.name))), 'full')
    : field('Title', h('input', { name: 'title', required: true, placeholder: 'What is the ticket about?' }), 'full'),
  h('div', { class: 'tf-field full', role: 'radiogroup', 'aria-label': 'User' },
    h('span', { class: 'tf-label' }, 'User'),
    h('div', { class: 'seg' }, userType('driver', 'Driver'), userType('customer', 'Customer'))),
  field('City', h('select', { name: 'city' },
    h('option', { value: '' }, 'Choose a city…'), ...CITIES.map((c) => h('option', { value: c, selected: c === prefill.city }, c))), 'full'),
  field('Note', h('textarea', { name: 'description', rows: '3', dir: 'auto', placeholder: 'What happened?' }), 'full'),
  field('Ride ID', h('input', { name: 'rideId', maxlength: '100' })),
  field('Status', h('select', { name: 'status' }, ...TICKET_STATUSES.map(([v, l]) => h('option', { value: v }, l)))),
  field('Customer ID', h('input', { name: 'customerRef', value: prefill.customerRef ?? '', maxlength: '100' })),
  field('Driver ID', h('input', { name: 'driverRef', value: prefill.driverRef ?? '', maxlength: '100' })),
  h('button', { type: 'submit', class: 'primary tf-submit' }, 'Create ticket'));
}

/** Who, where and which ride, in one line: "Driver · Baghdad · Ride 4821". */
function ticketFacts(t: any): string {
  const ride = t.rideId && !String(t.title ?? '').includes(`Ride ${t.rideId}`) ? `Ride ${t.rideId}` : null; // the title may already name it
  return [t.userType === 'driver' ? 'Driver' : t.userType === 'customer' ? 'Customer' : null, t.city, ride]
    .filter(Boolean).join(' · ');
}

// ------------------------------------------------------------------ tickets

async function ticketsView() {
  const list = await call<any[]>('GET', `/v1/tickets${ticketFilter ? `?status=${ticketFilter}` : ''}`);
  const filter = h('select', { 'aria-label': 'Status', onchange: (e: Event) => { ticketFilter = (e.target as HTMLSelectElement).value; render(); } },
    ...['', 'open', 'in_progress', 'pending', 'resolved', 'closed'].map((s) => h('option', { value: s, selected: s === ticketFilter }, s ? s.replace('_', ' ') : 'all')));
  const items = list.map((t) => h('button', {
    class: 'item', 'aria-current': t.id === selectedTicket ? 'true' : undefined,
    onclick: () => { selectedTicket = t.id; render(); },
  }, h('div', { class: 'row' }, h('strong', {}, `#${t.number}`), badge(t.status)),
  h('div', { class: 'preview', dir: 'auto' }, t.title),
  h('div', { class: 'meta', dir: 'auto' }, [ticketFacts(t), memberName(t.assigneeId), when(t.createdAt)].filter(Boolean).join(' · '))));

  let detail: HTMLElement = h('div', { class: 'page' }, h('h2', {}, 'New ticket'), newTicketForm(null));
  if (selectedTicket) {
    const t = await call('GET', `/v1/tickets/${selectedTicket}`);
    detail = h('div', { class: 'page' },
      h('h2', {}, `#${t.number} ${t.title}`),
      h('div', { class: 'row' }, ticketStatusControl(t), badge(t.priority),
        h('select', {
          'aria-label': 'Assignee',
          onchange: (e: Event) => call('PATCH', `/v1/tickets/${t.id}`, { assigneeId: (e.target as HTMLSelectElement).value || null }).then(render),
        }, h('option', { value: '' }, 'Unassigned'), ...members.map((m) => h('option', { value: m.id, selected: m.id === t.assigneeId }, m.name))),
        t.conversationId ? h('button', { onclick: () => { view = 'conversations'; selectedConv = t.conversationId; inboxView = 'everything'; render(); } }, 'Open conversation') : null),
      h('div', { class: 'ticket-facts' },
        ...([
          ['Reason', t.contactReason], ['User', t.userType === 'driver' ? 'Driver' : t.userType === 'customer' ? 'Customer' : null],
          ['City', t.city], ['Ride ID', t.rideId], ['Customer ID', t.customerRef], ['Driver ID', t.driverRef],
        ] as Array<[string, string | null]>).map(([k, v]) => h('div', { class: 'kv' }, h('span', { class: 'kv-label' }, k),
          h('span', { class: `kv-value${v ? '' : ' muted'}`, dir: 'auto' }, v ?? '—')))),
      t.description ? h('div', { class: 'stack' }, h('h3', {}, 'Note'), h('p', { class: 'ticket-note', dir: 'auto' }, t.description)) : null,
      h('h3', {}, 'History'),
      h('table', {}, ...t.events.map((ev: any) => h('tr', {}, h('td', {}, when(ev.created_at)), h('td', {}, ev.kind.replace('_', ' ')),
        h('td', {}, ev.actor_user_id ? memberName(ev.actor_user_id) : 'System'), h('td', {}, h('code', {}, JSON.stringify(ev.data)))))));
  }
  return h('div', { class: 'layout' },
    h('div', { class: 'list' }, h('div', { class: 'filters' }, filter,
      h('button', { onclick: () => { selectedTicket = null; render(); } }, 'New')), ...(items.length ? items : [h('p', { class: 'empty' }, 'No tickets')])),
    detail);
}

// ------------------------------------------------------------------ settings

let lastSecret: { kid: string; secret: string; widgetKey?: string } | null = null;

// ------------------------------------------------------------------ analytics (managers; agents see their own if allowed)

type Preset = 'today' | 'yesterday' | '7d' | '30d' | 'custom';
const localDay = (d = new Date()) => new Intl.DateTimeFormat('en-CA').format(d);
const shiftDay = (day: string, n: number) => { const [y, m, d] = day.split('-').map(Number); return localDay(new Date(y, m - 1, d + n)); };
function presetRange(p: Exclude<Preset, 'custom'>) {
  const t = localDay();
  return p === 'today' ? { from: t, to: t } : p === 'yesterday' ? { from: shiftDay(t, -1), to: shiftDay(t, -1) }
    : p === '7d' ? { from: shiftDay(t, -6), to: t } : { from: shiftDay(t, -29), to: t };
}
const an = { preset: '7d' as Preset, ...presetRange('7d'), agent: '', app: '', tab: 'overview' as 'overview' | 'agents', profile: null as string | null, search: '' };
let dashboardTimer: number | undefined;
let agentSort: { key: string; desc: boolean } = { key: 'handled', desc: true };
/** The agents table's status filter: everyone, or who is Available, Away or not signed in right now. */
let agentFilter: 'all' | 'available' | 'away' | 'offline' = 'all';

/** "45s", "4m 12s", "1h 20m", "2d 4h". */
function duration(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return '—';
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m${sec % 60 ? ` ${sec % 60}s` : ''}`;
  const m = Math.round(sec / 60);
  const hrs = Math.floor(m / 60);
  if (hrs < 48) return `${hrs}h${m % 60 ? ` ${m % 60}m` : ''}`;
  return `${Math.floor(hrs / 24)}d ${hrs % 24}h`;
}

/** Change against the previous period. For times, lower is better. */
function delta(cur: number | null, prev: number | null, lowerIsBetter = false, unit: 'count' | 'time' | 'points' = 'count') {
  if (cur === null || prev === null || (prev === 0 && unit !== 'points')) return h('span', { class: 'delta flat' }, 'no earlier data');
  const diff = cur - prev;
  if (Math.abs(diff) < 1e-9) return h('span', { class: 'delta flat' }, '— same as before');
  const up = diff > 0;
  const good = lowerIsBetter ? !up : up;
  const text = unit === 'points' ? `${Math.abs(diff)} pts` : unit === 'time' ? duration(Math.abs(diff)) : `${Math.round((Math.abs(diff) / prev) * 100)}%`;
  return h('span', { class: `delta ${good ? 'good' : 'bad'}` }, `${up ? '▲' : '▼'} ${text}`);
}

function openConversation(id: string) {
  selectedConv = id;
  inboxView = 'everything';
  view = 'conversations';
  render();
}

const myAnalyticsOnly = () => auth!.role === 'agent';
const shortDate = (day: string) => new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
/** "4:10 PM" on the period's only day; with the date otherwise ("Dec 5, 4:10 PM"). */
function timeOfDay(iso: string | null) {
  if (!iso) return '—';
  const d = new Date(iso);
  const sameDay = an.from === an.to && localDay(d) === an.from;
  return sameDay ? clock(iso) : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
/** Away time as "39 min" or "1 h 20 min". */
function awayText(sec: number | null | undefined) {
  if (sec === null || sec === undefined) return '—';
  const m = Math.round(sec / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}
const logOutText = (a: any) => (a.signedInNow ? 'Signed in now' : timeOfDay(a.loggedOutAt));
const rangeText = () => (an.from === an.to ? shortDate(an.from) : `${shortDate(an.from)} – ${shortDate(an.to)}`);

function analyticsQuery(withAgent: boolean) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const q = new URLSearchParams({ from: an.from, to: an.to, tz });
  if (withAgent && an.agent) q.set('agent', an.agent);
  if (an.app) q.set('app', an.app);
  return q.toString();
}

/** One filter row for every analytics page: period, agent (overview only) and channel. */
function analyticsFilters(d: any, showAgent: boolean, extra: HTMLElement | null = null) {
  const presets: Array<[Preset, string]> = [['today', 'Today'], ['yesterday', 'Yesterday'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['custom', 'Custom']];
  const seg = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Period' },
    ...presets.map(([p, label]) => h('button', {
      class: an.preset === p ? 'on' : '', 'aria-pressed': String(an.preset === p),
      onclick: () => { an.preset = p; if (p !== 'custom') Object.assign(an, presetRange(p)); render(); },
    }, label)));
  const today = localDay();
  const setDate = (which: 'from' | 'to') => (e: Event) => {
    const v = (e.target as HTMLInputElement).value;
    if (!v) return;
    an[which] = v;
    if (an.to < an.from) { if (which === 'from') an.to = v; else an.from = v; }
    render();
  };
  const custom = an.preset === 'custom' ? h('div', { class: 'row date-range' },
    h('input', { type: 'date', value: an.from, max: today, 'aria-label': 'From', onchange: setDate('from') }),
    h('span', { class: 'meta' }, 'to'),
    h('input', { type: 'date', value: an.to, max: today, 'aria-label': 'To', onchange: setDate('to') })) : null;
  const agentSel = showAgent ? h('select', { 'aria-label': 'Agent', onchange: (e: Event) => { an.agent = (e.target as HTMLSelectElement).value; render(); } },
    h('option', { value: '' }, 'All agents'),
    ...(d.agents ?? []).map((a: any) => h('option', { value: a.id, selected: an.agent === a.id }, a.name))) : null;
  const appSel = (d.apps ?? []).length > 1 ? h('select', { 'aria-label': 'Channel', onchange: (e: Event) => { an.app = (e.target as HTMLSelectElement).value; render(); } },
    h('option', { value: '' }, 'All channels'),
    ...d.apps.map((a: any) => h('option', { value: a.id, selected: an.app === a.id }, a.name))) : null;
  return h('div', { class: 'an-filters' }, seg, custom, h('div', { class: 'grow' }), agentSel, appSel, extra);
}

function analyticsTabs() {
  if (myAnalyticsOnly()) return null;
  const tab = (id: 'overview' | 'agents', label: string) => {
    const on = an.tab === id && !an.profile;
    return h('button', { class: `an-tab${on ? ' on' : ''}`, 'aria-current': on ? 'page' : undefined, onclick: () => { an.tab = id; an.profile = null; render(); } }, label);
  };
  return h('div', { class: 'an-tabs' }, tab('overview', 'Overview'), tab('agents', 'Agents'));
}

const tile = (value: string, label: string, warn = false) =>
  h('div', { class: `tile${warn ? ' warn' : ''}` }, h('div', { class: 'tile-value' }, value), h('div', { class: 'tile-label' }, label));
const kpi = (value: string, label: string, change: HTMLElement | null, hint?: string) =>
  h('div', { class: 'tile', title: hint ?? '' }, h('div', { class: 'tile-value' }, value), h('div', { class: 'tile-label' }, label), change);

/** The headline figures, with the change against the period just before. */
function kpiTiles(c: any, p: any, d: any, opts: { team: boolean; availableNow?: string }) {
  const t = d.targets;
  const slaHint = `Targets met in ${c.sla.met} of ${c.sla.measured} checks. First reply within ${duration(t.firstResponseMinutes * 60)} `
    + `(${c.sla.firstResponse.met} of ${c.sla.firstResponse.measured}); resolved within ${duration(t.resolutionMinutes * 60)} `
    + `(${c.sla.resolution.met} of ${c.sla.resolution.measured}).${t.businessHours ? ' Counted in business hours.' : ''}`;
  return h('div', { class: 'tiles' },
    kpi(String(c.handled), 'conversations handled', delta(c.handled, p.handled), 'Conversations with at least one reply from a person in this period.'),
    kpi(String(c.resolved), 'resolved', delta(c.resolved, p.resolved)),
    kpi(duration(c.firstResponseSeconds), `first response (median of ${c.firstResponses})`, delta(c.firstResponseSeconds, p.firstResponseSeconds, true, 'time'),
      'Wait for the first reply from a person, for conversations started in this period. Automated messages do not count.'),
    kpi(duration(c.nextResponseSeconds), `later replies (median of ${c.nextResponses})`, delta(c.nextResponseSeconds, p.nextResponseSeconds, true, 'time'),
      'Wait for each later reply, timed from the customer message it answered.'),
    kpi(duration(c.resolutionSeconds), 'time to resolve (median)', delta(c.resolutionSeconds, p.resolutionSeconds, true, 'time'), 'From the first message to resolved.'),
    kpi(c.sla.percent === null ? '—' : `${c.sla.percent}%`, `SLA met · ${c.sla.met} of ${c.sla.measured}`, delta(c.sla.percent, p.sla.percent, false, 'points'), slaHint),
    kpi(c.csat.count ? `${c.csat.average} / 5` : '—', c.csat.count ? `satisfaction · ${c.csat.satisfiedPercent}% happy · ${c.csat.count} ratings` : 'satisfaction (no ratings yet)',
      c.csat.count ? delta(c.csat.satisfiedPercent, p.csat.satisfiedPercent, false, 'points') : null, 'Average rating. Happy means 4 or 5 stars.'),
    kpi(c.reopenRate === null ? '—' : `${c.reopenRate}%`, `reopened · ${c.reopened} of ${c.resolves} resolutions`, delta(c.reopenRate, p.reopenRate, true, 'points'),
      'Resolutions the customer reopened by writing again.'),
    kpi(duration(c.availableSeconds), opts.team ? `team time available${opts.availableNow ? ` · ${opts.availableNow}` : ''}` : 'time available',
      delta(c.availableSeconds, p.availableSeconds), 'Time switched to Available in this period.'));
}

/** A small bar chart of one daily figure. One hue; hover a day for its value. */
function trendChart(title: string, rows: any[], value: (r: any) => number | null, fmt: (v: number) => string, note: (r: any) => string = () => '') {
  const W = 320, H = 110, top = 8, bottom = 1;
  const vals = rows.map(value);
  const max = Math.max(1, ...vals.map((v) => v ?? 0));
  const step = W / rows.length, gap = rows.length > 60 ? 0.5 : 2, bw = Math.max(1, step - gap);
  const svgNS = 'http://www.w3.org/2000/svg';
  const el = (tag: string, attrs: Record<string, string | number>) => {
    const e = document.createElementNS(svgNS, tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, String(v));
    return e;
  };
  const known = vals.filter((v): v is number => v !== null);
  const svg = el('svg', {
    viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', class: 'trend-svg', role: 'img',
    'aria-label': `${title}: ${known.length ? `first day ${fmt(known[0])}, last day ${fmt(known[known.length - 1])}, highest ${fmt(Math.max(...known))}` : 'no data'}`,
  });
  svg.append(el('line', { x1: 0, x2: W, y1: H - bottom, y2: H - bottom, class: 'trend-axis' }));
  const tip = h('div', { class: 'trend-tip', hidden: true });
  rows.forEach((r, i) => {
    const v = vals[i];
    const x = i * step + gap / 2;
    if (v !== null && v > 0) {
      const bh = Math.max(2, ((H - top - bottom) * v) / max);
      const y = H - bottom - bh, rad = Math.min(4, bw / 2, bh);
      svg.append(el('path', {
        class: 'trend-bar',
        d: `M${x},${H - bottom} V${y + rad} Q${x},${y} ${x + rad},${y} H${x + bw - rad} Q${x + bw},${y} ${x + bw},${y + rad} V${H - bottom} Z`,
      }));
    }
    const hit = el('rect', { x: i * step, y: 0, width: step, height: H, class: 'trend-hit' });
    const label = `${shortDate(r.date)}: ${v === null ? 'no data' : fmt(v)}${note(r) ? ` · ${note(r)}` : ''}`;
    const t = document.createElementNS(svgNS, 'title');
    t.textContent = label;
    hit.append(t);
    hit.addEventListener('mouseenter', () => {
      tip.textContent = label;
      tip.hidden = false;
      tip.style.left = `${Math.min(80, Math.max(20, ((i + 0.5) / rows.length) * 100))}%`;
      hit.classList.add('on');
    });
    hit.addEventListener('mouseleave', () => { tip.hidden = true; hit.classList.remove('on'); });
    svg.append(hit);
  });
  return h('div', { class: 'trend' },
    h('div', { class: 'trend-head' }, h('span', { class: 'trend-title' }, title), h('span', { class: 'meta' }, known.length ? `highest ${fmt(Math.max(...known))}` : 'no data')),
    h('div', { class: 'trend-plot' }, svg as unknown as HTMLElement, tip),
    h('div', { class: 'trend-x meta' }, h('span', {}, shortDate(rows[0].date)), h('span', {}, shortDate(rows[rows.length - 1].date))));
}

function trendsCard(daily: any[], heading: string) {
  if (daily.length < 2) {
    return h('section', { class: 'card stack' }, h('h3', {}, heading), h('p', { class: 'meta' }, 'Choose a period of two days or more to see daily trends.'));
  }
  const table = h('details', { class: 'trend-table' }, h('summary', {}, 'Show as a table'),
    h('div', { class: 'table-scroll' }, h('table', { class: 'agents' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Day'), h('th', {}, 'New'), h('th', {}, 'Handled'), h('th', {}, 'Resolved'),
        h('th', {}, 'First response'), h('th', {}, 'SLA met'), h('th', {}, 'Rating'))),
      h('tbody', {}, ...daily.map((r) => h('tr', {},
        h('td', {}, shortDate(r.date)), h('td', { class: 'num' }, String(r.newConversations)), h('td', { class: 'num' }, String(r.handled)),
        h('td', { class: 'num' }, String(r.resolved)), h('td', { class: 'num' }, duration(r.firstResponseSeconds)),
        h('td', { class: 'num' }, r.slaPercent === null ? '—' : `${r.slaPercent}% (${r.slaMeasured})`),
        h('td', { class: 'num' }, r.csatCount ? `${r.csatAverage} (${r.csatCount})` : '—')))))));
  return h('section', { class: 'card stack' },
    h('h3', {}, heading),
    h('div', { class: 'trends' },
      trendChart('Conversations handled', daily, (r) => r.handled, String, (r) => `${r.newConversations} new`),
      trendChart('Resolved', daily, (r) => r.resolved, String),
      trendChart('First response (median)', daily, (r) => r.firstResponseSeconds, duration),
      trendChart('SLA met', daily, (r) => r.slaPercent, (v) => `${v}%`, (r) => `${r.slaMeasured} checks`)),
    table);
}

async function dashboardView() {
  window.clearTimeout(dashboardTimer);
  if (myAnalyticsOnly()) return agentProfileView(auth!.userId);
  if (an.profile) return agentProfileView(an.profile);
  return an.tab === 'agents' ? agentsTableView() : overviewView();
}

async function overviewView() {
  const d = await call<any>('GET', `/v1/analytics/overview?${analyticsQuery(true)}`);
  // Live figures keep changing; refresh while the page is open. Chat events also redraw it.
  dashboardTimer = window.setTimeout(() => { if (view === 'dashboard') render(); }, 60_000);
  const n = d.now;
  const availableNow = n.team.filter((m: any) => m.available).length;
  const filtered = an.agent ? (d.agents.find((a: any) => a.id === an.agent)?.name ?? 'One agent') : null;

  const kpiCard = h('section', { class: 'card stack' },
    h('div', { class: 'row between wrap' }, h('h3', {}, filtered ? `${filtered}, ${rangeText()}` : `Performance, ${rangeText()}`),
      h('span', { class: 'meta' }, `Targets: first reply within ${duration(d.targets.firstResponseMinutes * 60)}, resolved within ${duration(d.targets.resolutionMinutes * 60)}${d.targets.businessHours ? ', in business hours' : ''}`)),
    kpiTiles(d.totals, d.previous, d, { team: !an.agent, availableNow: an.agent ? undefined : `${availableNow} available now` }),
    h('p', { class: 'meta' }, 'Arrows compare with the same length of time just before. Hover a figure to see how it is counted.'));

  const team = h('div', { class: 'team-now' }, ...n.team.map((m: any) => h('button', {
    class: 'team-member', title: `Open ${m.name}'s performance`, onclick: () => { an.profile = m.id; render(); },
  },
  avatar(m.name, 'sm'),
  h('div', { class: 'grow' }, h('div', { dir: 'auto' }, m.name), h('div', { class: 'meta' }, m.available ? '● Available' : '○ Away')),
  h('div', { class: 'team-open', title: 'Open conversations assigned now' }, String(m.openNow), h('span', { class: 'meta' }, ' open')))));
  const nowCard = h('section', { class: 'card stack' },
    h('div', { class: 'row between' }, h('h3', {}, 'Right now'), h('span', { class: 'meta' }, `${an.app ? 'All channels · ' : ''}Updated ${clock(d.generatedAt)}`)),
    h('div', { class: 'tiles' },
      tile(`${availableNow} of ${n.team.length}`, 'team available'),
      tile(String(n.open), 'open conversations'),
      tile(String(n.unassigned), 'unassigned', n.unassigned > 0),
      tile(String(n.awaitingReply), 'waiting for our reply', n.awaitingReply > 0),
      tile(duration(n.longestWaitSeconds), 'longest wait for a reply', (n.longestWaitSeconds ?? 0) > d.targets.firstResponseMinutes * 60)),
    team);

  const att = d.attention;
  const item = (id: string, title: string, detail: string, extra: string) => h('button', { class: 'attention-item', onclick: () => openConversation(id) },
    h('div', { class: 'row between' }, h('strong', { dir: 'auto' }, title), h('span', { class: 'meta' }, extra)),
    h('div', { class: 'preview', dir: 'auto' }, detail));
  const list = (heading: string, items: HTMLElement[], empty: string) => h('div', { class: 'attention-col' },
    h('h4', {}, heading, h('span', { class: 'count' }, String(items.length))),
    ...(items.length ? items : [h('p', { class: 'meta' }, empty)]));
  const attentionCard = h('section', { class: 'card stack' },
    h('h3', {}, 'Needs attention'),
    h('div', { class: 'attention' },
      list('Unassigned for over 5 min', att.unassigned.map((x: any) => item(x.conversationId, x.customer, x.preview ?? '', `waiting ${ago(x.since)}`)), 'Every chat has someone.'),
      list('Waiting for a reply over 5 min', att.noReply.map((x: any) => item(x.conversationId, x.customer, x.preview ?? '', `${memberName(x.assigneeId)} · ${ago(x.since)}`)), 'Nobody is waiting long.'),
      list('Low ratings', att.lowRatings.map((x: any) => item(x.conversationId, `${'★'.repeat(x.rating)}${'☆'.repeat(5 - x.rating)} ${x.customer}`, x.comment ?? 'No comment', memberName(x.assigneeId))), 'No 1 or 2 star ratings.')));

  const total = d.reasons.reduce((s: number, r: any) => s + r.count, 0);
  const maxR = Math.max(1, ...d.reasons.map((r: any) => r.count));
  const reasonsCard = h('section', { class: 'card stack' },
    h('h3', {}, 'Why customers contacted us'),
    total ? h('div', { class: 'reason-bars' }, ...d.reasons.map((r: any) => h('div', { class: 'reason-bar short', title: `${r.name}: ${r.count} of ${total}` },
      h('div', { class: 'reason-name', dir: 'auto' }, r.name, r.archived ? h('span', { class: 'meta' }, ' (deleted)') : null),
      h('div', { class: 'bar-track' }, h('div', { class: 'bar-fill', style: `width:${(100 * r.count) / maxR}%` })),
      h('div', { class: 'reason-num' }, String(r.count), h('span', { class: 'meta' }, ` · ${Math.round((100 * r.count) / total)}%`)))))
      : h('p', { class: 'meta' }, 'No conversations were resolved with a reason in this period.'));

  return h('div', { class: 'page dashboard analytics' },
    analyticsTabs(), analyticsFilters(d, true), kpiCard, nowCard,
    trendsCard(d.daily, filtered ? `Daily trends, ${filtered}` : 'Daily trends'), attentionCard, reasonsCard);
}

/** Where an agent is right now, for the table's status filter. */
function agentStatus(a: any): 'available' | 'away' | 'offline' | 'removed' {
  return a.removed ? 'removed' : !a.signedInNow ? 'offline' : a.available ? 'available' : 'away';
}
const STATUS_TEXT = { available: '● Available', away: '○ Away', offline: 'Offline', removed: 'Removed' };

/** The period shown, in words, under the Handled card. */
function periodText() {
  return an.preset === 'today' ? 'today' : an.preset === 'yesterday' ? 'yesterday'
    : an.preset === '7d' ? 'last 7 days' : an.preset === '30d' ? 'last 30 days' : rangeText();
}

/** The agents table as a CSV file, as it is shown: same filter, search and order. */
function exportAgentsCsv(rows: any[]) {
  const cell = (v: unknown) => {
    const t = v === null || v === undefined ? '' : String(v);
    return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
  };
  const head = ['Agent', 'Status', 'Handled', 'First response', 'Average response time', 'Log in', 'Available', 'Away', 'Log out', 'Tickets'];
  const lines = rows.map((a) => [
    a.name, STATUS_TEXT[agentStatus(a)].replace(/^[●○] /, ''), a.resolved,
    a.firstResponseAverageSeconds === null ? '' : duration(a.firstResponseAverageSeconds),
    a.averageResponseSeconds === null ? '' : duration(a.averageResponseSeconds),
    a.loggedInAt ? new Date(a.loggedInAt).toLocaleString() : '',
    a.availableSignedInSeconds === null ? '' : awayText(a.availableSignedInSeconds),
    a.awaySeconds === null ? '' : awayText(a.awaySeconds),
    a.signedInNow ? 'Signed in now' : a.loggedOutAt ? new Date(a.loggedOutAt).toLocaleString() : '',
    a.ticketsCreated,
  ]);
  // The byte order mark lets Excel read Arabic and other names correctly.
  const csv = '﻿' + [head, ...lines].map((r) => r.map(cell).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = h('a', { href: url, download: `agents-${an.from}${an.to !== an.from ? `-to-${an.to}` : ''}.csv` });
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function agentsTableView() {
  const d = await call<any>('GET', `/v1/analytics/agents?${analyticsQuery(false)}`);
  const q = an.search.trim().toLowerCase();
  const sortVal = (a: any, key: string) => {
    const v = key === 'name' ? a.name.toLowerCase() : key === 'sla' ? a.sla.percent : key === 'csat' ? a.csat.average : a[key];
    return v ?? (agentSort.desc ? -Infinity : Infinity);
  };
  const rows = d.agents
    .filter((a: any) => !q || a.name.toLowerCase().includes(q))
    .filter((a: any) => agentFilter === 'all' || agentStatus(a) === agentFilter)
    .sort((a: any, b: any) => {
      const x = sortVal(a, agentSort.key), y = sortVal(b, agentSort.key);
      return (x < y ? -1 : x > y ? 1 : 0) * (agentSort.desc ? -1 : 1);
    });
  const lowerBetter = ['name', 'firstResponseAverageSeconds', 'averageResponseSeconds', 'loggedInAt', 'awaySeconds'];
  const th = (key: string, label: string, hint?: string) => h('th', {
    class: 'sortable', title: hint ?? 'Sort', 'aria-sort': agentSort.key === key ? (agentSort.desc ? 'descending' : 'ascending') : 'none',
    onclick: () => { agentSort = { key, desc: agentSort.key === key ? !agentSort.desc : !lowerBetter.includes(key) }; render(); },
  }, label, agentSort.key === key ? (agentSort.desc ? ' ↓' : ' ↑') : '');
  const open = (id: string) => { an.profile = id; render(); };

  // Summary cards for the whole team.
  const t = d.team;
  const target = d.targets.firstResponseMinutes * 60;
  const card = (label: string, value: HTMLElement | string, note: HTMLElement | null, hint: string) =>
    h('div', { class: 'an-card', title: hint }, h('div', { class: 'an-card-label' }, label), h('div', { class: 'an-card-value' }, value), note);
  const cards = h('div', { class: 'an-cards' },
    card('Handled', String(t.resolved), h('div', { class: 'an-card-note' }, periodText()),
      'Conversations resolved by the team in this period.'),
    card('Avg first response', t.firstResponseAverageSeconds === null ? '—' : duration(t.firstResponseAverageSeconds),
      t.firstResponseAverageSeconds === null ? null : t.firstResponseAverageSeconds > target
        ? h('div', { class: 'an-card-note bad' }, `above ${duration(target)} target`)
        : h('div', { class: 'an-card-note good' }, `within ${duration(target)} target`),
      `Average wait for the team's first replies, ${t.firstResponses} in all. The target is set in Settings.`),
    card('Avg response time', t.averageResponseSeconds === null ? '—' : duration(t.averageResponseSeconds), null,
      `Average wait for all the team's replies, first and later ones, ${t.responses} in all.`),
    card('Agents online', h('span', {}, String(t.signedInNow), h('span', { class: 'an-card-of' }, ` of ${t.members}`)), null,
      'Agents with the inbox open right now, out of everyone on the team.'));

  const searchBox = h('label', { class: 'an-search-box' }, icon('search'),
    h('input', {
      type: 'search', placeholder: 'Search agents', value: an.search, 'aria-label': 'Search agents', class: 'an-search',
      oninput: (e: Event) => {
        const input = e.target as HTMLInputElement;
        an.search = input.value;
        const pos = input.selectionStart;
        render().then(() => { const s = document.querySelector('.an-search') as HTMLInputElement | null; s?.focus(); s?.setSelectionRange(pos, pos); });
      },
    }));
  const statusFilter = h('div', { class: 'segmented an-status', role: 'group', 'aria-label': 'Status' },
    ...([['all', 'All'], ['available', 'Available'], ['away', 'Away'], ['offline', 'Offline']] as const).map(([k, label]) =>
      h('button', { class: agentFilter === k ? 'on' : '', 'aria-pressed': String(agentFilter === k), onclick: () => { agentFilter = k; render(); } }, label)));
  const exportBtn = h('button', { class: 'an-export', onclick: () => exportAgentsCsv(rows) }, icon('download'), 'Export CSV');

  const body = rows.length ? rows.map((a: any) => h('tr', {
    class: 'clickable', tabindex: '0', onclick: () => open(a.id), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') open(a.id); },
  },
  h('td', {}, h('div', { class: 'row' }, avatar(a.name, 'sm'), h('span', { dir: 'auto' }, a.name),
    h('span', { class: `meta status-${agentStatus(a)}` }, STATUS_TEXT[agentStatus(a)]))),
  h('td', { class: 'num' }, String(a.resolved)),
  h('td', { class: 'num', title: `Average of ${a.firstResponses} first replies` }, duration(a.firstResponseAverageSeconds)),
  h('td', { class: 'num', title: `Average of ${a.responses} replies` }, duration(a.averageResponseSeconds)),
  h('td', { class: 'num' }, timeOfDay(a.loggedInAt)),
  h('td', { class: 'num' }, awayText(a.availableSignedInSeconds)),
  h('td', { class: 'num' }, awayText(a.awaySeconds)),
  h('td', { class: 'num' }, a.signedInNow ? h('span', { class: 'signed-in' }, 'Signed in now') : timeOfDay(a.loggedOutAt)),
  h('td', { class: 'num' }, String(a.ticketsCreated))))
    : [h('tr', {}, h('td', { colspan: '9', class: 'meta' }, 'No agents match.'))];
  const table = h('div', { class: 'table-scroll' }, h('table', { class: 'agents' },
    h('thead', {}, h('tr', {},
      th('name', 'Agent'),
      th('resolved', 'Handled', 'Conversations they resolved'),
      th('firstResponseAverageSeconds', 'First response', 'Average wait for the first replies they sent. Automated messages do not count.'),
      th('averageResponseSeconds', 'Average response time', 'Average wait for all their replies, first and later ones'),
      th('loggedInAt', 'Log in', 'When their inbox first connected'),
      th('availableSignedInSeconds', 'Available', 'Time switched to Available while signed in'),
      th('awaySeconds', 'Away', 'Time switched to Away while signed in'),
      th('loggedOutAt', 'Log out', 'When their inbox last disconnected: signing out or closing it'),
      th('ticketsCreated', 'Tickets', 'Tickets they created'))),
    h('tbody', {}, ...body)));
  return h('div', { class: 'page dashboard analytics' },
    analyticsTabs(), analyticsFilters(d, false, exportBtn), cards,
    h('section', { class: 'card stack' },
      h('div', { class: 'an-table-head' }, h('h3', {}, `Agents · ${rangeText()}`), h('div', { class: 'grow' }), searchBox, statusFilter),
      table,
      h('p', { class: 'meta' }, `Each reply and resolution counts for the person who gave it. Log in and Log out are recorded from ${d.presenceTrackedSince ? when(d.presenceTrackedSince) : 'now on'}. Click an agent to see their full profile.`)));
}

async function agentProfileView(userId: string) {
  const d = await call<any>('GET', `/v1/analytics/agents/${userId}?${analyticsQuery(false)}`);
  const a = d.agent;
  const back = myAnalyticsOnly() ? null : h('div', {}, h('button', { class: 'link-btn', onclick: () => { an.profile = null; render(); } }, '← All agents'));
  const head = h('section', { class: 'card an-profile-head' },
    avatar(a.name, 'lg'),
    h('div', { class: 'grow' }, h('h2', { dir: 'auto' }, a.name),
      h('div', { class: 'meta' }, `${a.role[0].toUpperCase()}${a.role.slice(1)} · ${a.removed ? 'Removed from the team' : a.available ? '● Available' : '○ Away'} · ${a.openNow} open now`),
      h('div', { class: 'meta' }, `Log in ${timeOfDay(a.loggedInAt)} · Available ${awayText(a.availableSignedInSeconds)} · Away ${awayText(a.awaySeconds)} · Log out ${logOutText(a)} · ${a.ticketsCreated} tickets created`)),
    h('span', { class: 'meta' }, rangeText()));
  const slaTag = (s: string | null) => (s ? h('span', { class: `sla-tag ${s}` }, s === 'met' ? 'Met' : 'Breached') : h('span', { class: 'meta' }, '—'));
  const openConv = (id: string) => openConversation(id);
  const rows = d.conversations.map((c: any) => h('tr', {
    class: 'clickable', tabindex: '0', title: 'Open the conversation',
    onclick: () => openConv(c.id), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') openConv(c.id); },
  },
  h('td', { dir: 'auto' }, c.customer), h('td', {}, c.app), h('td', { class: 'num' }, when(c.createdAt)),
  h('td', { class: 'num' }, String(c.replies)),
  h('td', { class: 'num', title: c.firstResponseByThem ? 'They sent the first reply' : 'A teammate sent the first reply' },
    `${duration(c.firstResponseSeconds)}${c.firstResponseSeconds !== null && !c.firstResponseByThem ? ' *' : ''}`),
  h('td', { class: 'num', title: c.resolvedByThem ? 'They resolved it' : '' },
    `${duration(c.resolutionSeconds)}${c.resolutionSeconds !== null && !c.resolvedByThem ? ' *' : ''}`),
  h('td', { class: 'num' }, slaTag(c.sla)),
  h('td', { class: 'num' }, c.rating ? `${'★'.repeat(c.rating)}${'☆'.repeat(5 - c.rating)}` : '—'),
  h('td', { class: 'num' }, [c.reopened ? 'Reopened' : '', c.transfers ? `${c.transfers} transfer${c.transfers > 1 ? 's' : ''}` : '', c.status === 'open' ? 'Open' : '']
    .filter(Boolean).join(' · ') || '—')));
  const convCard = h('section', { class: 'card stack' },
    h('div', { class: 'row between' }, h('h3', {}, 'Conversations behind these figures'),
      h('span', { class: 'meta' }, d.conversationCount > d.conversations.length ? `Latest ${d.conversations.length} of ${d.conversationCount}` : `${d.conversationCount} conversations`)),
    d.conversations.length ? h('div', { class: 'table-scroll' }, h('table', { class: 'agents convs' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Customer'), h('th', {}, 'Channel'), h('th', {}, 'Started'), h('th', {}, 'Their replies'),
        h('th', {}, 'First response'), h('th', {}, 'Resolution'), h('th', {}, 'SLA'), h('th', {}, 'Rating'), h('th', {}, 'Notes'))),
      h('tbody', {}, ...rows))) : h('p', { class: 'meta' }, 'No conversations in this period.'),
    h('p', { class: 'meta' }, '* done by a teammate in a conversation they also worked on. Click a row to open the conversation.'));
  return h('div', { class: 'page dashboard analytics' },
    analyticsTabs(), back, analyticsFilters(d, false), head,
    h('section', { class: 'card stack' }, h('h3', {}, myAnalyticsOnly() ? 'Your performance' : 'Performance'),
      kpiTiles(d.totals, d.previous, d, { team: false }),
      h('p', { class: 'meta' }, 'Arrows compare with the same length of time just before. Volume is one figure among several: speed, targets met and ratings matter as much.')),
    trendsCard(d.daily, 'Daily trends'), convCard);
}

async function settingsView() {
  const apps = await call<any[]>('GET', '/v1/apps');
  const secretBox = lastSecret ? h('div', { class: 'notice' },
    h('strong', {}, 'Copy this signing secret now. It will not be shown again. '),
    h('div', {}, `Key ID: ${lastSecret.kid}`), h('div', {}, h('code', {}, lastSecret.secret)),
    h('div', {}, 'It belongs on your server only, never in your web page or mobile app.')) : null;

  const appCards = apps.map((a) => h('div', { class: 'card stack' },
    h('h3', {}, `${a.name} (${a.platform})`),
    h('div', {}, 'Widget key: ', h('code', {}, a.widgetKey)),
    h('form', {
      class: 'row',
      onsubmit: async (e: Event) => {
        e.preventDefault();
        const v = (new FormData(e.target as HTMLFormElement).get('domains') as string).split(',').map((s) => s.trim()).filter(Boolean);
        await call('PATCH', `/v1/apps/${a.id}`, { allowedDomains: v }).catch((err) => alert(err.message));
        render();
      },
    }, h('label', {}, 'Allowed domains '), h('input', { name: 'domains', value: a.allowedDomains.join(', '), size: 40 }), h('button', { type: 'submit' }, 'Save')),
    h('table', {}, h('tr', {}, h('th', {}, 'Signing key'), h('th', {}, 'Created'), h('th', {}, 'Last used'), h('th', {}, '')),
      ...a.keys.map((k: any) => h('tr', {}, h('td', {}, h('code', {}, k.kid)), h('td', {}, when(k.created_at)), h('td', {}, when(k.last_used_at)),
        h('td', {}, k.revoked_at ? 'revoked' : h('button', {
          onclick: async () => {
            if (!confirm('Revoke this key? Every widget session it started ends now.')) return;
            await call('DELETE', `/v1/apps/${a.id}/keys/${k.kid}`).catch((err) => alert(err.message));
            render();
          },
        }, 'Revoke'))))),
    h('button', {
      onclick: async () => {
        try { lastSecret = await call('POST', `/v1/apps/${a.id}/keys`); } catch (err) { alert((err as Error).message); }
        render();
      },
    }, 'Create new key (for rotation)'),
    h('details', {}, h('summary', {}, 'Embed code'), h('pre', {},
      `<script src="${location.origin}/static/widget.js"></script>\n<script>\n  Widget.init({\n    widgetKey: '${a.widgetKey}',\n    getIdentityToken: async () => {\n      const res = await fetch('/support/identity-token', { credentials: 'include' });\n      return res.ok ? (await res.json()).token : null;\n    },\n  });\n</script>`))));

  const newApp = h('form', {
    class: 'card stack',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target as HTMLFormElement)) as Record<string, string>;
      try {
        const res = await call('POST', '/v1/apps', {
          name: d.name, platform: d.platform,
          allowedDomains: d.domains.split(',').map((s) => s.trim()).filter(Boolean),
          requireIdentity: d.requireIdentity === 'on',
        });
        lastSecret = res.signingKey;
      } catch (err) { alert((err as Error).message); }
      render();
    },
  }, h('h3', {}, 'Register an app'),
  h('input', { name: 'name', placeholder: 'App name', required: true, 'aria-label': 'App name' }),
  h('select', { name: 'platform', 'aria-label': 'Platform' }, h('option', { value: 'web' }, 'Web'), h('option', { value: 'ios' }, 'iOS'), h('option', { value: 'android' }, 'Android')),
  h('input', { name: 'domains', placeholder: 'Allowed domains, e.g. app.example.com, localhost:4000', 'aria-label': 'Allowed domains' }),
  h('label', { class: 'row' }, h('input', { type: 'checkbox', name: 'requireIdentity' }), 'Require signed-in customers (no guests)'),
  h('button', { class: 'primary', type: 'submit' }, 'Create app'));

  // The link is shown once, right after inviting; the admin sends it privately
  // (WhatsApp, SMS). It works for that email only and expires after 7 days.
  const inviteResult = h('div', { class: 'invite-link', hidden: true });
  const invite = h('form', {
    class: 'card stack',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const form = e.target as HTMLFormElement;
      const d = Object.fromEntries(new FormData(form));
      try {
        const res = await call('POST', '/v1/invitations', d);
        const link = h('input', { type: 'text', readOnly: true, value: res.inviteUrl, 'aria-label': 'Invitation link', onfocus: (ev: Event) => (ev.target as HTMLInputElement).select() }) as HTMLInputElement;
        const copy = h('button', {
          type: 'button', class: 'primary',
          onclick: async () => {
            try { await navigator.clipboard.writeText(res.inviteUrl); } catch { link.select(); document.execCommand('copy'); }
            copy.textContent = 'Copied ✓';
            setTimeout(() => { copy.textContent = 'Copy link'; }, 2000);
          },
        }, 'Copy link');
        inviteResult.replaceChildren(
          h('p', {}, h('strong', {}, `Invitation for ${String(d.email)} (${String(d.role)})`)),
          h('div', { class: 'row' }, link, copy),
          h('p', { class: 'muted' }, 'Send this link privately, for example by WhatsApp. It works only for this email and expires in 7 days. It is shown only now: if it gets lost, invite the same email again.'));
        inviteResult.hidden = false;
        form.reset();
      } catch (err) { alert((err as Error).message); }
    },
  }, h('h3', {}, 'Invite a teammate'),
  h('input', { name: 'email', type: 'email', placeholder: 'Email', required: true, 'aria-label': 'Email' }),
  h('select', { name: 'role', 'aria-label': 'Role' }, h('option', { value: 'agent' }, 'Agent'), h('option', { value: 'admin' }, 'Admin')),
  h('button', { type: 'submit' }, 'Create invitation'), inviteResult);

  // Owners change roles; you can remove anyone below your own role, never the owner or yourself.
  const rank: Record<string, number> = { agent: 1, admin: 2, owner: 3 };
  const myRank = rank[auth!.role];
  const team = h('div', { class: 'card' }, h('h3', {}, 'Team'),
    h('table', {}, ...members.map((m) => h('tr', {},
      h('td', {}, m.name), h('td', {}, m.email),
      h('td', {}, auth!.role === 'owner' && m.role !== 'owner'
        ? h('select', {
          'aria-label': `Role of ${m.name}`,
          onchange: async (e: Event) => {
            await call('PATCH', `/v1/members/${m.id}`, { role: (e.target as HTMLSelectElement).value }).catch((err) => alert(err.message));
            await loadLookups();
            render();
          },
        }, ...['admin', 'agent'].map((r) => h('option', { value: r, selected: r === m.role }, r)))
        : m.role),
      h('td', {}, m.is_available ? 'available' : ''),
      h('td', {}, m.id !== auth!.userId && m.role !== 'owner' && rank[m.role] < myRank
        ? h('button', {
          onclick: async () => {
            if (!confirm(`Remove ${m.name} from this workspace? They lose access immediately and their open conversations become unassigned.`)) return;
            try {
              const res = await call('DELETE', `/v1/members/${m.id}`);
              if (res.conversationsUnassigned) alert(`${res.conversationsUnassigned} conversation(s) are now unassigned.`);
            } catch (err) { alert((err as Error).message); }
            await loadLookups();
            render();
          },
        }, 'Remove')
        : null)))));

  const audit = await call<any[]>('GET', '/v1/audit-logs').catch(() => []);
  const auditCard = h('details', { class: 'card' }, h('summary', {}, 'Audit log'),
    h('table', {}, ...audit.slice(0, 50).map((a) => h('tr', {}, h('td', {}, when(a.created_at)), h('td', {}, a.action),
      h('td', {}, a.actor_user_id ? memberName(a.actor_user_id) : 'System'), h('td', {}, h('code', {}, JSON.stringify(a.data)))))));

  const [ws, csat, freshReasons] = await Promise.all([
    call('GET', '/v1/workspace'), call('GET', '/v1/reports/csat?days=30'), call('GET', '/v1/contact-reasons').catch(() => reasons),
  ]);
  reasons = freshReasons;

  return h('div', { class: 'page' },
    h('h2', {}, 'Satisfaction, last 30 days'), csatCard(csat),
    h('h2', { id: 'contact-reasons' }, 'Contact reasons'), reasonsCard(),
    h('h2', { id: 'groups' }, 'Groups'), groupsCard(apps),
    h('h2', {}, 'Chat settings'), workspaceForm(ws),
    h('h2', {}, 'Saved replies'), repliesCard(),
    h('h2', {}, 'Labels'), labelsCard(),
    h('h2', {}, 'Apps'), secretBox, ...appCards, newApp,
    h('h2', {}, 'Team'), invite, team, auditCard);
}

function csatCard(r: any) {
  if (!r.responses) return h('div', { class: 'card' }, 'No ratings yet. Customers are asked to rate a conversation when it is resolved.');
  return h('div', { class: 'card stack' },
    h('div', { class: 'row kpis' },
      h('div', {}, h('div', { class: 'kpi' }, `${r.satisfiedPercent}%`), 'satisfied (4 or 5 stars)'),
      h('div', {}, h('div', { class: 'kpi' }, String(r.average)), 'average out of 5'),
      h('div', {}, h('div', { class: 'kpi' }, String(r.responses)), 'ratings')),
    h('table', {}, ...r.recent.map((x: any) => h('tr', {},
      h('td', {}, stars(x.rating)), h('td', {}, x.customerName ?? 'Guest'), h('td', {}, x.comment ?? ''),
      h('td', {}, memberName(x.assigneeId)), h('td', {}, when(x.createdAt))))));
}

const DAY_NAMES: Array<[string, string]> = [['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday']];

function workspaceForm(ws: any) {
  const bh = ws.businessHours as { timezone: string; days: Record<string, Array<{ start: string; end: string }>> } | null;
  const always = h('input', { type: 'checkbox', name: 'always', checked: !bh }) as HTMLInputElement;
  const tz = h('input', { name: 'timezone', value: bh?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone, 'aria-label': 'Time zone', size: 24 });
  const rows = DAY_NAMES.map(([key, label]) => {
    const range = bh?.days[key]?.[0];
    const isOpen = bh ? !!range : !['sat', 'sun'].includes(key);
    return h('tr', {},
      h('td', {}, h('label', { class: 'row' }, h('input', { type: 'checkbox', name: `${key}_open`, checked: isOpen }), label)),
      h('td', {}, h('input', { type: 'time', name: `${key}_start`, value: range?.start ?? '09:00', 'aria-label': `${label} opens` })),
      h('td', {}, h('input', { type: 'time', name: `${key}_end`, value: range?.end ?? '17:00', 'aria-label': `${label} closes` })));
  });
  const hoursTable = h('table', { hidden: !bh }, ...rows);
  always.addEventListener('change', () => { hoursTable.hidden = always.checked; tz.hidden = always.checked; });
  tz.hidden = !bh;
  const saved = h('span', { class: 'meta' });

  return h('form', {
    class: 'card stack',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const f = new FormData(e.target as HTMLFormElement);
      const businessHours = always.checked ? null : {
        timezone: String(f.get('timezone')),
        days: Object.fromEntries(DAY_NAMES.map(([k]) => [k,
          f.get(`${k}_open`) ? [{ start: String(f.get(`${k}_start`)), end: String(f.get(`${k}_end`)) }] : []])),
      };
      try {
        await call('PATCH', '/v1/workspace', {
          greeting: String(f.get('greeting')), awayMessage: String(f.get('awayMessage')),
          csatEnabled: !!f.get('csatEnabled'), businessHours,
          autoAssign: !!f.get('autoAssign'),
          maxOpenPerAgent: f.get('maxOpenPerAgent') ? Number(f.get('maxOpenPerAgent')) : null,
          slaFirstResponseMinutes: Number(f.get('slaFirstResponseMinutes')),
          slaResolutionMinutes: Math.round(Number(f.get('slaResolutionHours')) * 60),
          agentAnalyticsEnabled: !!f.get('agentAnalyticsEnabled'),
        });
        wsSettings = await call('GET', '/v1/workspace');
        saved.textContent = 'Saved.';
      } catch (err) { alert((err as Error).message); }
    },
  },
  h('label', { class: 'stack' }, 'Greeting shown when a chat opens', h('input', { name: 'greeting', value: ws.greeting, required: true })),
  h('label', { class: 'stack' }, 'Away message, sent automatically outside business hours or when nobody is available',
    h('textarea', { name: 'awayMessage', value: ws.awayMessage, required: true, rows: 2 })),
  h('label', { class: 'row' }, h('input', { type: 'checkbox', name: 'csatEnabled', checked: ws.csatEnabled }), 'Ask customers to rate resolved conversations'),
  h('h3', {}, 'Distributing conversations'),
  h('label', { class: 'row' }, h('input', { type: 'checkbox', name: 'autoAssign', checked: ws.autoAssign }),
    'Assign new conversations automatically to the available teammate with the fewest open conversations'),
  h('label', { class: 'stack' }, 'Most open conversations per teammate (leave empty for no limit). When everyone is full, new conversations wait in Unassigned.',
    h('input', { type: 'number', name: 'maxOpenPerAgent', min: '1', max: '100', value: ws.maxOpenPerAgent ?? '', style: 'max-width:120px' })),
  h('h3', {}, 'Business hours'),
  h('label', { class: 'row' }, always, 'Always open'),
  tz, hoursTable,
  h('h3', {}, 'Service targets and analytics'),
  h('p', { class: 'meta' }, 'Targets decide when a conversation counts as "SLA met". With business hours set, time outside them is not counted.'),
  h('div', { class: 'row wrap' },
    h('label', { class: 'stack' }, 'First reply within (minutes)',
      h('input', { type: 'number', name: 'slaFirstResponseMinutes', min: '1', max: '10080', required: true, value: ws.slaFirstResponseMinutes ?? 5, style: 'max-width:140px' })),
    h('label', { class: 'stack' }, 'Resolved within (hours)',
      h('input', { type: 'number', name: 'slaResolutionHours', min: '0.25', max: '720', step: '0.25', required: true, value: (ws.slaResolutionMinutes ?? 1440) / 60, style: 'max-width:140px' }))),
  h('label', { class: 'row' }, h('input', { type: 'checkbox', name: 'agentAnalyticsEnabled', checked: !!ws.agentAnalyticsEnabled }),
    'Let agents see their own performance (never their teammates)'),
  h('div', { class: 'row' }, h('button', { class: 'primary', type: 'submit' }, 'Save chat settings'), saved));
}

function repliesCard() {
  const list = h('table', {}, ...replies.map((r) => h('tr', {},
    h('td', {}, h('code', {}, `/${r.shortcut}`)), h('td', {}, h('strong', {}, r.title)), h('td', { class: 'pre' }, r.body),
    h('td', {}, h('button', {
      onclick: async () => {
        if (!confirm(`Delete the saved reply "${r.title}"?`)) return;
        await call('DELETE', `/v1/canned-responses/${r.id}`).catch((err) => alert(err.message));
        await loadLookups();
        render();
      },
    }, 'Delete')))));
  const form = h('form', {
    class: 'stack',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target as HTMLFormElement));
      try {
        await call('POST', '/v1/canned-responses', d);
        await loadLookups();
        render();
      } catch (err) { alert((err as Error).message); }
    },
  },
  h('div', { class: 'row' },
    h('input', { name: 'shortcut', placeholder: 'shortcut, e.g. refund', required: true, pattern: '[a-z0-9_-]{1,32}', 'aria-label': 'Shortcut' }),
    h('input', { name: 'title', placeholder: 'Title', required: true, 'aria-label': 'Title' })),
  h('textarea', { name: 'body', rows: 3, required: true, 'aria-label': 'Reply text', placeholder: 'Hi {{customer.name}}, ... You can use {{customer.name}}, {{customer.email}} and {{agent.name}}.' }),
  h('button', { type: 'submit' }, 'Add saved reply'));
  return h('div', { class: 'card stack' }, replies.length ? list : h('p', { class: 'meta' }, 'No saved replies yet.'), form);
}

function labelsCard() {
  const chips = h('div', { class: 'row' }, ...labels.map((l) => labelChip(l, async () => {
    if (!confirm(`Delete the label "${l.name}"? It is removed from every conversation.`)) return;
    await call('DELETE', `/v1/labels/${l.id}`).catch((err) => alert(err.message));
    await loadLookups();
    render();
  })));
  const form = h('form', {
    class: 'row',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target as HTMLFormElement));
      try {
        await call('POST', '/v1/labels', d);
        await loadLookups();
        render();
      } catch (err) { alert((err as Error).message); }
    },
  },
  h('input', { name: 'name', placeholder: 'Label name, e.g. billing', required: true, maxLength: 50, 'aria-label': 'Label name' }),
  h('select', { name: 'color', 'aria-label': 'Colour' }, ...['gray', 'blue', 'green', 'yellow', 'orange', 'red', 'purple'].map((c) => h('option', { value: c }, c))),
  h('button', { type: 'submit' }, 'Add label'));
  return h('div', { class: 'card stack' }, labels.length ? chips : h('p', { class: 'meta' }, 'No labels yet.'), form);
}

function reasonsCard() {
  const isAdmin = auth!.role !== 'agent';
  const refresh = async () => { await loadLookups(); render(); };
  const rows = reasons.map((r) => h('tr', {},
    h('td', { dir: 'auto' }, r.name),
    h('td', { class: 'meta' }, `${r.usedLast30Days} in the last 30 days`),
    isAdmin ? h('td', { class: 'row end' },
      h('button', {
        onclick: async () => {
          const name = prompt('Edit this reason', r.name)?.trim();
          if (!name || name === r.name) return;
          await call('PATCH', `/v1/contact-reasons/${r.id}`, { name }).catch((err) => alert(err.message));
          await refresh();
        },
      }, 'Edit'),
      h('button', {
        onclick: async () => {
          if (!confirm(`Delete the reason "${r.name}"? Agents can no longer choose it. Conversations already resolved with it keep it.`)) return;
          await call('DELETE', `/v1/contact-reasons/${r.id}`).catch((err) => alert(err.message));
          await refresh();
        },
      }, 'Delete')) : null));
  const form = isAdmin ? h('form', {
    class: 'row',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target as HTMLFormElement));
      try { await call('POST', '/v1/contact-reasons', d); await refresh(); } catch (err) { alert((err as Error).message); }
    },
  },
  h('input', { name: 'name', placeholder: 'Reason, e.g. Payment problem', required: true, maxLength: 100, 'aria-label': 'Reason name', dir: 'auto' }),
  h('button', { type: 'submit' }, 'Add reason')) : null;
  return h('div', { class: 'card stack' },
    h('p', { class: 'meta' }, reasons.length
      ? 'When an agent resolves a conversation, they must choose one of these reasons.'
      : 'No reasons yet. Once you add some, agents must choose one when they resolve a conversation.'),
    reasons.length ? h('table', {}, ...rows) : null,
    form);
}

/**
 * Groups: which agents work each group, and which apps' new chats start in it.
 * Once a group has agents, only they get its chats.
 */
function groupsCard(appList: Array<{ id: string; name: string }>) {
  const isAdmin = auth!.role !== 'agent';
  const refresh = async () => { await loadLookups(); render(); };
  const save = async (g: { id: string }, body: Record<string, unknown>) => {
    try { await call('PATCH', `/v1/groups/${g.id}`, body); } catch (err) { alert((err as Error).message); }
    await refresh();
  };
  const cards = groups.map((g) => h('div', { class: 'group-card stack' },
    h('div', { class: 'row between' },
      h('strong', { dir: 'auto' }, g.name),
      isAdmin ? h('div', { class: 'row' },
        h('button', {
          onclick: async () => {
            const name = prompt('Rename this group', g.name)?.trim();
            if (name && name !== g.name) await save(g, { name });
          },
        }, 'Rename'),
        h('button', {
          onclick: async () => {
            if (!confirm(`Delete the group "${g.name}"? Its chats are left without a group.`)) return;
            await call('DELETE', `/v1/groups/${g.id}`).catch((err) => alert(err.message));
            await refresh();
          },
        }, 'Delete')) : null),
    h('div', { class: 'meta' }, 'Agents'),
    h('div', { class: 'row wrap' }, ...members.map((m) => h('label', { class: 'check' },
      h('input', {
        type: 'checkbox', checked: g.memberIds.includes(m.id), disabled: !isAdmin,
        onchange: (e: Event) => {
          const on = (e.target as HTMLInputElement).checked;
          void save(g, { memberIds: on ? [...g.memberIds, m.id] : g.memberIds.filter((x) => x !== m.id) });
        },
      }), m.name))),
    appList.length ? h('div', { class: 'meta' }, 'New chats from') : null,
    appList.length ? h('div', { class: 'row wrap' }, ...appList.map((a) => h('label', { class: 'check' },
      h('input', {
        type: 'checkbox', checked: g.appIds.includes(a.id), disabled: !isAdmin,
        onchange: (e: Event) => {
          const on = (e.target as HTMLInputElement).checked;
          void save(g, { appIds: on ? [...g.appIds, a.id] : g.appIds.filter((x) => x !== a.id) });
        },
      }), a.name))) : null));
  const form = isAdmin ? h('form', {
    class: 'row',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target as HTMLFormElement));
      try { await call('POST', '/v1/groups', d); await refresh(); } catch (err) { alert((err as Error).message); }
    },
  },
  h('input', { name: 'name', placeholder: 'Group, e.g. Payments', required: true, maxLength: 60, 'aria-label': 'Group name', dir: 'auto' }),
  h('button', { type: 'submit' }, 'Add group')) : null;
  return h('div', { class: 'card stack' },
    h('p', { class: 'meta' }, 'Each chat belongs to a group, and goes only to the agents ticked in that group; a group with no agents is open to everyone. When an agent moves a chat to a group they are not in, it leaves their inbox and goes to the agents of that group. Agents move a chat from the chat header.'),
    ...cards, form);
}

void boot();
