-- A dedicated login for background sweeps (src/api/conversations/sweeper.service.ts),
-- so the running app never needs the database owner's password. It sees every
-- workspace (bypassrls) but can only do what the sweeps do. Its password is set
-- outside migrations. Set DATABASE_URL_SYSTEM to this role; migrations then run
-- with DATABASE_URL_MIGRATE (the owner).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'app_jobs') then
    create role app_jobs login nosuperuser bypassrls;
  end if;
end $$;

grant usage on schema public to app_jobs;
grant select on workspaces to app_jobs;
grant select, update on conversations, tickets to app_jobs;
grant insert on conversation_events, ticket_events to app_jobs;
