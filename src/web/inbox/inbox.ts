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
let view: 'conversations' | 'tickets' | 'settings' = 'conversations';
let convFilter = 'open';
let ticketFilter = '';
let selectedConv: string | null = null;
let selectedTicket: string | null = null;
let members: Array<{ id: string; name: string; email: string; role: string; is_available: boolean }> = [];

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

  members = await call('GET', '/v1/members').catch(() => []);
  connectSocket();
  render();
}

function connectSocket() {
  socket?.disconnect();
  socket = io({ path: '/rt', auth: { agentToken: auth!.token } });
  let pending: number | undefined;
  const refresh = () => { window.clearTimeout(pending); pending = window.setTimeout(render, 150); };
  socket.on('message.created', refresh);
  socket.on('conversation.updated', refresh);
  socket.on('ticket.updated', refresh);
  socket.on('notification', (n: { kind: string }) => { if (n.kind === 'customer_replied') refresh(); });
}

function topbar() {
  const me = members.find((m) => m.id === auth!.userId);
  const tab = (id: typeof view, label: string) =>
    h('button', { 'aria-current': view === id ? 'page' : undefined, onclick: () => { view = id; render(); } }, label);
  const available = h('input', {
    type: 'checkbox', checked: !!me?.is_available,
    onchange: async (e: Event) => {
      await call('POST', '/v1/me/availability', { available: (e.target as HTMLInputElement).checked });
      members = await call('GET', '/v1/members');
    },
  });
  return h('div', { class: 'topbar' },
    h('strong', {}, 'Support'),
    h('nav', {}, tab('conversations', 'Conversations'), tab('tickets', 'Tickets'),
      auth!.role !== 'agent' ? tab('settings', 'Settings') : null),
    h('label', { class: 'row' }, available, 'Available'),
    h('span', {}, me?.name ?? ''),
    h('button', { onclick: signOut }, 'Sign out'));
}

async function render() {
  if (!auth) return;
  let main: HTMLElement;
  try {
    main = view === 'conversations' ? await conversationsView() : view === 'tickets' ? await ticketsView() : await settingsView();
  } catch (e) {
    main = h('p', { class: 'error' }, (e as Error).message);
  }
  app.replaceChildren(topbar(), main);
}

// ------------------------------------------------------------------ conversations

async function conversationsView() {
  const list = await call<any[]>('GET', `/v1/conversations${convFilter ? `?status=${convFilter}` : ''}`);
  const filter = h('select', { 'aria-label': 'Status', onchange: (e: Event) => { convFilter = (e.target as HTMLSelectElement).value; render(); } },
    ...['open', 'pending', 'resolved', 'closed', ''].map((s) => h('option', { value: s, selected: s === convFilter }, s || 'all')));
  const items = list.map((c) => h('button', {
    class: 'item', 'aria-current': c.id === selectedConv ? 'true' : undefined,
    onclick: () => { selectedConv = c.id; render(); },
  },
  h('div', { class: 'row' }, h('strong', {}, c.customer.name ?? (c.customer.kind === 'guest' ? 'Guest' : 'Customer')), badge(c.status),
    c.openTickets ? h('span', { class: 'badge' }, `${c.openTickets} ticket${c.openTickets > 1 ? 's' : ''}`) : null),
  h('div', { class: 'preview' }, c.lastMessage ?? ''),
  h('div', { class: 'meta' }, `${memberName(c.assigneeId)} · ${when(c.lastMessageAt)}`)));

  const detail = selectedConv ? await conversationDetail(selectedConv) : h('div', { class: 'empty' }, 'Select a conversation');
  return h('div', { class: 'layout' },
    h('div', { class: 'list' }, h('div', { class: 'filters' }, filter), ...(items.length ? items : [h('p', { class: 'empty' }, 'Nothing here')])),
    detail);
}

