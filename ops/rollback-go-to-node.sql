-- ROLLBACK: turn a database migrated for the Go server (017-021) back
-- into the layout the Node server reads (016). Keeps every chat, message and
-- event, including those written by Go after the switch. Drops only what Go
-- added: running counts, analytics rollups, message keys, extra indexes and grants.
--
-- Run as the database owner in one transaction, then redeploy Node (750786b).
-- Tested on the staging copy: afterwards the layout matches live at 016 exactly.

begin;

-- 021: chat groups. Group moves are only activity lines; Node has no group, so they go.
delete from conversation_events where kind = 'group_changed';
alter table conversation_events drop constraint conversation_events_kind_check;
alter table conversation_events add constraint conversation_events_kind_check
  check (kind in ('status', 'assigned', 'label_added', 'label_removed'));
alter table conversations drop column group_id;
alter table apps drop column default_group_id;
drop table chat_group_members;
drop table chat_groups;

-- 020
alter table conversations drop column reopened_at;

-- 019
drop table analytics_state;

-- 018: monthly partitions back to plain tables
drop function ensure_month_partitions(int);

alter table messages detach partition messages_legacy;
alter table conversation_events detach partition conversation_events_legacy;
alter table messages_legacy drop constraint messages_legacy_range;
alter table conversation_events_legacy drop constraint conversation_events_legacy_range;

-- Rows Go wrote into newer month partitions move back into the old tables.
insert into messages_legacy (id, workspace_id, conversation_id, sender_type, sender_user_id, sender_customer_id,
                             body, is_internal, client_message_id, edited_at, deleted_at, created_at)
select id, workspace_id, conversation_id, sender_type, sender_user_id, sender_customer_id,
       body, is_internal, client_message_id, edited_at, deleted_at, created_at
from messages;
insert into conversation_events_legacy (id, workspace_id, conversation_id, actor_type, actor_user_id,
                                        from_status, to_status, created_at, kind, data)
select id, workspace_id, conversation_id, actor_type, actor_user_id, from_status, to_status, created_at, kind, data
from conversation_events;

drop table messages;             -- the partitioned parent and its month partitions
drop table conversation_events;
drop table message_keys;

alter table messages_legacy drop constraint messages_legacy_pkey;
alter table messages_legacy add constraint messages_pkey primary key (id);
alter table messages_legacy rename constraint messages_legacy_workspace_id_id_key to messages_workspace_id_id_key;
alter index messages_legacy_idem_uq rename to messages_idem_uq;
alter index messages_legacy_conv_idx rename to messages_conv_idx;
alter index messages_legacy_search_idx rename to messages_search_idx;
alter index messages_legacy_ws_created_idx rename to messages_ws_created_idx;
alter table messages_legacy rename to messages;

alter table conversation_events_legacy drop constraint conversation_events_legacy_pkey;
alter table conversation_events_legacy add constraint conversation_events_pkey primary key (id);
alter index conversation_events_legacy_conv_idx rename to conversation_events_conv_idx;
alter index conversation_events_legacy_ws_created_idx rename to conversation_events_ws_created_idx;
alter table conversation_events_legacy rename to conversation_events;

alter table attachments add constraint attachments_workspace_id_message_id_fkey
  foreign key (workspace_id, message_id) references messages(workspace_id, id);

-- 017
drop trigger conversations_counts on conversations;
drop function conversations_track_counts();
drop table conversation_counts, analytics_events, analytics_hourly, analytics_handled;
drop aggregate int_array_sum(int[]);
drop function int_array_add(int[], int[]);

drop index conversations_list_idx, conversations_assignee_list_idx, conversations_all_list_idx,
  conversations_waiting_idx, conversations_customer_idx, conversations_resolved_at_idx,
  conversations_unfinished_idx, tickets_ws_created_idx, widget_sessions_expiry_idx,
  widget_sessions_key_idx, csat_responses_conv_idx, workspace_members_pick_idx;
alter table conversations
  drop column last_message_body, drop column last_sender, drop column last_customer_message_at,
  drop column last_agent_message_at, drop column awaiting_since, drop column first_response_by,
  drop column resolved_by;
alter table workspace_members drop column open_count;

revoke select, update on workspace_members from app_jobs;
revoke select, delete on widget_sessions from app_jobs;
revoke select on apps, customers, users, csat_responses, member_availability_events from app_jobs;

delete from schema_migrations where name in
  ('017_go_scaling.sql', '018_monthly_partitions.sql', '019_analytics_backfill_state.sql', '020_reopen_first_response.sql',
   '021_chat_groups.sql');

commit;
