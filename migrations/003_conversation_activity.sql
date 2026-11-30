-- Conversation activity shown in the thread ("Resolved by ...", "Assigned to ...").
-- conversation_events already records status changes; it now also records
-- assignments and labels, with details in data.
alter table conversation_events
  add column kind text not null default 'status' check (kind in ('status', 'assigned', 'label_added', 'label_removed')),
  add column data jsonb not null default '{}',
  alter column to_status drop not null,
  add constraint status_event_has_status check (kind <> 'status' or to_status is not null);

create index conversation_events_conv_idx on conversation_events (conversation_id, created_at);
