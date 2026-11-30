-- Agent essentials (Freshchat parity): saved replies, labels, satisfaction
-- ratings, business hours with an away message, and widget greeting.

-- ---------------------------------------------------------------------------
-- Workspace settings
alter table workspaces
  add column business_hours jsonb,               -- null = always open; see src/api/workspace/business-hours.ts
  add column away_message   text not null default 'Thanks for your message. We are away right now and will reply as soon as we are back.',
  add column greeting       text not null default 'Hi! How can we help?',
  add column csat_enabled   boolean not null default true;

-- ---------------------------------------------------------------------------
-- Saved replies, shared by the whole team. Shortcut is typed after "/" in the inbox.
create table canned_responses (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces(id),
  title         text not null,
  shortcut      text not null check (shortcut ~ '^[a-z0-9_-]{1,32}$'),
  body          text not null,
  created_by    uuid references users(id),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (workspace_id, shortcut)
);

-- ---------------------------------------------------------------------------
-- Labels on conversations
create table labels (
  id            uuid primary key,
  workspace_id  uuid not null references workspaces(id),
  name          text not null,
  color         text not null default 'gray' check (color in ('gray', 'blue', 'green', 'yellow', 'orange', 'red', 'purple')),
  created_at    timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, name)
);

create table conversation_labels (
  workspace_id    uuid not null references workspaces(id),
  conversation_id uuid not null,
  label_id        uuid not null,
  added_by        uuid references users(id),
  created_at      timestamptz not null default now(),
  primary key (conversation_id, label_id),
  foreign key (workspace_id, conversation_id) references conversations(workspace_id, id),
  foreign key (workspace_id, label_id) references labels(workspace_id, id) on delete cascade
);
create index conversation_labels_label_idx on conversation_labels (label_id);

-- ---------------------------------------------------------------------------
-- Customer satisfaction: one rating per conversation, after it is resolved.
create table csat_responses (
  id              uuid primary key,
  workspace_id    uuid not null references workspaces(id),
  conversation_id uuid not null unique,
  customer_id     uuid not null,
  assignee_id     uuid references users(id),   -- who handled it, for reporting
  rating          smallint not null check (rating between 1 and 5),
  comment         text check (length(comment) <= 2000),
  created_at      timestamptz not null default now(),
  foreign key (workspace_id, conversation_id) references conversations(workspace_id, id),
  foreign key (workspace_id, customer_id)     references customers(workspace_id, id)
);
create index csat_responses_ws_idx on csat_responses (workspace_id, created_at desc);

-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array['canned_responses', 'labels', 'conversation_labels', 'csat_responses'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I using (workspace_id = app_workspace_id()) with check (workspace_id = app_workspace_id())',
      t);
  end loop;
end $$;

grant select, insert, update, delete on canned_responses, labels, conversation_labels to app_user;
-- Ratings are written once by the customer and never edited.
grant select, insert on csat_responses to app_user;
