// RD platform dashboard: for the people who run RD, not for client teams.
// Overview of every client workspace and management of each team.
// Plain DOM. Text is always set with textContent (via h); the only innerHTML
// is the fixed icon strings below.

type Child = Node | string | null | undefined | false;
type Props = Record<string, any>;

function h(tag: string, props: Props = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = v;
    else if (k in el) (el as any)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

const ICONS: Record<string, string> = {
  overview: '<path d="M4 13h6V4H4v9Zm0 7h6v-5H4v5Zm10 0h6v-9h-6v9Zm0-16v5h6V4h-6Z"/>',
  workspaces: '<path d="M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7Z"/>',
  team: '<path d="M16 11a3 3 0 1 0-3-3 3 3 0 0 0 3 3Zm-8 0a3 3 0 1 0-3-3 3 3 0 0 0 3 3Zm0 2c-2.7 0-6 1.3-6 3.5V19h12v-2.5C14 14.3 10.7 13 8 13Zm8 0c-.3 0-.7 0-1 .1a4.4 4.4 0 0 1 2 3.4V19h5v-2.5c0-2.2-3.3-3.5-6-3.5Z"/>',
  online: '<path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm-1.2 14.2-4-4 1.4-1.4 2.6 2.6 5.6-5.6 1.4 1.4-7 7Z"/>',
  waiting: '<path d="M12 2a10 10 0 1 0 10 10A10 10 0 0 0 12 2Zm1 10.6 3.2 1.9-.8 1.3L11 13V7h2v5.6Z"/>',
  chat: '<path d="M4 4h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8l-4 4V6a2 2 0 0 1 2-2Z"/>',
  plus: '<path d="M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6V5Z"/>',
  search: '<path d="M15.5 14h-.8l-.3-.3A6.5 6.5 0 1 0 14 15.5l.3.3v.8l5 5 1.5-1.5-5.3-5.1Zm-6 0A4.5 4.5 0 1 1 14 9.5 4.5 4.5 0 0 1 9.5 14Z"/>',
  close: '<path d="M6.4 5 5 6.4 10.6 12 5 17.6 6.4 19l5.6-5.6 5.6 5.6 1.4-1.4-5.6-5.6L19 6.4 17.6 5 12 10.6 6.4 5Z"/>',
  logout: '<path d="M10 17l1.4-1.4L8.8 13H20v-2H8.8l2.6-2.6L10 7l-5 5 5 5ZM4 5h8V3H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h8v-2H4V5Z"/>',
  alert: '<path d="M1 21h22L12 2 1 21Zm12-3h-2v-2h2v2Zm0-4h-2v-4h2v4Z"/>',
  link: '<path d="M10.6 13.4a1 1 0 0 1 0-1.4l3-3a3 3 0 0 1 4.2 4.2l-2 2-1.4-1.4 2-2a1 1 0 0 0-1.4-1.4l-3 3a1 1 0 0 1-1.4 0ZM13.4 10.6a1 1 0 0 1 0 1.4l-3 3a3 3 0 0 1-4.2-4.2l2-2 1.4 1.4-2 2a1 1 0 1 0 1.4 1.4l3-3a1 1 0 0 1 1.4 0Z"/>',
  accounts: '<path d="M12 12a4 4 0 1 0-4-4 4 4 0 0 0 4 4Zm0 2c-3.3 0-8 1.7-8 5v1h16v-1c0-3.3-4.7-5-8-5Z"/>',
  edit: '<path d="M4 17.2V20h2.8l8.3-8.3-2.8-2.8L4 17.2Zm13.7-7.5a1 1 0 0 0 0-1.4l-2-2a1 1 0 0 0-1.4 0l-1.5 1.5 2.8 2.8 2.1-1.9Z"/>',
  back: '<path d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20v-2Z"/>',
};
function icon(name: string, cls = 'ico') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', cls);
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('fill', 'currentColor');
  svg.innerHTML = ICONS[name];
  return svg;
}

// ------------------------------------------------------------------ types and state

interface Workspace {
  id: string; name: string; createdAt: string; members: number; admins: number; agents: number; available: number;
  pendingInvites: number; apps: number; openConversations: number; unassigned: number; lastMessageAt: string | null;
}
interface Member { id: string; name: string; email: string; role: string; available: boolean; openConversations: number; joinedAt: string }
interface Invitation { id: string; email: string; role: string; createdAt: string; expiresAt: string }
interface Team { workspace: { id: string; name: string }; members: Member[]; invitations: Invitation[] }
interface Activity {
  id: string; action: string; at: string;
  actor: { name: string; platform: boolean } | null; target: { name: string; email: string } | null;
  data: { name?: string; email?: string; role?: string; from?: string; to?: string; fields?: string[]; conversationsUnassigned?: number };
}
interface Account {
  id: string; name: string; email: string; createdAt: string; platformAdmin: boolean;
  memberships: Array<{ workspaceId: string; workspaceName: string; role: string; available: boolean; joinedAt: string }>;
}
type Route = { page: 'overview' } | { page: 'workspaces' } | { page: 'accounts' } | { page: 'workspace'; id: string; tab: 'team' | 'invitations' | 'activity' };

const app = document.getElementById('app')!;
const KEY = 'platform_auth';
let auth: { token: string; name: string; email: string } | null = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
let workspaces: Workspace[] = [];
let team: Team | null = null;
let activity: Activity[] = [];
let route: Route = parseRoute();
// Table filters, kept while moving between tabs.
let memberQuery = '';
let roleFilter: 'all' | 'admin' | 'agent' = 'all';
let wsQuery = '';
let accounts: Account[] = [];
let accountQuery = '';
let accountCompany = 'all';

