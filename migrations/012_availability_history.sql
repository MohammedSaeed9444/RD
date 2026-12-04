-- History of each member's Available / Away switch, so the dashboard can show
-- how long each agent was available. A trigger records every change, whatever
-- code path makes it (the switch, removal from the team, account deletion).
create table member_availability_events (
  id            bigint generated always as identity primary key,
  workspace_id  uuid not null references workspaces(id),
  user_id       uuid not null references users(id),
  available     boolean not null,
  created_at    timestamptz not null default now()
);
create index member_availability_events_user_idx on member_availability_events (workspace_id, user_id, created_at);

alter table member_availability_events enable row level security;
alter table member_availability_events force row level security;
create policy tenant_isolation on member_availability_events
  using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id());
-- Written only by the trigger below (which runs as the caller) and read by reports.
grant select, insert on member_availability_events to app_user;

create function record_availability_change() returns trigger language plpgsql
set search_path = public, pg_temp as $$
begin
  insert into member_availability_events (workspace_id, user_id, available)
  values (new.workspace_id, new.user_id, new.is_available);
  return new;
end $$;

create trigger workspace_members_availability_history
  after update of is_available on workspace_members
  for each row when (old.is_available is distinct from new.is_available)
  execute function record_availability_change();

create trigger workspace_members_availability_on_join
  after insert on workspace_members
  for each row when (new.is_available)
  execute function record_availability_change();

-- Tracking starts now: record everyone's current state as the starting point.
insert into member_availability_events (workspace_id, user_id, available)
select workspace_id, user_id, is_available from workspace_members where deleted_at is null;
