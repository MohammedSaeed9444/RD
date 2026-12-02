import { Injectable } from '@nestjs/common';
import { AuditService } from '../common/audit.service';
import { hashPassword, randomToken, sha256, uuidv7, verifyPassword } from '../common/crypto';
import { fail } from '../common/http';
import { AuthService, slugify } from '../auth/auth.service';
import { config } from '../config';
import { Db } from '../db/db.service';
import { EphemeralStore } from '../common/stores';
import { PlatformAdmin, signPlatformToken } from './platform-token';

type TeamRole = 'admin' | 'agent';

// Spends the same time on unknown emails as on wrong passwords.
let dummyHash: Promise<string> | null = null;

/**
 * What the people who run RD can do across client workspaces: see each one at a
 * glance, create a workspace for a new client, and manage its team (invite,
 * remove, change between admin and agent). They never read conversation content
 * from here. Every change is written to that workspace's activity log, where its
 * own admins can see it.
 */
@Injectable()
export class PlatformService {
  constructor(private db: Db, private audit: AuditService, private auth: AuthService, private store: EphemeralStore) {}

  async login(input: { email: string; password: string }, ip: string | null) {
    // Slows down password guessing: 10 tries per address and per IP every 15 minutes.
    const tries = Math.max(
      await this.store.incr(`platform-login:email:${input.email.toLowerCase()}`, 900),
      ip ? await this.store.incr(`platform-login:ip:${ip}`, 900) : 0);
    if (tries > 10) fail(429, 'too_many_attempts');
    const user = await this.db.global(async (tx) => (await tx.query(
      'select id, email, name, password_hash, is_super_admin from users where lower(email) = lower($1)', [input.email])).rows[0]);
    dummyHash ??= hashPassword(randomToken('', 16));
    const ok = await verifyPassword(input.password, user?.password_hash ?? await dummyHash);
    if (!user || !ok || !user.is_super_admin) fail(401, 'invalid_credentials');
    return { token: signPlatformToken(user.id), user: { id: user.id, email: user.email, name: user.name } };
  }

  async workspaces() {
    return this.db.global(async (tx) => (await tx.query('select * from platform_workspaces()')).rows.map((r) => ({
      id: r.id, name: r.name, createdAt: r.created_at,
      members: r.members, admins: r.admins, agents: r.agents, available: r.available,
      pendingInvites: r.pending_invites, apps: r.apps,
      openConversations: r.open_conversations, unassigned: r.unassigned, lastMessageAt: r.last_message_at,
    })));
  }

  /** A workspace for a new client, with no members yet: invite its team leader next. */
  async createWorkspace(op: PlatformAdmin, name: string, ip: string | null) {
    const id = uuidv7();
    await this.db.tenant(id, async (tx) => {
      await tx.query('insert into workspaces (id, name, slug) values ($1, $2, $3)', [id, name, slugify(name)]);
      await tx.query('insert into workspace_counters (workspace_id) values ($1)', [id]);
      await this.audit.log(tx, { workspaceId: id, actorUserId: op.userId, action: 'workspace.created', targetType: 'workspace', targetId: id, ip, data: { by: 'platform' } });
    });
    return { id, name };
  }

  async team(workspaceId: string) {
    return this.db.tenant(workspaceId, async (tx) => {
      const ws = (await tx.query('select id, name, created_at from workspaces')).rows[0];
      if (!ws) fail(404, 'not_found');
      const members = (await tx.query(
        `select u.id, u.name, u.email, m.role, m.is_available, m.created_at,
           (select count(*)::int from conversations c where c.assignee_id = u.id and c.status = 'open') as open_conversations
         from workspace_members m join users u on u.id = m.user_id
         where m.deleted_at is null
         order by case m.role when 'owner' then 0 when 'admin' then 1 else 2 end, u.name`)).rows;
      const invitations = (await tx.query(
        `select id, email, role, created_at, expires_at from invitations
         where accepted_at is null and expires_at > now() order by created_at desc`)).rows;
      return {
        workspace: { id: ws.id, name: ws.name, createdAt: ws.created_at },
        members: members.map((m) => ({ id: m.id, name: m.name, email: m.email, role: m.role, available: m.is_available, openConversations: m.open_conversations, joinedAt: m.created_at })),
        invitations: invitations.map((i) => ({ id: i.id, email: i.email, role: i.role, createdAt: i.created_at, expiresAt: i.expires_at })),
      };
    });
  }