const ERRORS: Record<string, string> = {
  invalid_credentials: 'Wrong email or password, or this account is not a platform admin.',
  too_many_attempts: 'Too many attempts. Wait 15 minutes and try again.',
  already_a_member: 'This person is already on the team.',
  cannot_change_owner: "The workspace owner's role cannot be changed.",
  cannot_remove_owner: 'The workspace owner cannot be removed.',
  not_found: 'Not found. It may have been removed.',
};

async function call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth.token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && auth) { signOut(); throw new Error('Your session ended. Sign in again.'); }
  if (!res.ok) throw new Error(ERRORS[data.error] ?? data.error ?? `HTTP ${res.status}`);
  return data;
}

// ------------------------------------------------------------------ small helpers

function toast(text: string, kind: 'ok' | 'error' = 'ok') {
  document.querySelector('.toast')?.remove();
  const t = h('div', { class: `toast ${kind}`, role: 'status' }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 3000);
}
const fail = (err: unknown) => toast((err as Error).message, 'error');
const date = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
function ago(iso?: string | null) {
  if (!iso) return 'Never';
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'Just now';
  if (min < 60) return `${min} min ago`;
  if (min < 1440) return `${Math.round(min / 60)} h ago`;
  if (min < 43200) return `${Math.round(min / 1440)} d ago`;
  return date(iso);
}
const PALETTE = ['#2563eb', '#7c3aed', '#db2777', '#ea580c', '#059669', '#0891b2', '#4f46e5', '#b45309'];
function avatar(name: string, size: 'sm' | 'md' | 'lg' = 'md', square = false) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  const initials = name.trim().split(/\s+/).slice(0, 2).map((p) => [...p][0] ?? '').join('').toUpperCase() || '?';
  return h('span', { class: `av ${size}${square ? ' sq' : ''}`, style: `--c:${PALETTE[hash % PALETTE.length]}`, 'aria-hidden': 'true' }, initials);
}
const roleLabel = (r: string) => (r === 'owner' ? 'Owner' : r === 'admin' ? 'Admin' : 'Agent');

function parseRoute(): Route {
  const [, page, id, tab] = location.hash.split('/');
  if (page === 'ws' && id) return { page: 'workspace', id, tab: tab === 'invitations' || tab === 'activity' ? tab : 'team' };
  if (page === 'workspaces') return { page: 'workspaces' };
  if (page === 'accounts') return { page: 'accounts' };
  return { page: 'overview' };
}
function go(hash: string) {
  if (location.hash === hash) void load();
  else location.hash = hash;
}
window.addEventListener('hashchange', () => { route = parseRoute(); void load(); });

// ------------------------------------------------------------------ modal and side panel

function overlay(kind: 'modal' | 'drawer', content: HTMLElement) {
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
  const wrap = h('div', { class: `overlay is-${kind}`, onclick: (e: Event) => { if (e.target === wrap) close(); } },
    h('div', { class: 'panel', role: 'dialog', 'aria-modal': 'true' }, content));
  document.addEventListener('keydown', onKey);
  document.body.append(wrap);
  (wrap.querySelector('input, select, button.primary') as HTMLElement | null)?.focus();
  return close;
}

function confirmBox(opts: { title: string; body: string; action: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: boolean) => { if (!done) { done = true; close(); resolve(v); } };
    const close = overlay('modal', h('div', { class: 'modal-body' },
      h('h3', {}, opts.title),
      h('p', { class: 'muted' }, opts.body),
      h('div', { class: 'modal-actions' },
        h('button', { onclick: () => finish(false) }, 'Cancel'),
        h('button', { class: opts.danger ? 'primary danger-fill' : 'primary', onclick: () => finish(true) }, opts.action))));
    // Closing with Escape or a click outside counts as Cancel.
    const obs = new MutationObserver(() => { if (!document.body.contains(document.querySelector('.overlay'))) { obs.disconnect(); finish(false); } });
    obs.observe(document.body, { childList: true });
  });
}

function newWorkspaceModal() {
  const name = h('input', { name: 'name', required: true, maxLength: 200, placeholder: 'e.g. Mirsal', autocomplete: 'off' }) as HTMLInputElement;
  const close = overlay('modal', h('form', {
    class: 'modal-body',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      try {
        const created = await call<{ id: string }>('POST', '/v1/platform/workspaces', { name: name.value });
        close();
        toast('Workspace created. Add its team leader next.');
        go(`#/ws/${created.id}/team`);
        setTimeout(() => addMemberDrawer(created.id, 'admin'), 300);
      } catch (err) { fail(err); }
    },
  },
  h('h3', {}, 'New client workspace'),
  h('p', { class: 'muted' }, "One workspace per client company. Its team, chats and settings are kept separate from every other client's."),
  h('label', { class: 'field' }, h('span', {}, 'Company name'), name),
  h('div', { class: 'modal-actions' },
    h('button', { type: 'button', onclick: () => close() }, 'Cancel'),
    h('button', { class: 'primary', type: 'submit' }, 'Create workspace'))));
}

function renameModal(w: Workspace) {
  const name = h('input', { name: 'name', required: true, maxLength: 200, value: w.name, autocomplete: 'off', dir: 'auto' }) as HTMLInputElement;
  const close = overlay('modal', h('form', {
    class: 'modal-body',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      try {
        await call('PATCH', `/v1/platform/workspaces/${w.id}`, { name: name.value });
        close();
        toast('Workspace renamed.');
        await refreshData();
      } catch (err) { fail(err); }
    },
  },
  h('h3', {}, 'Rename workspace'),
  h('p', { class: 'muted' }, 'The company name shown here and to its team. Chats, team and settings stay as they are.'),
  h('label', { class: 'field' }, h('span', {}, 'Company name'), name),
  h('div', { class: 'modal-actions' },
    h('button', { type: 'button', onclick: () => close() }, 'Cancel'),
    h('button', { class: 'primary', type: 'submit' }, 'Save'))));
  name.select();
}

