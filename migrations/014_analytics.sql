-- Performance analytics: service-level targets, whether agents may see their
-- own figures, and indexes for reading a period's activity.
--
-- The events the reports read are already recorded:
--   creation, resolution, reopening  conversation_events (kind 'status', from/to status)
--   assignment and transfers         conversation_events (kind 'assigned', data.previousAssigneeId)
--   agent replies                    messages (sender_type 'agent'; automated ones are 'system')
--   availability changes             member_availability_events
--   customer ratings                 csat_responses
-- Every one carries a timestamp, the conversation or member, and workspace_id.
alter table workspaces
  add column sla_first_response_minutes int not null default 5 check (sla_first_response_minutes between 1 and 10080),
  add column sla_resolution_minutes int not null default 1440 check (sla_resolution_minutes between 1 and 43200),
  add column agent_analytics_enabled boolean not null default false;

create index if not exists messages_ws_created_idx on messages (workspace_id, created_at);
create index if not exists conversation_events_ws_created_idx on conversation_events (workspace_id, created_at);
create index if not exists conversations_ws_created_idx on conversations (workspace_id, created_at);
