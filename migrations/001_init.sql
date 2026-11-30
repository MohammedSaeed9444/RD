-- Phase 1 schema. Follows the "Database Schema: Support Platform MVP" doc.
-- Phase 2 tables (rules, rule_runs, webhooks) are left for a later migration.
--
-- Roles: this file runs as the migration role (a superuser in development).
-- The API connects as app_user, which cannot bypass row-level security.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_user') then
    create role app_user login nosuperuser nobypassrls;
  end if;
end $$;

-- Current tenant, set per transaction by the API: set_config('app.workspace_id', ...)
create function app_workspace_id() returns uuid
  language sql stable
  as $$ select nullif(current_setting('app.workspace_id', true), '')::uuid $$;

-- ---------------------------------------------------------------------------
-- Enums
create type member_role as enum ('owner', 'admin', 'agent');
create type app_platform as enum ('web', 'ios', 'android');
create type customer_kind as enum ('guest', 'identified');
create type conversation_status as enum ('open', 'pending', 'resolved', 'closed');
create type sender_type as enum ('customer', 'agent', 'system');
create type ticket_status as enum ('open', 'in_progress', 'pending', 'resolved', 'closed');
create type ticket_priority as enum ('low', 'normal', 'high', 'urgent');
create type ticket_source as enum ('manual', 'rule');

-- ---------------------------------------------------------------------------
-- Workspaces, agents and apps
create table workspaces (
  id                   uuid primary key,
  name                 text not null,
  slug                 text not null unique,
  timezone             text not null default 'UTC',
  pending_timeout_days int not null default 3,
  reopen_window_days   int not null default 7,
  ticket_close_days    int not null default 7,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

-- Global, not tenant-scoped: one login across workspaces
create table users (
  id                uuid primary key,
  email             text not null,
  name              text not null,
  password_hash     text,
  email_verified_at timestamptz,
  is_super_admin    boolean not null default false,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create unique index users_email_uq on users (lower(email));

create table workspace_members (
  workspace_id  uuid not null references workspaces(id),
  user_id       uuid not null references users(id),
  role          member_role not null default 'agent',
  is_available  boolean not null default false,
  deleted_at    timestamptz,
  created_at    timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create table invitations (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces(id),
  email         text not null,
  role          member_role not null default 'agent',
  token_hash    text not null unique,
  invited_by    uuid not null references users(id),
  expires_at    timestamptz not null,
  accepted_at   timestamptz,
  created_at    timestamptz not null default now()
);

create table apps (
  id                 uuid primary key,
  workspace_id       uuid not null references workspaces(id),
  name               text not null,
  platform           app_platform not null,
  widget_key         text not null unique,
  require_identity   boolean not null default false,
  allowed_domains    text[] not null default '{}',
  widget_settings    jsonb not null default '{}',
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (workspace_id, id)
);

create table app_signing_keys (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces(id),
  app_id        uuid not null,
  kid           text not null unique,
  secret_enc    bytea not null,
  created_by    uuid not null references users(id),
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, app_id) references apps(workspace_id, id)
);

-- ---------------------------------------------------------------------------
-- Customers and identity
create table customers (
  id               uuid primary key,
  workspace_id     uuid not null references workspaces(id),
  kind             customer_kind not null,
  external_id      text,
  guest_token_hash text,
  name             text,
  email            text,
  attributes       jsonb not null default '{}',
  merged_into_id   uuid,
  first_app_id     uuid,
  last_seen_at     timestamptz,
  deleted_at       timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, merged_into_id) references customers(workspace_id, id),
  foreign key (workspace_id, first_app_id)   references apps(workspace_id, id),
  check ((kind = 'identified') = (external_id is not null))
);
create unique index customers_external_uq
  on customers (workspace_id, external_id) where external_id is not null;
create unique index customers_guest_uq
  on customers (workspace_id, guest_token_hash) where guest_token_hash is not null;

create table widget_sessions (
  id              uuid primary key,
  workspace_id    uuid not null references workspaces(id),
  app_id          uuid not null,
  customer_id     uuid not null,
  signing_key_id  uuid,
  token_hash      text not null unique,
  user_agent      text,
  ip_address      inet,
  expires_at      timestamptz not null,
  revoked_at      timestamptz,
  created_at      timestamptz not null default now(),
  foreign key (workspace_id, app_id)         references apps(workspace_id, id),
  foreign key (workspace_id, customer_id)    references customers(workspace_id, id),
  foreign key (workspace_id, signing_key_id) references app_signing_keys(workspace_id, id)
);
create index widget_sessions_customer_idx on widget_sessions (customer_id);

-- ---------------------------------------------------------------------------
-- Conversations and messages
create table conversations (
  id                       uuid primary key,
  workspace_id             uuid not null references workspaces(id),
  app_id                   uuid not null,
  customer_id              uuid not null,
  status                   conversation_status not null default 'open',
  assignee_id              uuid references users(id),
  subject                  text,
  last_message_at          timestamptz,
  customer_last_read       timestamptz,
  agent_last_read          timestamptz,
  first_response_at        timestamptz,
  pending_since            timestamptz,
  closed_at                timestamptz,
  previous_conversation_id uuid,
  resolved_at              timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, app_id)      references apps(workspace_id, id),
  foreign key (workspace_id, customer_id) references customers(workspace_id, id),
  foreign key (workspace_id, previous_conversation_id) references conversations(workspace_id, id)
);
create index conversations_inbox_idx on conversations (workspace_id, status, last_message_at desc);
create index conversations_assignee_idx on conversations (workspace_id, assignee_id, status);
create index conversations_sweep_idx on conversations (status, resolved_at, pending_since);

