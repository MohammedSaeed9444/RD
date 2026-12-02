-- Platform dashboard: every account with the companies (workspaces) it belongs
-- to, and deleting an account.
--
-- A deleted account keeps its row, because messages, tickets and the activity
-- log point at it; its sign-in, name and email are erased (the email is freed
-- for a new sign-up) and it is taken out of every workspace.
alter table users add column deleted_at timestamptz;

create function platform_accounts()
  returns table (id uuid, name text, email text, created_at timestamptz, is_platform_admin boolean,
                 memberships jsonb)
  language sql stable security definer set search_path = public
  as $$
    select u.id, u.name, u.email, u.created_at, u.is_super_admin,
      coalesce((
        select jsonb_agg(jsonb_build_object(
                 'workspaceId', w.id, 'workspaceName', w.name, 'role', m.role,
                 'available', m.is_available, 'joinedAt', m.created_at) order by m.created_at)
        from workspace_members m join workspaces w on w.id = m.workspace_id
        where m.user_id = u.id and m.deleted_at is null), '[]'::jsonb)
    from users u
    where u.deleted_at is null
    order by u.created_at desc
  $$;

revoke execute on function platform_accounts() from public;
grant execute on function platform_accounts() to app_user;