/** Reads one or many addresses: one per line, or separated by commas, semicolons or spaces. */
function parseEmails(text: string) {
  const all = text.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const e of all) {
    const key = e.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? valid : invalid).push(e);
  }
  return { valid, invalid };
}

function copyButton(text: string, label = 'Copy link') {
  const btn = h('button', {
    type: 'button', class: 'primary',
    onclick: async () => {
      try { await navigator.clipboard.writeText(text); } catch {
        const t = h('textarea', { value: text }) as HTMLTextAreaElement;
        document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
      }
      btn.replaceChildren('Copied ✓');
      setTimeout(() => btn.replaceChildren(icon('link', 'ico sm'), label), 2000);
    },
  }, icon('link', 'ico sm'), label);
  return btn;
}

function addMemberDrawer(wsId: string, defaultRole: 'admin' | 'agent' = 'agent') {
  const ws = workspaces.find((w) => w.id === wsId);
  const body = h('div', { class: 'drawer-body' });
  const roleCard = (value: 'admin' | 'agent', title: string, text: string) => h('label', { class: 'role-card' },
    h('input', { type: 'radio', name: 'role', value, checked: value === defaultRole }),
    h('span', {}, h('strong', {}, title), h('span', { class: 'muted' }, text)));

  const showForm = () => {
    const emails = h('textarea', {
      name: 'emails', required: true, rows: 4, autocomplete: 'off', spellcheck: false,
      placeholder: 'sara@mirsal.com\nali@mirsal.com\nnoor@mirsal.com',
    }) as HTMLTextAreaElement;
    const counter = h('span', { class: 'muted small' }, 'One address per line, or separated by commas. Up to 50 at once.');
    emails.addEventListener('input', () => {
      const { valid, invalid } = parseEmails(emails.value);
      counter.textContent = !valid.length && !invalid.length ? 'One address per line, or separated by commas. Up to 50 at once.'
        : `${valid.length} ${valid.length === 1 ? 'person' : 'people'}${invalid.length ? ` · ${invalid.length} not a valid email: ${invalid.slice(0, 3).join(', ')}` : ''}`;
      counter.className = invalid.length ? 'small error-text' : 'muted small';
    });
    const submit = h('button', { class: 'primary', type: 'submit' }, 'Create invitations') as HTMLButtonElement;
    const form = h('form', {
      class: 'stack-lg',
      onsubmit: async (e: Event) => {
        e.preventDefault();
        const role = (new FormData(form as HTMLFormElement).get('role') as string) ?? 'agent';
        const { valid, invalid } = parseEmails(emails.value);
        if (invalid.length) return toast(`Fix these first: ${invalid.join(', ')}`, 'error');
        if (!valid.length) return;
        if (valid.length > 50) return toast('At most 50 people at once.', 'error');
        submit.disabled = true;
        const results: Array<{ email: string; url?: string; error?: string }> = [];
        for (const [i, email] of valid.entries()) {
          submit.textContent = `Creating ${i + 1} of ${valid.length}…`;
          try {
            const res = await call<{ inviteUrl: string }>('POST', `/v1/platform/workspaces/${wsId}/invitations`, { email, role });
            results.push({ email, url: res.inviteUrl });
          } catch (err) { results.push({ email, error: (err as Error).message }); }
        }
        showLinks(role, results);
        void refreshData();
      },
    },
    h('label', { class: 'field' }, h('span', {}, 'Email addresses'), emails, counter),
    h('fieldset', { class: 'field' }, h('legend', {}, 'Role for everyone in this list'),
      roleCard('admin', 'Admin (team leader)', 'Answers chats, moves chats between agents, invites agents and changes the chat settings.'),
      roleCard('agent', 'Agent', 'Answers the chats given to them and takes unassigned ones.')),
    h('div', { class: 'drawer-actions' }, submit));
    body.replaceChildren(form);
    emails.focus();
  };

  const showLinks = (role: string, results: Array<{ email: string; url?: string; error?: string }>) => {
    const ok = results.filter((r) => r.url);
    const failed = results.filter((r) => r.error);
    const allText = ok.map((r) => `${r.email}: ${r.url}`).join('\n');
    body.replaceChildren(h('div', { class: 'stack-lg' },
      ok.length ? h('div', { class: 'success' },
        h('strong', {}, ok.length === 1 ? 'Invitation ready' : `${ok.length} invitations ready`),
        h('span', {}, `${roleLabel(role)}${ok.length === 1 ? ` · ${ok[0].email}` : ''}`)) : null,
      failed.length ? h('div', { class: 'error' }, h('strong', {}, `${failed.length} not created`),
        ...failed.map((r) => h('div', { class: 'small' }, `${r.email}: ${r.error}`))) : null,
      ok.length ? h('ul', { class: 'invite-list' }, ...ok.map((r) => h('li', {},
        h('div', { class: 'who' }, avatar(r.email, 'sm'), h('strong', {}, r.email)),
        h('div', { class: 'linkbox' },
          h('input', { type: 'text', readOnly: true, value: r.url!, 'aria-label': `Invitation link for ${r.email}`, onfocus: (ev: Event) => (ev.target as HTMLInputElement).select() }),
          copyButton(r.url!))))) : null,
      ok.length > 1 ? h('div', { class: 'row' }, copyButton(allText, 'Copy all links'), h('span', { class: 'muted small' }, 'Copies every email with its link, one per line.')) : null,
      ok.length ? h('ol', { class: 'steps' },
        h('li', {}, 'Send each person their own link privately, for example by WhatsApp.'),
        h('li', {}, 'They open it and choose their own name and password.'),
        h('li', {}, 'They appear in the team list straight away.')) : null,
      ok.length ? h('p', { class: 'muted small' }, 'Each link works only for its email and expires in 7 days. Links are shown only now; if one gets lost, invite that email again.') : null,
      h('div', { class: 'drawer-actions' },
        h('button', { onclick: () => close() }, 'Done'),
        h('button', { class: 'primary', onclick: showForm }, icon('plus', 'ico sm'), 'Add more'))));
  };

  const close = overlay('drawer', h('div', { class: 'drawer' },
    h('header', { class: 'drawer-head' },
      h('div', {}, h('h3', {}, 'Add team members'), h('p', { class: 'muted small', dir: 'auto' }, ws?.name ?? '')),
      h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('close'))),
    body));
  showForm();
}