create table conversation_events (
  id              uuid primary key,
  workspace_id    uuid not null references workspaces(id),
  conversation_id uuid not null,
  actor_type      text not null,
  actor_user_id   uuid references users(id),
  from_status     conversation_status,
  to_status       conversation_status not null,
  created_at      timestamptz not null default now(),
  foreign key (workspace_id, conversation_id) references conversations(workspace_id, id)
);

create table messages (
  id                 uuid primary key,
  workspace_id       uuid not null references workspaces(id),
  conversation_id    uuid not null,
  sender_type        sender_type not null,
  sender_user_id     uuid references users(id),
  sender_customer_id uuid,
  body               text not null,
  is_internal        boolean not null default false,
  client_message_id  text,
  edited_at          timestamptz,
  deleted_at         timestamptz,
  search             tsvector generated always as (to_tsvector('simple', body)) stored,
  created_at         timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, conversation_id) references conversations(workspace_id, id),
  check (not (is_internal and sender_type = 'customer'))
);
create unique index messages_idem_uq
  on messages (conversation_id, client_message_id) where client_message_id is not null;
create index messages_conv_idx on messages (conversation_id, created_at);
create index messages_search_idx on messages using gin (search);

create table attachments (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces(id),
  message_id    uuid not null,
  storage_key   text not null,
  file_name     text not null,
  content_type  text not null,
  size_bytes    bigint not null,
  created_at    timestamptz not null default now(),
  foreign key (workspace_id, message_id) references messages(workspace_id, id)
);

-- ---------------------------------------------------------------------------
-- Tickets
create table workspace_counters (
  workspace_id    uuid primary key references workspaces(id),
  next_ticket_no  bigint not null default 1
);

create table tickets (
  id               uuid primary key,
  workspace_id     uuid not null references workspaces(id),
  number           bigint not null,
  conversation_id  uuid,
  customer_id      uuid,
  title            text not null,
  description      text,
  status           ticket_status not null default 'open',
  priority         ticket_priority not null default 'normal',
  assignee_id      uuid references users(id),
  source           ticket_source not null default 'manual',
  rule_id          uuid,
  dedupe_key       text,
  created_by       uuid references users(id),
  due_at           timestamptz,
  resolved_at      timestamptz,
  closed_at        timestamptz,
  search           tsvector generated always as
                     (to_tsvector('simple', title || ' ' || coalesce(description, ''))) stored,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, number),
  foreign key (workspace_id, conversation_id) references conversations(workspace_id, id),
  foreign key (workspace_id, customer_id)     references customers(workspace_id, id),
  check ((source = 'rule') = (rule_id is not null))
);
create unique index tickets_dedupe_uq on tickets (workspace_id, dedupe_key) where dedupe_key is not null;
create index tickets_queue_idx on tickets (workspace_id, status, priority, created_at);
create index tickets_conv_idx  on tickets (conversation_id);
create index tickets_sweep_idx on tickets (status, resolved_at);

