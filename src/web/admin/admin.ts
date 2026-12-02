// RD platform dashboard: for the people who run RD, not for client teams.
// Lists every client workspace and manages each one's team. Plain DOM; text is
// always set with textContent (via h), never as HTML.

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

interface Workspace {
  id: string; name: string; createdAt: string; members: number; admins: number; agents: number; available: number;
  pendingInvites: number; apps: number; openConversations: number; unassigned: number; lastMessageAt: string | null;
}
interface Member { id: string; name: string; email: string; role: string; available: boolean; openConversations: number; joinedAt: string }
interface Invitation { id: string; email: string; role: string; createdAt: string; expiresAt: string }
interface Team { workspace: { id: string; name: string }; members: Member[]; invitations: Invitation[] }

const app = document.getElementById('app')!;
app.className = 'pf';
const KEY = 'platform_auth';
let auth: { token: string; name: string; email: string } | null = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
let workspaces: Workspace[] = [];
let selected: string | null = new URLSearchParams(location.hash.slice(1)).get('ws');
let team: Team | null = null;
// The last invitation link, shown once next to the invite form.
let lastInvite: { email: string; role: string; url: string } | null = null;

const ERRORS: Record<string, string> = {
  invalid_credentials: 'Wrong email or password, or this account is not a platform admin.',
  too_many_attempts: 'Too many attempts. Wait 15 minutes and try again.',
  already_a_member: 'This person is already on the team.',
  cannot_change_owner: "The workspace owner's role cannot be changed.",
  cannot_remove_owner: 'The workspace owner cannot be removed.',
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

function toast(text: string) {
  const t = h('div', { class: 'toast', role: 'status' }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 2500);
}
const fail = (err: unknown) => alert((err as Error).message);
const date = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '—');
const ago = (iso?: string | null) => {
  if (!iso) return 'no messages yet';
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (min < 1) return 'last message just now';
  if (min < 60) return `last message ${min} min ago`;
  if (min < 1440) return `last message ${Math.round(min / 60)} h ago`;
  return `last message ${Math.round(min / 1440)} d ago`;
};

function signOut() {
  auth = null;
  sessionStorage.removeItem(KEY);
  renderLogin();
}

// ------------------------------------------------------------------ sign in

function renderLogin(note?: string) {
  const error = h('p', { class: 'error', hidden: !note, role: 'alert' }, note ?? '');
  const form = h('form', {
    onsubmit: async (e: Event) => {
      e.preventDefault();
      const d = Object.fromEntries(new FormData(e.target as HTMLFormElement));
      try {
        const res = await call<{ token: string; user: { name: string; email: string } }>('POST', '/v1/platform/login', d);
        auth = { token: res.token, name: res.user.name, email: res.user.email };
        sessionStorage.setItem(KEY, JSON.stringify(auth));
        await boot();
      } catch (err) { error.textContent = (err as Error).message; error.hidden = false; }
    },
  },
  h('label', { class: 'stack' }, 'Email', h('input', { name: 'email', type: 'email', required: true, autocomplete: 'username' })),
  h('label', { class: 'stack' }, 'Password', h('input', { name: 'password', type: 'password', required: true, autocomplete: 'current-password' })),
  error,
  h('button', { class: 'primary', type: 'submit' }, 'Sign in'));
  app.replaceChildren(h('div', { class: 'auth' },
    h('h1', {}, 'RD platform dashboard'),
    h('p', { class: 'meta' }, 'For the RD team. Client staff sign in at /inbox.'),
    form));
}

// ------------------------------------------------------------------ data

async function boot() {
  if (!auth) return renderLogin();
  try {
    workspaces = await call('GET', '/v1/platform/workspaces');
    if (selected && !workspaces.some((w) => w.id === selected)) selected = null;
    selected ??= workspaces[0]?.id ?? null;
    await loadTeam();
  } catch (err) { if (auth) fail(err); }
}

async function loadTeam() {
  team = selected ? await call('GET', `/v1/platform/workspaces/${selected}/team`) : null;
  render();
}

async function refresh() {
  workspaces = await call('GET', '/v1/platform/workspaces');
  await loadTeam();
}

function select(id: string) {
  selected = id;
  lastInvite = null;
  history.replaceState(null, '', `#ws=${id}`);
  loadTeam().catch(fail);
}

// ------------------------------------------------------------------ layout