// ------------------------------------------------------------------ sign in

function signOut() {
  auth = null;
  sessionStorage.removeItem(KEY);
  renderLogin();
}

function renderLogin(note?: string) {
  document.body.className = 'pf-login';
  const error = h('p', { class: 'error', hidden: !note, role: 'alert' }, note ?? '');
  const form = h('form', {
    class: 'stack-lg',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target as HTMLFormElement));
      try {
        const res = await call<{ token: string; user: { name: string; email: string } }>('POST', '/v1/platform/login', d);
        auth = { token: res.token, name: res.user.name, email: res.user.email };
        sessionStorage.setItem(KEY, JSON.stringify(auth));
        await load();
      } catch (err) { error.textContent = (err as Error).message; error.hidden = false; }
    },
  },
  h('label', { class: 'field' }, h('span', {}, 'Email'), h('input', { name: 'email', type: 'email', required: true, autocomplete: 'username' })),
  h('label', { class: 'field' }, h('span', {}, 'Password'), h('input', { name: 'password', type: 'password', required: true, autocomplete: 'current-password' })),
  error,
  h('button', { class: 'primary block', type: 'submit' }, 'Sign in'));
  app.replaceChildren(h('div', { class: 'login' },
    h('div', { class: 'login-brand' }, h('span', { class: 'brand-mark' }, 'RD'), h('span', {}, 'RD Platform')),
    h('div', { class: 'login-card' },
      h('h1', {}, 'Sign in to the platform'),
      h('p', { class: 'muted' }, 'For the RD team. Client staff sign in at /inbox.'),
      form)));
}

// ------------------------------------------------------------------ data

async function refreshData() {
  workspaces = await call('GET', '/v1/platform/workspaces');
  if (route.page === 'accounts') accounts = await call('GET', '/v1/platform/accounts');
  if (route.page === 'workspace') {
    const id = route.id;
    [team, activity] = await Promise.all([
      call<Team>('GET', `/v1/platform/workspaces/${id}/team`),
      route.tab === 'activity' ? call<Activity[]>('GET', `/v1/platform/workspaces/${id}/activity`) : Promise.resolve(activity),
    ]);
  }
  render();
}

async function load() {
  if (!auth) return renderLogin();
  try { await refreshData(); } catch (err) { if (auth) fail(err); }
}

// ------------------------------------------------------------------ shell

function render() {
  document.body.className = 'pf-body';
  const page = route.page === 'overview' ? overviewPage() : route.page === 'workspaces' ? workspacesPage()
    : route.page === 'accounts' ? accountsPage() : workspacePage(route.id, route.tab);
  app.replaceChildren(h('div', { class: 'shell' }, sidebar(), h('div', { class: 'content' }, page)));
}

function sidebar() {
  const active = route.page === 'workspace' ? 'workspaces' : route.page;
  const item = (key: string, label: string, hash: string, count?: number) => h('a', {
    class: 'nav-item', href: hash, 'aria-current': active === key ? 'page' : undefined,
  }, icon(key), h('span', {}, label), count !== undefined ? h('span', { class: 'nav-count' }, String(count)) : null);
  const waiting = workspaces.reduce((s, w) => s + w.unassigned, 0);
  return h('aside', { class: 'side' },
    h('div', { class: 'brand' }, h('span', { class: 'brand-mark' }, 'RD'), h('div', {}, h('strong', {}, 'RD Platform'), h('span', {}, 'Admin console'))),
    h('nav', { class: 'nav', 'aria-label': 'Main' },
      item('overview', 'Overview', '#/overview', waiting || undefined),
      item('workspaces', 'Client workspaces', '#/workspaces', workspaces.length),
      item('accounts', 'Accounts', '#/accounts')),
    h('div', { class: 'side-label' }, 'Recent workspaces'),
    h('div', { class: 'nav' }, ...workspaces.slice(0, 6).map((w) => h('a', {
      class: 'nav-item ws', href: `#/ws/${w.id}/team`, 'aria-current': route.page === 'workspace' && route.id === w.id ? 'page' : undefined,
    }, avatar(w.name, 'sm', true), h('span', { dir: 'auto' }, w.name)))),
    h('div', { class: 'side-foot' },
      avatar(auth!.name, 'md'),
      h('div', { class: 'me' }, h('strong', {}, auth!.name), h('span', {}, auth!.email)),
      h('button', { class: 'icon-btn dark', title: 'Sign out', 'aria-label': 'Sign out', onclick: signOut }, icon('logout'))));
}

function topbar(title: string, subtitle: string | null, ...actions: Child[]) {
  return h('header', { class: 'topbar' },
    h('div', {}, h('h1', { dir: 'auto' }, title), subtitle ? h('p', { class: 'muted' }, subtitle) : null),
    h('div', { class: 'top-actions' }, ...actions));
}
const newWsButton = () => h('button', { class: 'primary', onclick: newWorkspaceModal }, icon('plus', 'ico sm'), 'New workspace');

