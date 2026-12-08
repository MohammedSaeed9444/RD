-- Records that the first-start analytics backfill finished. Without it, a start
-- that was stopped half way (a restart during deploy) leaves some rollup rows
-- behind, and the next start would take them as "analytics exist" and never
-- rebuild the history. One row at most.
create table analytics_state (
  id            boolean primary key default true check (id),
  backfilled_at timestamptz not null
);
grant select, insert, update on analytics_state to app_jobs;