function render() {
  app.replaceChildren(
    h('header', { class: 'pf-bar' },
      h('div', { class: 'mark', 'aria-hidden': 'true' }, 'RD'),
      h('h1', {}, 'Platform dashboard', h('span', { class: 'tag' }, 'Admin')),
      h('span', { class: 'meta' }, auth!.name),
      h('button', { onclick: signOut }, 'Sign out')),
    h('main', { class: 'pf-main' }, workspaceList(), detail()));
}

function workspaceList() {
  const name = h('input', { name: 'name', placeholder: 'Client name, e.g. Mirsal', required: true, maxLength: 200, 'aria-label': 'New workspace name' }) as HTMLInputElement;
  return h('section', { class: 'pf-card' },
    h('header', {}, h('h2', {}, `Client workspaces (${workspaces.length})`)),
    workspaces.length
      ? h('ul', { class: 'ws-list' }, ...workspaces.map((w) => h('li', {},
        h('button', { 'aria-current': String(w.id === selected), onclick: () => select(w.id) },
          h('span', { class: 'name', dir: 'auto' }, w.name),
          h('span', { class: 'sub' }, `${w.members} ${w.members === 1 ? 'member' : 'members'} · ${w.openConversations} open · ${ago(w.lastMessageAt)}`)))))
      : h('p', { class: 'empty' }, 'No workspaces yet.'),
    h('form', {
      class: 'new-ws',
      onsubmit: async (e: Event) => {
        e.preventDefault();
        try {
          const created = await call<{ id: string }>('POST', '/v1/platform/workspaces', { name: name.value });
          selected = created.id;
          history.replaceState(null, '', `#ws=${created.id}`);
          await refresh();
          toast('Workspace created. Invite its team leader next.');
        } catch (err) { fail(err); }
      },
    }, name, h('button', { class: 'primary', type: 'submit' }, 'Add')));
}

function detail() {
  const w = workspaces.find((x) => x.id === selected);
  if (!w || !team) {
    return h('section', { class: 'pf-card' }, h('div', { class: 'empty-state' }, 'Add a client workspace on the left to get started.'));
  }
  const stat = (n: number, l: string) => h('div', { class: 'stat' }, h('div', { class: 'n' }, String(n)), h('div', { class: 'l' }, l));
  return h('div', { class: 'stack', style: 'gap:20px' },
    h('section', { class: 'pf-card' },
      h('header', {}, h('h2', { dir: 'auto' }, w.name), h('span', { class: 'meta' }, `Created ${date(w.createdAt)}`)),
      h('div', { class: 'body' },
        h('div', { class: 'stats' },
          stat(w.admins, w.admins === 1 ? 'Admin' : 'Admins'),
          stat(w.agents, w.agents === 1 ? 'Agent' : 'Agents'),
          stat(w.available, 'Available now'),
          stat(w.unassigned, 'Chats waiting')),
        h('p', { class: 'meta' }, `${w.openConversations} open conversations · ${w.apps} connected ${w.apps === 1 ? 'app' : 'apps'} · ${ago(w.lastMessageAt)}`))),
    inviteCard(w.id),
    membersCard(w.id),
    team.invitations.length ? invitationsCard(w.id) : null);
}

function inviteCard(wsId: string) {
  const email = h('input', { type: 'email', name: 'email', placeholder: 'Email address', required: true, 'aria-label': 'Email' }) as HTMLInputElement;
  const role = h('select', { name: 'role', 'aria-label': 'Role' },
    h('option', { value: 'agent' }, 'Agent'), h('option', { value: 'admin' }, 'Admin (team leader)')) as HTMLSelectElement;
  let linkBox: HTMLElement | null = null;
  if (lastInvite) {
    const url = lastInvite.url;
    const input = h('input', { type: 'text', readOnly: true, value: url, 'aria-label': 'Invitation link', onfocus: (e: Event) => (e.target as HTMLInputElement).select() }) as HTMLInputElement;
    const copy = h('button', {
      type: 'button', class: 'primary',
      onclick: async () => {
        try { await navigator.clipboard.writeText(url); } catch { input.select(); document.execCommand('copy'); }
        copy.textContent = 'Copied ✓';
        setTimeout(() => { copy.textContent = 'Copy link'; }, 2000);
      },
    }, 'Copy link');
    linkBox = h('div', { class: 'invite-link' },
      h('p', {}, h('strong', {}, `Invitation for ${lastInvite.email} (${lastInvite.role})`)),
      h('div', { class: 'row' }, input, copy),
      h('p', { class: 'muted' }, 'Send this link privately, for example by WhatsApp. The person opens it and sets their own name and password. It works only for this email, expires in 7 days and is shown only now; if it gets lost, invite the same email again.'));
  }
  return h('section', { class: 'pf-card' },
    h('header', {}, h('h2', {}, 'Add an account')),
    h('div', { class: 'body' },
      h('form', {
        class: 'invite-form',
        onsubmit: async (e: Event) => {
          e.preventDefault();
          try {
            const res = await call<{ inviteUrl: string }>('POST', `/v1/platform/workspaces/${wsId}/invitations`, { email: email.value, role: role.value });
            lastInvite = { email: email.value, role: role.value, url: res.inviteUrl };
            await refresh();
          } catch (err) { fail(err); }
        },
      }, email, role, h('button', { class: 'primary', type: 'submit' }, 'Create invitation')),
      linkBox));
}

