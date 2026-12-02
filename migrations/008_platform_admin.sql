-- Platform dashboard: the people who run RD itself (users.is_super_admin) see
-- every client workspace and manage its team. Workspaces are protected by
-- row-level security, so the overview comes from one owner-rights function
-- that returns only counts and names, never conversation content.
create function platform_workspaces()
  returns table (id uuid, name text, created_at timestamptz,
                 members int, admins int, agents int, available int,
                 pending_invites int, apps int, open_conversations int, unassigned int,
                 last_message_at timestamptz)
  language sql stable security definer set search_path = public
  as $$
    select w.id, w.name, w.created_at,
      (select count(*)::int from workspace_members m where m.workspace_id = w.id and m.deleted_at is null),
      (select count(*)::int from workspace_members m where m.workspace_id = w.id and m.deleted_at is null and m.role in ('owner', 'admin')),
      (select count(*)::int from workspace_members m where m.workspace_id = w.id and m.deleted_at is null and m.role = 'agent'),
      (select count(*)::int from workspace_members m where m.workspace_id = w.id and m.deleted_at is null and m.is_available),
      (select count(*)::int from invitations i where i.workspace_id = w.id and i.accepted_at is null and i.expires_at > now()),
      (select count(*)::int from apps a where a.workspace_id = w.id),
      (select count(*)::int from conversations c where c.workspace_id = w.id and c.status = 'open'),
      (select count(*)::int from conversations c where c.workspace_id = w.id and c.status = 'open' and c.assignee_id is null),
      (select max(c.last_message_at) from conversations c where c.workspace_id = w.id)
    from workspaces w
    order by w.created_at desc
  $$;

revoke execute on function platform_workspaces() from public;
grant execute on function platform_workspaces() to app_user;
