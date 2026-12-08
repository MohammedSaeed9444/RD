-- Go backend: what the load test showed the platform needs (go/REQUIREMENTS.md).
--
--   * Each member's open conversations as a column, so automatic assignment picks
--     one member with "for update skip locked" instead of locking every member.
--   * Open / unassigned totals kept on write (sharded, so writers rarely meet).
--   * The last message and reply state stored on the conversation, so the inbox
--     list reads columns instead of aggregating messages for every open chat.
--   * Hourly analytics rollups, filled from a small insert-only queue.
--   * Indexes for time ranges and session clean-up.
--
-- After this migration the database is for the Go server (see go/DESIGN.md).

-- ---------------------------------------------------------------------------
-- Member load
alter table workspace_members add column open_count int not null default 0;

update workspace_members m set open_count = x.n
from (select workspace_id, assignee_id, count(*)::int as n from conversations
      where status = 'open' and assignee_id is not null group by workspace_id, assignee_id) x
where x.workspace_id = m.workspace_id and x.assignee_id = m.user_id;

create index workspace_members_pick_idx on workspace_members (workspace_id, open_count, last_assigned_at)
  where is_available and deleted_at is null;

-- ---------------------------------------------------------------------------
-- Running counts, 16 shards per workspace: totals are the sum of the shards.
-- Each transaction writes only the shard picked by its transaction id.
create table conversation_counts (
  workspace_id    uuid not null references workspaces(id),
  shard           smallint not null check (shard between 0 and 15),
  open_all        int not null default 0,
  open_unassigned int not null default 0,
  primary key (workspace_id, shard)
);
alter table conversation_counts enable row level security;
alter table conversation_counts force row level security;
create policy tenant_isolation on conversation_counts
  using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id());
grant select, insert, update on conversation_counts to app_user;
grant select, insert, update on conversation_counts to app_jobs;
grant select, update on workspace_members to app_jobs;

insert into conversation_counts (workspace_id, shard, open_all, open_unassigned)
select workspace_id, 0, count(*)::int, (count(*) filter (where assignee_id is null))::int
from conversations where status = 'open' group by workspace_id;

-- Keeps member loads and the running counts right, whatever code path changes a
-- conversation (agents, the timer, member removal).
create function conversations_track_counts() returns trigger language plpgsql
set search_path = public, pg_temp as $$
declare
  ws uuid;
  old_open boolean := false;
  new_open boolean := false;
  old_un boolean := false;
  new_un boolean := false;
  old_who uuid;
  new_who uuid;
  d_all int;
  d_un int;
begin
  if tg_op = 'DELETE' then ws := old.workspace_id; else ws := new.workspace_id; end if;
  if tg_op <> 'INSERT' then
    old_open := old.status = 'open';
    old_un := old_open and old.assignee_id is null;
    if old_open then old_who := old.assignee_id; end if;
  end if;
  if tg_op <> 'DELETE' then
    new_open := new.status = 'open';
    new_un := new_open and new.assignee_id is null;
    if new_open then new_who := new.assignee_id; end if;
  end if;
  if old_who is distinct from new_who then
    -- Moving a conversation between two members locks both rows in user_id
    -- order, so two opposite moves cannot deadlock.
    if old_who is not null and new_who is not null then
      perform 1 from workspace_members where workspace_id = ws and user_id in (old_who, new_who)
      order by user_id for update;
    end if;
    if old_who is not null then
      update workspace_members set open_count = greatest(open_count - 1, 0) where workspace_id = ws and user_id = old_who;
    end if;
    if new_who is not null then
      update workspace_members set open_count = open_count + 1 where workspace_id = ws and user_id = new_who;
    end if;
  end if;
  d_all := new_open::int - old_open::int;
  d_un := new_un::int - old_un::int;
  if d_all <> 0 or d_un <> 0 then
    insert into conversation_counts (workspace_id, shard, open_all, open_unassigned)
    -- One shard per transaction (from its id): creating and assigning a chat in
    -- one transaction updates the same row twice instead of locking two rows in
    -- random order, which deadlocked under load.
    values (ws, (txid_current() % 16)::smallint, d_all, d_un)
    on conflict (workspace_id, shard) do update
      set open_all = conversation_counts.open_all + excluded.open_all,
          open_unassigned = conversation_counts.open_unassigned + excluded.open_unassigned;
  end if;
  return null;
end $$;

create trigger conversations_counts
  after insert or delete or update of status, assignee_id on conversations
  for each row execute function conversations_track_counts();

-- ---------------------------------------------------------------------------
-- Last message and reply state on the conversation.
alter table conversations
  add column last_message_body        text,
  add column last_sender              sender_type,
  add column last_customer_message_at timestamptz,
  add column last_agent_message_at    timestamptz,
  add column awaiting_since           timestamptz,   -- earliest customer message not yet answered
  add column first_response_by        uuid references users(id),
  add column resolved_by              uuid references users(id);

update conversations c set
  last_message_body = lm.body,
  last_sender = lm.sender_type
from (select distinct on (conversation_id) conversation_id, body, sender_type
      from messages where not is_internal order by conversation_id, created_at desc, id desc) lm
where lm.conversation_id = c.id;

update conversations c set
  last_customer_message_at = x.lc,
  last_agent_message_at = x.la
from (select conversation_id,
             max(created_at) filter (where sender_type = 'customer') as lc,
             max(created_at) filter (where sender_type = 'agent') as la
      from messages where not is_internal and deleted_at is null group by conversation_id) x
where x.conversation_id = c.id;