function membersCard(wsId: string) {
  const rows = team!.members.map((m) => {
    const roleCell = m.role === 'owner'
      ? h('span', { class: 'pill owner' }, 'Owner')
      : h('select', {
        'aria-label': `Role of ${m.name}`,
        onchange: async (e: Event) => {
          const to = (e.target as HTMLSelectElement).value;
          try {
            await call('PATCH', `/v1/platform/workspaces/${wsId}/members/${m.id}`, { role: to });
            toast(`${m.name} is now ${to === 'admin' ? 'an admin' : 'an agent'}.`);
            await refresh();
          } catch (err) { fail(err); await loadTeam(); }
        },
      }, h('option', { value: 'admin', selected: m.role === 'admin' }, 'Admin'), h('option', { value: 'agent', selected: m.role === 'agent' }, 'Agent'));
    const remove = m.role === 'owner' ? null : h('button', {
      class: 'danger',
      onclick: async () => {
        const note = m.openConversations ? ` Their ${m.openConversations} open conversations will go to other available teammates.` : '';
        if (!confirm(`Remove ${m.name} (${m.email}) from this workspace? They are signed out at once.${note}`)) return;
        try {
          await call('DELETE', `/v1/platform/workspaces/${wsId}/members/${m.id}`);
          toast(`${m.name} was removed.`);
          await refresh();
        } catch (err) { fail(err); }
      },
    }, 'Remove');
    return h('tr', {},
      h('td', {}, h('div', { class: 'who' }, h('span', { dir: 'auto' }, m.name), h('span', { class: 'e' }, m.email))),
      h('td', {}, roleCell),
      h('td', {}, h('span', { class: `pill${m.available ? ' on' : ''}` }, h('span', { class: 'd' }), m.available ? 'Available' : 'Away')),
      h('td', { class: 'num' }, String(m.openConversations)),
      h('td', { class: 'meta' }, date(m.joinedAt)),
      h('td', { style: 'text-align:right' }, remove));
  });
  return h('section', { class: 'pf-card' },
    h('header', {}, h('h2', {}, `Team (${team!.members.length})`)),
    team!.members.length
      ? h('div', { class: 'body', style: 'padding:4px 6px' }, h('table', { class: 'pf-table' },
        h('thead', {}, h('tr', {}, ...['Name', 'Role', 'Status', 'Open chats', 'Joined', ''].map((t) => h('th', {}, t)))),
        h('tbody', {}, ...rows)))
      : h('p', { class: 'empty' }, 'Nobody has joined yet. Create an invitation above.'));
}

function invitationsCard(wsId: string) {
  return h('section', { class: 'pf-card' },
    h('header', {}, h('h2', {}, `Waiting to join (${team!.invitations.length})`)),
    h('div', { class: 'body', style: 'padding:4px 6px' }, h('table', { class: 'pf-table' },
      h('thead', {}, h('tr', {}, ...['Email', 'Role', 'Invited', 'Expires', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, ...team!.invitations.map((i) => h('tr', {},
        h('td', {}, i.email),
        h('td', {}, i.role === 'admin' ? 'Admin' : 'Agent'),
        h('td', { class: 'meta' }, date(i.createdAt)),
        h('td', { class: 'meta' }, date(i.expiresAt)),
        h('td', { style: 'text-align:right' }, h('button', {
          class: 'danger',
          onclick: async () => {
            if (!confirm(`Cancel the invitation for ${i.email}? Their link stops working.`)) return;
            try {
              await call('DELETE', `/v1/platform/workspaces/${wsId}/invitations/${i.id}`);
              if (lastInvite?.email === i.email) lastInvite = null;
              await refresh();
            } catch (err) { fail(err); }
          },
        }, 'Cancel'))))))));
}

void boot();
