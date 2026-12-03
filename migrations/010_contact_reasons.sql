-- Contact reasons: why the customer got in touch, chosen by the agent when resolving.
-- Admins keep the list per workspace. Removing a reason archives it, so past
-- conversations keep their reason and reports stay correct.
create table contact_reasons (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces(id),
  name          text not null check (length(name) between 1 and 100),
  archived_at   timestamptz,
  created_at    timestamptz not null default now(),
  unique (workspace_id, id)
);
create unique index contact_reasons_active_name_idx on contact_reasons (workspace_id, lower(name)) where archived_at is null;

alter table contact_reasons enable row level security;
alter table contact_reasons force row level security;
create policy tenant_isolation on contact_reasons
  using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id());
grant select, insert, update on contact_reasons to app_user;

-- The reason given the last time the conversation was resolved.
alter table conversations
  add column contact_reason_id uuid,
  add constraint conversations_contact_reason_fk
    foreign key (workspace_id, contact_reason_id) references contact_reasons(workspace_id, id);
create index conversations_contact_reason_idx on conversations (workspace_id, contact_reason_id, resolved_at)
  where contact_reason_id is not null;
