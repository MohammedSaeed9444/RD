-- Automatic distribution of new conversations among available agents.
-- auto_assign: hand new conversations to the available member with the fewest open ones.
-- max_open_per_agent: optional cap; when everyone is at the cap, conversations wait unassigned.
alter table workspaces
  add column auto_assign boolean not null default true,
  add column max_open_per_agent int check (max_open_per_agent is null or max_open_per_agent between 1 and 100);

-- Breaks ties: the member who received a conversation longest ago goes first.
alter table workspace_members add column last_assigned_at timestamptz;

create index if not exists conversations_open_assignee_idx on conversations (assignee_id) where status = 'open';
create index if not exists conversations_unassigned_queue_idx on conversations (created_at) where status = 'open' and assignee_id is null;