create table ticket_events (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces(id),
  ticket_id     uuid not null,
  actor_user_id uuid references users(id),
  kind          text not null,
  data          jsonb not null default '{}',
  created_at    timestamptz not null default now(),
  foreign key (workspace_id, ticket_id) references tickets(workspace_id, id)
);

-- ---------------------------------------------------------------------------
-- Audit
create table audit_logs (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces(id),
  actor_user_id uuid references users(id),
  action        text not null,
  target_type   text,
  target_id     uuid,
  ip_address    inet,
  data          jsonb not null default '{}',
  created_at    timestamptz not null default now()
);
create index audit_logs_idx on audit_logs (workspace_id, created_at desc);

-- Not tenant-scoped: every super-admin read of customer content
create table admin_access_log (
  id              uuid primary key,
  admin_user_id   uuid not null references users(id),
  workspace_id    uuid not null references workspaces(id),
  reason          text not null,
  scope           text not null,
  target_id       uuid,
  created_at      timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Row-level security: every tenant table is visible only for the current workspace.
do $$
declare t text;
begin
  foreach t in array array[
    'workspace_members', 'invitations', 'apps', 'app_signing_keys', 'customers',
    'widget_sessions', 'conversations', 'conversation_events', 'messages', 'attachments',
    'workspace_counters', 'tickets', 'ticket_events', 'audit_logs'
  ] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id())',
      t);
  end loop;
end $$;

alter table workspaces enable row level security;
alter table workspaces force row level security;
create policy tenant_isolation on workspaces
  using (id = app_workspace_id()) with check (id = app_workspace_id());

-- Owners can see operator reads of their own workspace; nobody can change them.
alter table admin_access_log enable row level security;
alter table admin_access_log force row level security;
create policy tenant_read on admin_access_log for select using (workspace_id = app_workspace_id());

-- ---------------------------------------------------------------------------
-- Lookups that happen before the tenant is known. Each returns only the
-- minimum needed and runs with the owner's rights (security definer).
create function lookup_app_by_widget_key(p_key text)
  returns table (workspace_id uuid, app_id uuid, platform app_platform,
                 allowed_domains text[], require_identity boolean)
  language sql stable security definer set search_path = public
  as $$ select a.workspace_id, a.id, a.platform, a.allowed_domains, a.require_identity
        from apps a where a.widget_key = p_key $$;

create function lookup_widget_session(p_token_hash text)
  returns table (session_id uuid, workspace_id uuid, app_id uuid, customer_id uuid)
  language sql stable security definer set search_path = public
  as $$ select s.id, s.workspace_id, s.app_id, s.customer_id
        from widget_sessions s
        where s.token_hash = p_token_hash and s.revoked_at is null and s.expires_at > now() $$;

create function lookup_user_workspaces(p_user_id uuid)
  returns table (workspace_id uuid, role member_role, workspace_name text)
  language sql stable security definer set search_path = public
  as $$ select m.workspace_id, m.role, w.name
        from workspace_members m join workspaces w on w.id = m.workspace_id
        where m.user_id = p_user_id and m.deleted_at is null
        order by m.created_at $$;

create function lookup_invitation(p_token_hash text)
  returns table (invitation_id uuid, workspace_id uuid, email text, role member_role)
  language sql stable security definer set search_path = public
  as $$ select i.id, i.workspace_id, i.email, i.role
        from invitations i
        where i.token_hash = p_token_hash and i.accepted_at is null and i.expires_at > now() $$;

-- ---------------------------------------------------------------------------
-- Grants. audit_logs and admin_access_log are insert-only for the app.
grant usage on schema public to app_user;
grant select, insert, update, delete on all tables in schema public to app_user;
revoke update, delete on audit_logs, admin_access_log from app_user;
revoke insert on admin_access_log from app_user;
grant execute on function app_workspace_id(), lookup_app_by_widget_key(text),
  lookup_widget_session(text), lookup_user_workspaces(uuid), lookup_invitation(text) to app_user;
