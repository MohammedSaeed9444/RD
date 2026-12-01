-- Hosted Postgres services such as Supabase expose the public schema through an
-- automatic REST API, using the roles anon, authenticated and service_role, and
-- grant those roles every table and function by default. This platform talks to
-- the database only through its own API (as app_user), so those roles get nothing.
-- On a plain Postgres server the roles do not exist and this file does nothing.

-- Functions are executable by everyone unless revoked; app_user keeps its own grant.
revoke execute on all functions in schema public from public;
alter default privileges in schema public revoke execute on functions from public;
grant execute on function app_workspace_id(), lookup_app_by_widget_key(text),
  lookup_widget_session(text), lookup_user_workspaces(uuid), lookup_invitation(text) to app_user;

do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on all tables in schema public from %I', r);
      execute format('revoke all on all sequences in schema public from %I', r);
      execute format('revoke all on all functions in schema public from %I', r);
      execute format('alter default privileges in schema public revoke all on tables from %I', r);
      execute format('alter default privileges in schema public revoke all on sequences from %I', r);
      execute format('alter default privileges in schema public revoke all on functions from %I', r);
    end if;
  end loop;
end $$;
