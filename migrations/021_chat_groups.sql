-- Chat groups: admins keep a list per workspace (it starts with Captain and Customer).
-- Each chat belongs to one group; agents can move it to another group.
-- Agents put in a group get that group's chats; an agent in no group takes any chat.
-- A group nobody is in is open to everyone, so its chats never get stuck.
create table chat_groups (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces(id),
  name          text not null check (length(name) between 1 and 60),
  created_at    timestamptz not null default now(),
  unique (workspace_id, id)
);
create unique index chat_groups_name_idx on chat_groups (workspace_id, lower(name));

create table chat_group_members (
  workspace_id  uuid not null references workspaces(id),
  group_id      uuid not null,
  user_id       uuid not null references users(id),
  primary key (group_id, user_id),
  foreign key (workspace_id, group_id) references chat_groups(workspace_id, id) on delete cascade
);
create index chat_group_members_user_idx on chat_group_members (user_id);

do $$
declare t text;
begin
  foreach t in array array['chat_groups', 'chat_group_members'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id())',
      t);
  end loop;
end $$;
grant select, insert, update, delete on chat_groups, chat_group_members to app_user;

-- The chat's group, and the group new chats from an app start in.
-- Deleting a group clears these first (in the app), so no cascade is needed.
alter table conversations
  add column group_id uuid,
  add constraint conversations_group_fk foreign key (workspace_id, group_id) references chat_groups(workspace_id, id);
create index conversations_group_waiting_idx on conversations (workspace_id, group_id, created_at)
  where status = 'open' and assignee_id is null;
alter table apps
  add column default_group_id uuid,
  add constraint apps_default_group_fk foreign key (workspace_id, default_group_id) references chat_groups(workspace_id, id);

-- Moving a chat to another group is shown in its activity.
alter table conversation_events drop constraint conversation_events_kind_check;
alter table conversation_events add constraint conversation_events_kind_check
  check (kind in ('status', 'assigned', 'label_added', 'label_removed', 'group_changed'));

-- Every workspace starts with Captain, Customer, Quality, Emergency and Payment groups, in that
-- order. Apps whose name says driver or captain send new chats to Quality Group, the others
-- to Customer; existing chats follow their app.
insert into chat_groups (id, workspace_id, name, created_at)
select gen_random_uuid(), w.id, g.name, now() + g.pos * interval '1 millisecond'
from workspaces w cross join (values ('Captain', 0), ('Customer', 1), ('Quality Group', 2), ('Emergency Group', 3), ('Payment Group', 4)) as g(name, pos)
where not exists (select 1 from chat_groups x where x.workspace_id = w.id);

update apps a set default_group_id = g.id
from chat_groups g
where g.workspace_id = a.workspace_id
  and g.name = case when a.name ~* '(captain|driver|كابتن|سائق)' then 'Quality Group' else 'Customer' end;

update conversations c set group_id = a.default_group_id
from apps a where a.id = c.app_id and c.group_id is null and a.default_group_id is not null;
