-- app_workspace_id() is used by every row-level security policy. Pin its search
-- path so a role with a different search_path cannot change what it calls.
alter function app_workspace_id() set search_path = pg_catalog;