// ------------------------------------------------------------------ overview

function greeting() {
  const hr = new Date().getHours();
  return hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
}

function overviewPage() {
  const sum = (f: (w: Workspace) => number) => workspaces.reduce((s, w) => s + f(w), 0);
  const kpi = (ic: string, tone: string, n: number, label: string, hint: string) => h('div', { class: `kpi ${tone}` },
    h('span', { class: 'kpi-ico' }, icon(ic)),
    h('div', {}, h('div', { class: 'kpi-n' }, String(n)), h('div', { class: 'kpi-l' }, label), h('div', { class: 'kpi-h' }, hint)));

  // Things that need someone's attention, most urgent first.
  const alerts: HTMLElement[] = [];
  for (const w of workspaces) {
    const open = () => go(`#/ws/${w.id}/team`);
    if (w.unassigned > 0 && w.available === 0) {
      alerts.push(alertRow('danger', w, `${w.unassigned} ${w.unassigned === 1 ? 'chat is' : 'chats are'} waiting and nobody is available`, open));
    } else if (w.unassigned > 0) {
      alerts.push(alertRow('warn', w, `${w.unassigned} ${w.unassigned === 1 ? 'chat is' : 'chats are'} waiting for an agent`, open));
    }
    if (w.members === 0) alerts.push(alertRow('info', w, w.pendingInvites ? `No one has joined yet (${w.pendingInvites} invited)` : 'No team yet: add a team leader', open));
    else if (w.admins === 0) alerts.push(alertRow('info', w, 'No team leader (admin) in this workspace', open));
  }

  return h('div', { class: 'page' },
    topbar(`${greeting()}, ${auth!.name.split(' ')[0]}`, 'How all your client workspaces are doing right now.', newWsButton()),
    h('section', { class: 'kpis' },
      kpi('workspaces', 'blue', workspaces.length, 'Client workspaces', `${sum((w) => w.apps)} connected apps`),
      kpi('team', 'violet', sum((w) => w.members), 'Team members', `${sum((w) => w.admins)} admins · ${sum((w) => w.agents)} agents`),
      kpi('online', 'green', sum((w) => w.available), 'Available now', 'Receiving new chats'),
      kpi('waiting', sum((w) => w.unassigned) ? 'amber' : 'grey', sum((w) => w.unassigned), 'Chats waiting', `${sum((w) => w.openConversations)} open in total`)),
    h('div', { class: 'grid-2' },
      h('section', { class: 'card' },
        h('header', { class: 'card-head' }, h('h2', {}, 'Client workspaces'), h('a', { href: '#/workspaces', class: 'link' }, 'View all')),
        workspaceTable(workspaces.slice(0, 8), true)),
      h('section', { class: 'card' },
        h('header', { class: 'card-head' }, h('h2', {}, 'Needs attention'), alerts.length ? h('span', { class: 'count-badge' }, String(alerts.length)) : null),
        alerts.length ? h('ul', { class: 'alerts' }, ...alerts.slice(0, 8))
          : h('div', { class: 'all-good' }, icon('online', 'ico lg'), h('strong', {}, 'All good'), h('span', { class: 'muted' }, 'No waiting chats and every workspace has a team.')))));
}

function alertRow(tone: 'danger' | 'warn' | 'info', w: Workspace, text: string, onclick: () => void) {
  return h('li', {}, h('button', { class: `alert ${tone}`, onclick },
    h('span', { class: 'alert-ico' }, icon(tone === 'info' ? 'team' : 'alert', 'ico sm')),
    h('span', { class: 'alert-text' }, h('strong', { dir: 'auto' }, w.name), h('span', {}, text))));
}

// ------------------------------------------------------------------ workspaces

function workspaceTable(list: Workspace[], compact = false) {
  if (!list.length) {
    return h('div', { class: 'empty' }, icon('workspaces', 'ico lg'), h('strong', {}, workspaces.length ? 'No workspaces match' : 'No client workspaces yet'),
      workspaces.length ? null : h('span', { class: 'muted' }, 'Create one for each company that uses RD.'),
      workspaces.length ? null : newWsButton());
  }
  return h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {}, ...['Workspace', 'Team', 'Available', 'Waiting', ...(compact ? [] : ['Open chats', 'Apps']), 'Last message'].map((t) => h('th', {}, t)))),
    h('tbody', {}, ...list.map((w) => h('tr', { class: 'clickable', tabIndex: 0, onclick: () => go(`#/ws/${w.id}/team`), onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') go(`#/ws/${w.id}/team`); } },
      h('td', {}, h('div', { class: 'who' }, avatar(w.name, 'md', true), h('div', {}, h('strong', { dir: 'auto' }, w.name), h('span', { class: 'muted small' }, `Since ${date(w.createdAt)}`)))),
      h('td', {}, w.members ? `${w.admins} admin${w.admins === 1 ? '' : 's'} · ${w.agents} agent${w.agents === 1 ? '' : 's'}` : h('span', { class: 'muted' }, w.pendingInvites ? `${w.pendingInvites} invited` : 'No team')),
      h('td', {}, h('span', { class: `dot-label ${w.available ? 'on' : ''}` }, h('i', {}), String(w.available))),
      h('td', {}, w.unassigned ? h('span', { class: `chip ${w.available ? 'amber' : 'red'}` }, String(w.unassigned)) : h('span', { class: 'muted' }, '0')),
      ...(compact ? [] : [h('td', { class: 'num' }, String(w.openConversations)), h('td', { class: 'num' }, String(w.apps))]),
      h('td', { class: 'muted' }, ago(w.lastMessageAt)))))));
}