async function conversationDetail(id: string) {
  const c = await call('GET', `/v1/conversations/${id}`);
  const setStatus = async (to: string) => {
    try {
      const res = await call('POST', `/v1/conversations/${id}/status`, { to });
      if (res.openTickets?.length) {
        alert(`Resolved. These tickets are still open:\n${res.openTickets.map((t: any) => `#${t.number} ${t.title} (${t.status})`).join('\n')}`);
      }
    } catch (e) { alert((e as Error).message); }
    render();
  };
  const actions = [
    c.assigneeId !== auth!.userId ? h('button', { onclick: () => call('POST', `/v1/conversations/${id}/assign`, { userId: auth!.userId }).then(render) }, 'Assign to me') : null,
    c.status === 'open' ? h('button', { onclick: () => setStatus('pending') }, 'Waiting on customer') : null,
    c.status === 'open' || c.status === 'pending' ? h('button', { class: 'primary', onclick: () => setStatus('resolved') }, 'Resolve') : null,
    c.status === 'pending' || c.status === 'resolved' ? h('button', { onclick: () => setStatus('open') }, 'Reopen') : null,
  ];

  const thread = h('div', { class: 'thread', role: 'log' }, ...c.messages.map((m: any) => {
    const kind = m.senderType === 'system' ? 'system' : m.isInternal ? 'internal' : m.senderType === 'agent' ? 'agent' : 'customer';
    const who = kind === 'system' ? '' : kind === 'customer' ? (c.customer.name ?? 'Customer') : `${memberName(m.senderUserId)}${m.isInternal ? ' · internal note' : ''}`;
    return h('div', { class: `msg ${kind}` }, who ? h('span', { class: 'who' }, who) : null, m.body);
  }));
  queueMicrotask(() => { thread.scrollTop = thread.scrollHeight; });

  const text = h('textarea', { placeholder: c.status === 'closed' ? 'This conversation is closed' : 'Reply to the customer', disabled: c.status === 'closed', 'aria-label': 'Reply' }) as HTMLTextAreaElement;
  const internal = h('input', { type: 'checkbox' }) as HTMLInputElement;
  const composer = h('form', {
    class: 'composer',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      if (!text.value.trim()) return;
      await call('POST', `/v1/conversations/${id}/messages`, { body: text.value, isInternal: internal.checked, clientMessageId: crypto.randomUUID() })
        .catch((err) => alert(err.message));
      render();
    },
  }, text, h('div', { class: 'row' }, h('label', { class: 'row' }, internal, 'Internal note (customer cannot see it)'),
    h('button', { class: 'primary', type: 'submit', disabled: c.status === 'closed' }, 'Send')));

  const customer = c.customer;
  const side = h('aside', { class: 'side' },
    h('div', {}, h('h3', {}, 'Customer'),
      h('div', {}, customer.name ?? (customer.kind === 'guest' ? 'Guest visitor' : 'No name')),
      customer.email ? h('div', {}, customer.email) : null,
      h('div', { class: 'meta' }, customer.kind === 'identified' ? `Signed in · ID ${customer.external_id}` : 'Not signed in')),
    h('div', {}, h('h3', {}, 'Tickets'),
      ...c.tickets.map((t: any) => ticketRow(t)),
      newTicketForm(id)));

  return h('section', { class: 'detail' },
    h('header', {}, h('strong', { class: 'grow' }, customer.name ?? 'Conversation'), badge(c.status), ...actions),
    h('div', { class: 'body' }, h('div', { class: 'detail' }, thread, composer), side));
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
            await call('POST', `/v1/conversations/${convId}/status`, { to: 'resolved' });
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

function ticketRow(t: any) {
  return h('div', { class: 'card stack' },
    h('div', {}, h('strong', {}, `#${t.number} `), t.title),
    h('div', { class: 'row' }, badge(t.priority), ticketStatusControl({ ...t, conversationId: t.conversation_id ?? t.conversationId })));
}

function newTicketForm(conversationId: string | null) {
  return h('form', {
    class: 'stack',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target as HTMLFormElement)) as Record<string, string>;
      await call('POST', '/v1/tickets', { ...d, ...(conversationId ? { conversationId } : {}) }).catch((err) => alert(err.message));
      render();
    },
  },
  h('input', { name: 'title', placeholder: 'New ticket title', required: true, 'aria-label': 'Ticket title' }),
  h('select', { name: 'priority', 'aria-label': 'Priority' }, ...['normal', 'high', 'urgent', 'low'].map((p) => h('option', { value: p }, p))),
  h('button', { type: 'submit' }, 'Create ticket'));
}

// ------------------------------------------------------------------ tickets

async function ticketsView() {
  const list = await call<any[]>('GET', `/v1/tickets${ticketFilter ? `?status=${ticketFilter}` : ''}`);
  const filter = h('select', { 'aria-label': 'Status', onchange: (e: Event) => { ticketFilter = (e.target as HTMLSelectElement).value; render(); } },
    ...['', 'open', 'in_progress', 'pending', 'resolved', 'closed'].map((s) => h('option', { value: s, selected: s === ticketFilter }, s ? s.replace('_', ' ') : 'all')));
  const items = list.map((t) => h('button', {
    class: 'item', 'aria-current': t.id === selectedTicket ? 'true' : undefined,
    onclick: () => { selectedTicket = t.id; render(); },
  }, h('div', { class: 'row' }, h('strong', {}, `#${t.number}`), badge(t.status), badge(t.priority)),
  h('div', { class: 'preview' }, t.title), h('div', { class: 'meta' }, `${memberName(t.assigneeId)} · ${when(t.createdAt)}`)));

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
        t.conversationId ? h('button', { onclick: () => { view = 'conversations'; selectedConv = t.conversationId; convFilter = ''; render(); } }, 'Open conversation') : null),
      t.description ? h('p', {}, t.description) : null,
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

  const inviteResult = h('p', { class: 'notice', hidden: true });
  const invite = h('form', {
    class: 'card stack',
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target as HTMLFormElement));
      try {
        const res = await call('POST', '/v1/invitations', d);
        inviteResult.textContent = res.devToken
          ? `Invitation emailed. Development link: ${location.origin}/inbox#invite=${res.devToken}`
          : 'Invitation emailed.';
        inviteResult.hidden = false;
      } catch (err) { alert((err as Error).message); }
    },
  }, h('h3', {}, 'Invite a teammate'),
  h('input', { name: 'email', type: 'email', placeholder: 'Email', required: true, 'aria-label': 'Email' }),
  h('select', { name: 'role', 'aria-label': 'Role' }, h('option', { value: 'agent' }, 'Agent'), h('option', { value: 'admin' }, 'Admin')),
  h('button', { type: 'submit' }, 'Send invitation'), inviteResult);

  const team = h('div', { class: 'card' }, h('h3', {}, 'Team'),
    h('table', {}, ...members.map((m) => h('tr', {}, h('td', {}, m.name), h('td', {}, m.email), h('td', {}, m.role), h('td', {}, m.is_available ? 'available' : '')))));

  const audit = await call<any[]>('GET', '/v1/audit-logs').catch(() => []);
  const auditCard = h('details', { class: 'card' }, h('summary', {}, 'Audit log'),
    h('table', {}, ...audit.slice(0, 50).map((a) => h('tr', {}, h('td', {}, when(a.created_at)), h('td', {}, a.action),
      h('td', {}, a.actor_user_id ? memberName(a.actor_user_id) : 'System'), h('td', {}, h('code', {}, JSON.stringify(a.data)))))));

  return h('div', { class: 'page' }, h('h2', {}, 'Apps'), secretBox, ...appCards, newApp, invite, team, auditCard);
}

void boot();