update conversations c set awaiting_since = x.since
from (select m.conversation_id, min(m.created_at) as since
      from messages m join conversations c2 on c2.id = m.conversation_id
      where m.sender_type = 'customer' and not m.is_internal and m.deleted_at is null
        and m.created_at > coalesce(c2.last_agent_message_at, '-infinity')
      group by m.conversation_id) x
where x.conversation_id = c.id;

update conversations c set first_response_by = f.sender_user_id
from (select distinct on (conversation_id) conversation_id, sender_user_id
      from messages where sender_type = 'agent' and not is_internal and deleted_at is null
      order by conversation_id, created_at) f
where f.conversation_id = c.id;

update conversations c set resolved_by = r.actor_user_id
from (select distinct on (conversation_id) conversation_id, actor_user_id
      from conversation_events where kind = 'status' and to_status = 'resolved'
      order by conversation_id, created_at desc) r
where r.conversation_id = c.id and c.status in ('resolved', 'closed');

-- Inbox lists: keyset pages on (last_message_at, id).
create index conversations_list_idx on conversations (workspace_id, status, last_message_at desc nulls last, id desc);
create index conversations_assignee_list_idx on conversations (workspace_id, assignee_id, status, last_message_at desc nulls last, id desc);
create index conversations_all_list_idx on conversations (workspace_id, last_message_at desc nulls last, id desc);
create index conversations_waiting_idx on conversations (workspace_id, status, (last_sender = 'customer') desc, last_message_at)
  where status = 'open';
create index conversations_customer_idx on conversations (customer_id, created_at desc);
create index conversations_resolved_at_idx on conversations (workspace_id, resolved_at) where resolved_at is not null;
-- Reports' SLA breaches look only at conversations still waiting.
create index conversations_unfinished_idx on conversations (workspace_id, created_at) where status in ('open', 'pending');

-- Time ranges and clean-up.
create index tickets_ws_created_idx on tickets (workspace_id, created_at);
create index widget_sessions_expiry_idx on widget_sessions (expires_at);
create index widget_sessions_key_idx on widget_sessions (signing_key_id) where revoked_at is null;
create index csat_responses_conv_idx on csat_responses (conversation_id);
grant select, delete on widget_sessions to app_jobs;

-- ---------------------------------------------------------------------------
-- Analytics. The write path appends to analytics_events (no shared rows); a
-- job folds them into analytics_hourly and deletes them. Reports read the
-- rollups plus whatever is not folded yet.
create table analytics_events (
  id              bigint generated always as identity primary key,
  workspace_id    uuid not null references workspaces(id),
  at              timestamptz not null,       -- the hour it counts in
  app_id          uuid not null,
  agent_id        uuid,                       -- null: the team, not a person
  conversation_id uuid,
  kind            smallint not null,
  value           int not null default 1,     -- +1, or -1 to take back (a reopened resolution)
  seconds         int,
  created_at      timestamptz not null default now()
);
create index analytics_events_ws_at_idx on analytics_events (workspace_id, at);

create table analytics_hourly (
  workspace_id            uuid not null references workspaces(id),
  hour                    timestamptz not null,
  app_id                  uuid not null,
  agent_id                uuid not null,     -- 00000000-0000-0000-0000-000000000000 = the team
  new_conversations       int not null default 0,
  first_responses         int not null default 0,
  first_response_sum      bigint not null default 0,
  first_response_hist     int[] not null default '{}',
  next_responses          int not null default 0,
  next_response_sum       bigint not null default 0,
  next_response_hist      int[] not null default '{}',
  resolved                int not null default 0,
  resolution_sum          bigint not null default 0,
  resolution_hist         int[] not null default '{}',
  resolves                int not null default 0,
  reopened                int not null default 0,
  first_sla_met           int not null default 0,
  first_sla_measured      int not null default 0,
  resolution_sla_met      int not null default 0,
  resolution_sla_measured int not null default 0,
  transfers_in            int not null default 0,
  transfers_out           int not null default 0,
  ratings                 int not null default 0,
  rating_sum              int not null default 0,
  satisfied               int not null default 0,
  -- Conversations first replied in this hour: by this agent, or (team row) by anyone.
  handled                 int not null default 0,
  primary key (workspace_id, hour, app_id, agent_id)
);

-- Element-wise sum of histogram arrays (shorter arrays count as zeros).
create function int_array_add(a int[], b int[]) returns int[]
language sql immutable parallel safe as $$
  select coalesce(array_agg(coalesce(x, 0) + coalesce(y, 0) order by i), '{}')
  from unnest(a, b) with ordinality as t(x, y, i)
$$;
create aggregate int_array_sum(int[]) (sfunc = int_array_add, stype = int[], initcond = '{}');

-- The first hour each agent (and, as agent 00000000-..., anyone) replied in
-- each conversation. Inserting a new row is what counts the conversation as
-- handled in analytics_hourly, so reports never scan this table.
create table analytics_handled (
  workspace_id    uuid not null references workspaces(id),
  hour            timestamptz not null,
  agent_id        uuid not null,
  conversation_id uuid not null,
  app_id          uuid not null,
  primary key (workspace_id, agent_id, conversation_id)
);
create index analytics_handled_agent_hour_idx on analytics_handled (workspace_id, agent_id, hour);

do $$
declare t text;
begin
  foreach t in array array['analytics_events', 'analytics_hourly', 'analytics_handled'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id())',
      t);
  end loop;
end $$;

grant select, insert on analytics_events, analytics_handled to app_user;
grant select on analytics_hourly to app_user;
grant select, insert, update, delete on analytics_events, analytics_hourly, analytics_handled to app_jobs;
grant select on conversations, apps, customers, workspace_members, users, csat_responses, member_availability_events to app_jobs;