function workspacesPage() {
  const q = wsQuery.trim().toLowerCase();
  const list = workspaces.filter((w) => !q || w.name.toLowerCase().includes(q));
  const tableHolder = h('div', {}, workspaceTable(list));
  const search = h('input', {
    type: 'search', placeholder: 'Search workspaces', value: wsQuery, 'aria-label': 'Search workspaces',
    oninput: (e: Event) => {
      wsQuery = (e.target as HTMLInputElement).value;
      const qq = wsQuery.trim().toLowerCase();
      tableHolder.replaceChildren(workspaceTable(workspaces.filter((w) => !qq || w.name.toLowerCase().includes(qq))));
    },
  });
  return h('div', { class: 'page' },
    topbar('Client workspaces', `${workspaces.length} ${workspaces.length === 1 ? 'company uses' : 'companies use'} RD`, newWsButton()),
    h('section', { class: 'card' },
      h('div', { class: 'toolbar' }, h('label', { class: 'search' }, icon('search', 'ico sm'), search)),
      tableHolder));
}

// ------------------------------------------------------------------ one workspace

function workspacePage(id: string, tab: 'team' | 'invitations' | 'activity') {
  const w = workspaces.find((x) => x.id === id);
  if (!w || !team) {
    return h('div', { class: 'page' }, topbar('Workspace not found', null, h('a', { href: '#/workspaces', class: 'btn' }, 'Back to workspaces')));
  }
  const tabLink = (key: typeof tab, label: string, count?: number) => h('a', {
    class: 'tab', href: `#/ws/${id}/${key}`, 'aria-current': tab === key ? 'page' : undefined,
  }, label, count !== undefined ? h('span', { class: 'tab-count' }, String(count)) : null);

  const stat = (n: number | string, label: string, tone = '') => h('div', { class: `mini ${tone}` }, h('strong', {}, String(n)), h('span', {}, label));

  return h('div', { class: 'page' },
    h('a', { class: 'crumb', href: '#/workspaces' }, icon('back', 'ico sm'), 'Client workspaces'),
    h('header', { class: 'ws-head' },
      avatar(w.name, 'lg', true),
      h('div', { class: 'grow' },
        h('div', { class: 'title-row' }, h('h1', { dir: 'auto' }, w.name),
          h('button', { class: 'icon-btn', title: 'Rename workspace', 'aria-label': 'Rename workspace', onclick: () => renameModal(w) }, icon('edit', 'ico sm'))),
        h('p', { class: 'muted' }, `Client since ${date(w.createdAt)} · last message ${ago(w.lastMessageAt).toLowerCase()}`)),
      h('button', { class: 'primary', onclick: () => addMemberDrawer(id) }, icon('plus', 'ico sm'), 'Add team members')),
    h('div', { class: 'minis' },
      stat(w.admins, w.admins === 1 ? 'Admin' : 'Admins'),
      stat(w.agents, w.agents === 1 ? 'Agent' : 'Agents'),
      stat(w.available, 'Available now', w.available ? 'green' : ''),
      stat(w.unassigned, 'Chats waiting', w.unassigned ? (w.available ? 'amber' : 'red') : ''),
      stat(w.openConversations, 'Open chats'),
      stat(w.apps, w.apps === 1 ? 'Connected app' : 'Connected apps')),
    h('nav', { class: 'tabs', 'aria-label': 'Workspace sections' },
      tabLink('team', 'Team members', team.members.length),
      tabLink('invitations', 'Invitations', team.invitations.length),
      tabLink('activity', 'Activity')),
    tab === 'team' ? teamTab(id) : tab === 'invitations' ? invitationsTab(id) : activityTab());
}

function teamTab(wsId: string) {
  const members = team!.members;
  const holder = h('div', {});
  const draw = () => {
    const q = memberQuery.trim().toLowerCase();
    const list = members.filter((m) => (roleFilter === 'all' || (roleFilter === 'admin' ? m.role !== 'agent' : m.role === 'agent'))
      && (!q || m.name.toLowerCase().includes(q) || m.email.toLowerCase().includes(q)));
    holder.replaceChildren(list.length ? memberTable(wsId, list)
      : h('div', { class: 'empty' }, icon('team', 'ico lg'),
        h('strong', {}, members.length ? 'No one matches' : 'No team members yet'),
        members.length ? null : h('span', { class: 'muted' }, 'Start with the team leader, then add the agents.'),
        members.length ? null : h('button', { class: 'primary', onclick: () => addMemberDrawer(wsId, 'admin') }, icon('plus', 'ico sm'), 'Add team leader')));
  };
  const chips = h('div', { class: 'seg', role: 'group', 'aria-label': 'Filter by role' });
  const drawChips = () => chips.replaceChildren(...([['all', `All ${members.length}`], ['admin', `Admins ${members.filter((m) => m.role !== 'agent').length}`], ['agent', `Agents ${members.filter((m) => m.role === 'agent').length}`]] as const)
    .map(([k, label]) => h('button', { class: roleFilter === k ? 'on' : '', 'aria-pressed': String(roleFilter === k), onclick: () => { roleFilter = k; drawChips(); draw(); } }, label)));
  drawChips();
  draw();
  return h('section', { class: 'card' },
    h('div', { class: 'toolbar' },
      h('label', { class: 'search' }, icon('search', 'ico sm'), h('input', {
        type: 'search', placeholder: 'Search by name or email', value: memberQuery, 'aria-label': 'Search team members',
        oninput: (e: Event) => { memberQuery = (e.target as HTMLInputElement).value; draw(); },
      })),
      chips),
    holder);
}

