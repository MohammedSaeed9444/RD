-- Someone in more than one workspace (a team leader for two companies, say)
-- switches between them in the inbox. The switcher shows how many open
-- conversations wait for them in each, so a chat in the other workspace is not
-- missed. Workspaces are protected by row-level security, so the counts come
-- from one owner-rights function, only for workspaces the person belongs to.
create function member_open_counts(p_user_id uuid)
  returns table (workspace_id uuid, open_mine int)
  language sql stable security definer set search_path = public
  as $$
    select c.workspace_id, count(*)::int
    from conversations c
    join workspace_members m on m.workspace_id = c.workspace_id and m.user_id = p_user_id and m.deleted_at is null
    where c.status = 'open' and c.assignee_id = p_user_id
    group by c.workspace_id
  $$;

revoke execute on function member_open_counts(uuid) from public;
grant execute on function member_open_counts(uuid) to app_user;