  /** Team and settings changes only (who invited, removed, changed roles); never message content. */
  async activity(workspaceId: string) {
    return this.db.tenant(workspaceId, async (tx) => (await tx.query(
      `select a.id, a.action, a.data, a.created_at, a.target_type,
         actor.name as actor_name, actor.is_super_admin as actor_is_platform, target.name as target_name, target.email as target_email
       from audit_logs a
       left join users actor on actor.id = a.actor_user_id
       left join users target on a.target_type = 'user' and target.id = a.target_id
       order by a.created_at desc limit 100`)).rows.map((r) => ({
      id: r.id, action: r.action, at: r.created_at,
      actor: r.actor_name ? { name: r.actor_name, platform: !!r.actor_is_platform || r.data?.by === 'platform' } : null,
      target: r.target_name ? { name: r.target_name, email: r.target_email } : null,
      data: { email: r.data?.email, role: r.data?.role, from: r.data?.from, to: r.data?.to, fields: r.data?.fields, conversationsUnassigned: r.data?.conversationsUnassigned },
    })));
  }

  async invite(op: PlatformAdmin, workspaceId: string, input: { email: string; role: TeamRole }, ip: string | null) {
    const token = randomToken('inv_');
    const id = uuidv7();
    await this.db.tenant(workspaceId, async (tx) => {
      if (!(await tx.query('select 1 from workspaces')).rowCount) fail(404, 'not_found');
      const member = await tx.query(
        `select 1 from workspace_members m join users u on u.id = m.user_id
         where lower(u.email) = lower($1) and m.deleted_at is null`, [input.email]);
      if (member.rowCount) fail(409, 'already_a_member');
      // A new invitation replaces any earlier unused one for the same address.
      await tx.query('delete from invitations where lower(email) = lower($1) and accepted_at is null', [input.email]);
      await tx.query(
        `insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at)
         values ($1, $2, $3, $4, $5, $6, now() + interval '7 days')`,
        [id, workspaceId, input.email, input.role, sha256(token), op.userId]);
      await this.audit.log(tx, { workspaceId, actorUserId: op.userId, action: 'member.invited', targetType: 'invitation', targetId: id, ip, data: { email: input.email, role: input.role, by: 'platform' } });
    });
    return { invitationId: id, inviteUrl: `${config.publicUrl}/inbox#invite=${token}`, expiresInDays: 7 };
  }

  async revokeInvitation(op: PlatformAdmin, workspaceId: string, invitationId: string, ip: string | null) {
    return this.db.tenant(workspaceId, async (tx) => {
      const gone = (await tx.query('delete from invitations where id = $1 and accepted_at is null returning email', [invitationId])).rows[0];
      if (!gone) fail(404, 'not_found');
      await this.audit.log(tx, { workspaceId, actorUserId: op.userId, action: 'invitation.revoked', targetType: 'invitation', targetId: invitationId, ip, data: { email: gone.email, by: 'platform' } });
      return { revoked: invitationId };
    });
  }

  /** Between admin and agent. The owner, if a workspace has one, is left alone. */
  async changeRole(op: PlatformAdmin, workspaceId: string, userId: string, role: TeamRole, ip: string | null) {
    return this.db.tenant(workspaceId, async (tx) => {
      const target = (await tx.query('select role from workspace_members where user_id = $1 and deleted_at is null for update', [userId])).rows[0];
      if (!target) fail(404, 'not_found');
      if (target.role === 'owner') fail(403, 'cannot_change_owner');
      await tx.query('update workspace_members set role = $2 where user_id = $1', [userId, role]);
      await this.audit.log(tx, { workspaceId, actorUserId: op.userId, action: 'member.role_changed', targetType: 'user', targetId: userId, ip, data: { from: target.role, to: role, by: 'platform' } });
      return { userId, role };
    });
  }

  async removeMember(op: PlatformAdmin, workspaceId: string, userId: string, ip: string | null) {
    return this.db.tenant(workspaceId, async (tx, after) => {
      const target = (await tx.query('select role from workspace_members where user_id = $1 and deleted_at is null for update', [userId])).rows[0];
      if (!target) fail(404, 'not_found');
      if (target.role === 'owner') fail(403, 'cannot_remove_owner');
      return this.auth.releaseMember(tx, after, workspaceId, op.userId, userId, target.role, ip, 'system');
    });
  }
}