function memberTable(wsId: string, list: Member[]) {
  return h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {}, ...['Name', 'Role', 'Status', 'Open chats', 'Joined', ''].map((t) => h('th', {}, t)))),
    h('tbody', {}, ...list.map((m) => {
      const role = m.role === 'owner'
        ? h('span', { class: 'chip violet' }, 'Owner')
        : h('select', {
          class: 'role-select', 'aria-label': `Role of ${m.name}`,
          onchange: async (e: Event) => {
            const to = (e.target as HTMLSelectElement).value;
            try {
              await call('PATCH', `/v1/platform/workspaces/${wsId}/members/${m.id}`, { role: to });
              toast(`${m.name} is now ${to === 'admin' ? 'an admin' : 'an agent'}.`);
              await refreshData();
            } catch (err) { fail(err); await refreshData(); }
          },
        }, h('option', { value: 'admin', selected: m.role === 'admin' }, 'Admin'), h('option', { value: 'agent', selected: m.role === 'agent' }, 'Agent'));
      const remove = m.role === 'owner' ? null : h('button', {
        class: 'ghost danger',
        onclick: async () => {
          const ok = await confirmBox({
            title: `Remove ${m.name}?`,
            body: `${m.email} loses access to this workspace and is signed out at once.${m.openConversations ? ` Their ${m.openConversations} open ${m.openConversations === 1 ? 'chat goes' : 'chats go'} to other available teammates.` : ''} You can invite them again later.`,
            action: 'Remove', danger: true,
          });
          if (!ok) return;
          try {
            await call('DELETE', `/v1/platform/workspaces/${wsId}/members/${m.id}`);
            toast(`${m.name} was removed.`);
            await refreshData();
          } catch (err) { fail(err); }
        },
      }, 'Remove from team');
      const del = m.role === 'owner' ? null : h('button', {
        class: 'ghost danger', title: 'Delete this account everywhere, not only from this workspace',
        onclick: () => deleteAccount({ id: m.id, name: m.name, email: m.email, companies: [team!.workspace.name] }),
      }, 'Delete account');
      return h('tr', {},
        h('td', {}, h('div', { class: 'who' }, avatar(m.name), h('div', {}, h('strong', { dir: 'auto' }, m.name), h('span', { class: 'muted small' }, m.email)))),
        h('td', {}, role),
        h('td', {}, h('span', { class: `dot-label ${m.available ? 'on' : ''}` }, h('i', {}), m.available ? 'Available' : 'Away')),
        h('td', { class: 'num' }, String(m.openConversations)),
        h('td', { class: 'muted' }, date(m.joinedAt)),
        h('td', { class: 'right' }, h('div', { class: 'row-actions' }, remove, del)));
    }))));
}

function invitationsTab(wsId: string) {
  const list = team!.invitations;
  if (!list.length) {
    return h('section', { class: 'card' }, h('div', { class: 'empty' }, icon('link', 'ico lg'), h('strong', {}, 'No pending invitations'),
      h('span', { class: 'muted' }, 'Everyone you invited has joined.'),
      h('button', { class: 'primary', onclick: () => addMemberDrawer(wsId) }, icon('plus', 'ico sm'), 'Add team members')));
  }
  return h('section', { class: 'card' }, h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {}, ...['Email', 'Role', 'Invited', 'Expires', ''].map((t) => h('th', {}, t)))),
    h('tbody', {}, ...list.map((i) => {
      const daysLeft = Math.max(0, Math.ceil((new Date(i.expiresAt).getTime() - Date.now()) / 86400000));
      return h('tr', {},
        h('td', {}, h('div', { class: 'who' }, avatar(i.email), h('strong', {}, i.email))),
        h('td', {}, h('span', { class: `chip ${i.role === 'admin' ? 'blue' : 'grey'}` }, roleLabel(i.role))),
        h('td', { class: 'muted' }, date(i.createdAt)),
        h('td', {}, h('span', { class: daysLeft <= 1 ? 'chip red' : 'muted' }, daysLeft <= 1 ? 'Expires today' : `In ${daysLeft} days`)),
        h('td', { class: 'right' }, h('button', {
          class: 'ghost danger',
          onclick: async () => {
            const ok = await confirmBox({ title: 'Cancel this invitation?', body: `The link sent to ${i.email} stops working.`, action: 'Cancel invitation', danger: true });
            if (!ok) return;
            try {
              await call('DELETE', `/v1/platform/workspaces/${wsId}/invitations/${i.id}`);
              toast('Invitation cancelled.');
              await refreshData();
            } catch (err) { fail(err); }
          },
        }, 'Cancel')));
    })))));
}

function activityText(a: Activity): string {
  const who = a.actor ? (a.actor.platform ? `${a.actor.name} (RD)` : a.actor.name) : 'The system';
  const target = a.target?.name ?? 'someone';
  switch (a.action) {
    case 'workspace.created': return `${who} created the workspace`;
    case 'member.invited': return `${who} invited ${a.data.email} as ${roleLabel(a.data.role ?? 'agent').toLowerCase()}`;
    case 'member.joined': return `${target} joined the team`;
    case 'member.removed': return `${who} removed ${target}${a.data.conversationsUnassigned ? ` (${a.data.conversationsUnassigned} chats reassigned)` : ''}`;
    case 'member.role_changed': return `${who} changed ${target} from ${roleLabel(a.data.from ?? '')} to ${roleLabel(a.data.to ?? '')}`;
    case 'account.deleted': return `${who} deleted the account of ${a.data.name ?? a.data.email} (${a.data.email})`;
    case 'invitation.revoked': return `${who} cancelled the invitation for ${a.data.email}`;
    case 'workspace.renamed': return `${who} renamed the workspace from "${a.data.from}" to "${a.data.to}"`;
    case 'workspace.settings_updated': return `${who} changed the chat settings`;
    case 'app.created': return `${who} connected a new app`;
    case 'app.updated': return `${who} changed an app's settings`;
    case 'app.key_created': return `${who} created a new app signing key`;
    case 'app.key_revoked': return `${who} revoked an app signing key`;
    case 'customer.merged': return 'A guest customer was matched to their signed-in account';
    case 'customer.updated': return `${who} updated a customer's details`;
    case 'widget.session_rejected': return 'A chat widget was blocked (unknown website or invalid sign-in)';
    default: return `${who}: ${a.action.replace(/[._]/g, ' ')}`;
  }
}

