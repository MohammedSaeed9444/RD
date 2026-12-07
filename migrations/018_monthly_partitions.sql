-- messages and conversation_events become monthly range partitions on created_at.
--
-- No data is copied: each existing table is renamed and attached as the first
-- partition, covering everything before the start of next month. New months get
-- their own partitions (ensure_month_partitions, run by the Go server's
-- maintenance job), each with row-level security.
--
-- A unique index on a partitioned table must include the partition key, so
-- message idempotency (one message per conversation and clientMessageId) moves
-- to message_keys. attachments loses its foreign key to messages for the same
-- reason (nothing writes attachments yet).
--
-- Attaching checks the old rows once (a scan); run it in a quiet moment.

-- ---------------------------------------------------------------------------
-- Idempotency keys
create table message_keys (
  workspace_id       uuid not null references workspaces(id),
  conversation_id    uuid not null,
  client_message_id  text not null,
  message_id         uuid not null,
  message_created_at timestamptz not null,
  customer_id        uuid,
  created_at         timestamptz not null default now(),
  primary key (conversation_id, client_message_id)
);
create index message_keys_customer_idx on message_keys (customer_id, client_message_id) where customer_id is not null;
alter table message_keys enable row level security;
alter table message_keys force row level security;
create policy tenant_isolation on message_keys
  using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id());
grant select, insert, update on message_keys to app_user;

insert into message_keys (workspace_id, conversation_id, client_message_id, message_id, message_created_at, customer_id, created_at)
select m.workspace_id, m.conversation_id, m.client_message_id, m.id, m.created_at, c.customer_id, m.created_at
from messages m join conversations c on c.id = m.conversation_id
where m.client_message_id is not null
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Foreign keys that point at messages cannot stay.
do $$
declare r record;
begin
  for r in select conrelid::regclass as tbl, conname from pg_constraint
           where contype = 'f' and confrelid = 'messages'::regclass loop
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Rename the old tables and their index-backed names, so the new parents can use them.
alter table messages rename to messages_legacy;
alter table messages_legacy rename constraint messages_pkey to messages_legacy_pkey;
alter table messages_legacy rename constraint messages_workspace_id_id_key to messages_legacy_workspace_id_id_key;
alter index messages_idem_uq rename to messages_legacy_idem_uq;
alter index messages_conv_idx rename to messages_legacy_conv_idx;
alter index messages_search_idx rename to messages_legacy_search_idx;
alter index messages_ws_created_idx rename to messages_legacy_ws_created_idx;

alter table conversation_events rename to conversation_events_legacy;
alter table conversation_events_legacy rename constraint conversation_events_pkey to conversation_events_legacy_pkey;
alter index conversation_events_conv_idx rename to conversation_events_legacy_conv_idx;
alter index conversation_events_ws_created_idx rename to conversation_events_legacy_ws_created_idx;

-- ---------------------------------------------------------------------------
-- New partitioned parents, same columns and rules.
create table messages (
  id                 uuid not null,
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
  primary key (id, created_at),
  foreign key (workspace_id, conversation_id) references conversations(workspace_id, id),
  constraint messages_check check (not (is_internal and sender_type = 'customer'))
) partition by range (created_at);
create index messages_conv_idx on messages (conversation_id, created_at);
create index messages_search_idx on messages using gin (search);
create index messages_ws_created_idx on messages (workspace_id, created_at);

create table conversation_events (
  id              uuid not null,
  workspace_id    uuid not null references workspaces(id),
  conversation_id uuid not null,
  actor_type      text not null,
  actor_user_id   uuid references users(id),
  from_status     conversation_status,
  to_status       conversation_status,
  created_at      timestamptz not null default now(),
  kind            text not null default 'status',
  data            jsonb not null default '{}',
  primary key (id, created_at),
  foreign key (workspace_id, conversation_id) references conversations(workspace_id, id),
  constraint conversation_events_kind_check check (kind in ('status', 'assigned', 'label_added', 'label_removed')),
  constraint status_event_has_status check (kind <> 'status' or to_status is not null)
) partition by range (created_at);
create index conversation_events_conv_idx on conversation_events (conversation_id, created_at);
create index conversation_events_ws_created_idx on conversation_events (workspace_id, created_at);

-- ---------------------------------------------------------------------------
-- Attach the old tables as the partitions for everything before next month.
do $$
declare
  boundary text := to_char(date_trunc('month', now() at time zone 'UTC') + interval '1 month', 'YYYY-MM-DD') || ' 00:00:00+00';
begin
  -- The partition's primary key must match the parent's (id, created_at).
  create unique index messages_legacy_id_created_uq on messages_legacy (id, created_at);
  alter table messages_legacy drop constraint messages_legacy_pkey,
    add constraint messages_legacy_pkey primary key using index messages_legacy_id_created_uq;
  execute format('alter table messages_legacy add constraint messages_legacy_range check (created_at < %L::timestamptz)', boundary);
  execute format('alter table messages attach partition messages_legacy for values from (minvalue) to (%L)', boundary);

  create unique index conversation_events_legacy_id_created_uq on conversation_events_legacy (id, created_at);
  alter table conversation_events_legacy drop constraint conversation_events_legacy_pkey,
    add constraint conversation_events_legacy_pkey primary key using index conversation_events_legacy_id_created_uq;
  execute format('alter table conversation_events_legacy add constraint conversation_events_legacy_range check (created_at < %L::timestamptz)', boundary);
  execute format('alter table conversation_events attach partition conversation_events_legacy for values from (minvalue) to (%L)', boundary);
end $$;

alter table messages enable row level security;
alter table messages force row level security;
create policy tenant_isolation on messages
  using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id());
alter table conversation_events enable row level security;
alter table conversation_events force row level security;
create policy tenant_isolation on conversation_events
  using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id());

grant select, insert, update, delete on messages, conversation_events to app_user;
grant insert on conversation_events to app_jobs;
grant select on messages, conversation_events, message_keys to app_jobs;

-- ---------------------------------------------------------------------------
-- Month partitions: this month (if not covered) through months_ahead months
-- from now, plus a default partition as a safety net. Each one gets row-level
-- security like every tenant table. Runs with the owner's rights.
create function ensure_month_partitions(months_ahead int default 3) returns int
  language plpgsql security definer set search_path = public as $$
declare
  t text;
  i int;
  m timestamptz;
  part text;
  made int := 0;
begin
  foreach t in array array['messages', 'conversation_events'] loop
    for i in 0..months_ahead loop
      m := date_trunc('month', now() at time zone 'UTC') at time zone 'UTC' + make_interval(months => i);
      part := t || '_' || to_char(m at time zone 'UTC', 'YYYY_MM');
      continue when to_regclass(part) is not null;
      begin
        execute format('create table %I partition of %I for values from (%L) to (%L)',
          part, t, m, m + interval '1 month');
      exception when invalid_object_definition then
        continue; -- this month is inside an existing partition (the attached old table)
      end;
      execute format('alter table %I enable row level security', part);
      execute format('alter table %I force row level security', part);
      execute format('create policy tenant_isolation on %I using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id())', part);
      made := made + 1;
    end loop;
    part := t || '_default';
    if to_regclass(part) is null then
      execute format('create table %I partition of %I default', part, t);
      execute format('alter table %I enable row level security', part);
      execute format('alter table %I force row level security', part);
      execute format('create policy tenant_isolation on %I using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id())', part);
    end if;
  end loop;
  return made;
end $$;

revoke execute on function ensure_month_partitions(int) from public;
grant execute on function ensure_month_partitions(int) to app_jobs;

select ensure_month_partitions(3);
