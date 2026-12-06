-- When each member's inbox is connected, for the Log in / Log out columns of
-- the agents report. A row with online = true is written when a member's first
-- inbox tab connects; online = false when their last one disconnects (signing
-- out, closing the tab, losing the connection). A reload within two minutes is
-- treated as staying connected.
create table member_presence_events (
  id            bigint generated always as identity primary key,
  workspace_id  uuid not null references workspaces(id),
  user_id       uuid not null references users(id),
  online        boolean not null,
  created_at    timestamptz not null default now()
);
create index member_presence_events_user_idx on member_presence_events (workspace_id, user_id, created_at);

alter table member_presence_events enable row level security;
alter table member_presence_events force row level security;
create policy tenant_isolation on member_presence_events
  using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id());
grant select, insert, delete on member_presence_events to app_user;
-- On start-up the server closes connections left open by the previous run.
grant select, insert on member_presence_events to app_jobs;