function activityTab() {
  if (!activity.length) return h('section', { class: 'card' }, h('div', { class: 'empty' }, h('strong', {}, 'No activity yet')));
  return h('section', { class: 'card' }, h('ol', { class: 'timeline' }, ...activity.map((a) => h('li', {},
    h('span', { class: `tl-dot ${a.action.split('.')[0]}` }),
    h('div', {}, h('div', { dir: 'auto' }, activityText(a)), h('span', { class: 'muted small', title: new Date(a.at).toLocaleString() }, ago(a.at)))))));
}

// ------------------------------------------------------------------ accounts

/** Deletes an account everywhere, after a confirmation that spells out what happens. */
async function deleteAccount(a: { id: string; name: string; email: string; companies: string[] }) {
  if (auth && a.email === auth.email) return toast('You cannot delete your own account.', 'error');
  const where = a.companies.length
    ? `They are removed from ${a.companies.join(', ')}, signed out at once, and their open chats go to other available teammates.`
    : 'They are not in any workspace.';
  const ok = await confirmBox({
    title: `Delete ${a.name}'s account?`,
    body: `${a.email} will no longer be able to sign in. ${where} Their name and email are erased; past messages show "Deleted user". This cannot be undone, but the same email can be invited again later as a new account.`,
    action: 'Delete account', danger: true,
  });
  if (!ok) return;
  try {
    await call('DELETE', `/v1/platform/accounts/${a.id}`);
    toast(`${a.name}'s account was deleted.`);
    await refreshData();
  } catch (err) { fail(err); }
}

function accountsPage() {
  const holder = h('div', {});
  const companies = [...new Map(accounts.flatMap((a) => a.memberships.map((m) => [m.workspaceId, m.workspaceName] as const))).entries()]
    .sort((x, y) => x[1].localeCompare(y[1]));
  const draw = () => {
    const q = accountQuery.trim().toLowerCase();
    const list = accounts.filter((a) =>
      (accountCompany === 'all' || (accountCompany === 'none' ? !a.memberships.length : a.memberships.some((m) => m.workspaceId === accountCompany)))
      && (!q || a.name.toLowerCase().includes(q) || a.email.toLowerCase().includes(q)));
    holder.replaceChildren(list.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {}, ...['Account', 'Company and role', 'Created', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, ...list.map((a) => {
        const isMe = a.email === auth!.email;
        return h('tr', {},
          h('td', {}, h('div', { class: 'who' }, avatar(a.name), h('div', {},
            h('strong', { dir: 'auto' }, a.name,
              a.platformAdmin ? h('span', { class: 'chip dark' }, 'RD admin') : null,
              isMe ? h('span', { class: 'chip grey' }, 'You') : null),
            h('span', { class: 'muted small' }, a.email)))),
          h('td', { class: 'wrap' }, a.memberships.length
            ? h('div', { class: 'companies' }, ...a.memberships.map((m) => h('a', { class: 'company', href: `#/ws/${m.workspaceId}/team`, title: `Open ${m.workspaceName}` },
              avatar(m.workspaceName, 'sm', true), h('span', { dir: 'auto' }, m.workspaceName),
              h('span', { class: `chip ${m.role === 'owner' ? 'violet' : m.role === 'admin' ? 'blue' : 'grey'}` }, roleLabel(m.role)))))
            : h('span', { class: 'muted' }, 'No company')),
          h('td', { class: 'muted' }, date(a.createdAt)),
          h('td', { class: 'right' }, isMe ? null : h('button', {
            class: 'ghost danger',
            onclick: () => deleteAccount({ id: a.id, name: a.name, email: a.email, companies: a.memberships.map((m) => m.workspaceName) }),
          }, 'Delete account')));
      }))))
      : h('div', { class: 'empty' }, icon('accounts', 'ico lg'), h('strong', {}, 'No accounts match')));
  };
  draw();
  const companySelect = h('select', {
    'aria-label': 'Filter by company',
    onchange: (e: Event) => { accountCompany = (e.target as HTMLSelectElement).value; draw(); },
  }, h('option', { value: 'all', selected: accountCompany === 'all' }, 'All companies'),
  ...companies.map(([id, name]) => h('option', { value: id, selected: accountCompany === id }, name)),
  h('option', { value: 'none', selected: accountCompany === 'none' }, 'No company'));
  return h('div', { class: 'page' },
    topbar('Accounts', `${accounts.length} ${accounts.length === 1 ? 'account' : 'accounts'}. Search an email to see which company it belongs to.`),
    h('section', { class: 'card' },
      h('div', { class: 'toolbar' },
        h('label', { class: 'search' }, icon('search', 'ico sm'), h('input', {
          type: 'search', placeholder: 'Search by name or email', value: accountQuery, 'aria-label': 'Search accounts',
          oninput: (e: Event) => { accountQuery = (e.target as HTMLInputElement).value; draw(); },
        })),
        companySelect),
      holder));
}

void load();
