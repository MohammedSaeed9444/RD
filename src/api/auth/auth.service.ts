import { Injectable } from '@nestjs/common';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { AuditService } from '../common/audit.service';
import { hashPassword, randomToken, sha256, uuidv7, verifyPassword } from '../common/crypto';
import { fail } from '../common/http';
import { MailerService } from '../common/mailer.service';
import { AssignmentService } from '../conversations/assignment.service';
import { AfterCommit, Db, Tx } from '../db/db.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { AgentContext, Role, signAgentToken } from './agent-token';
import { addDefaultContactReasons } from '../workspace/default-reasons';

const rank: Record<Role, number> = { agent: 1, admin: 2, owner: 3 };

const VERIFY_ISSUER = 'support-platform/verify-email';

export function slugify(name: string) {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'workspace';
  return `${base}-${randomToken('', 4).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5)}`;
}

@Injectable()
export class AuthService {
  constructor(private db: Db, private audit: AuditService, private mailer: MailerService, private realtime: RealtimeGateway, private assignment: AssignmentService) {}

  async signup(input: { email: string; name: string; password: string; workspaceName: string }, ip: string | null) {
    const userId = uuidv7();
    const workspaceId = uuidv7();
    const passwordHash = await hashPassword(input.password);

    await this.db.tenant(workspaceId, async (tx, after) => {
      const taken = await tx.query('select 1 from users where lower(email) = lower($1)', [input.email]);
      if (taken.rowCount) fail(409, 'email_taken');
      await tx.query('insert into users (id, email, name, password_hash) values ($1, $2, $3, $4)',
        [userId, input.email, input.name, passwordHash]);
      await tx.query('insert into workspaces (id, name, slug) values ($1, $2, $3)',
        [workspaceId, input.workspaceName, slugify(input.workspaceName)]);
      await tx.query(`insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'owner')`,
        [workspaceId, userId]);
      await tx.query('insert into workspace_counters (workspace_id) values ($1)', [workspaceId]);
      await addDefaultContactReasons(tx, workspaceId);
      await this.audit.log(tx, { workspaceId, actorUserId: userId, action: 'workspace.created', targetType: 'workspace', targetId: workspaceId, ip });
      after(() => this.sendVerification(userId, input.email));
    });

    const ctx: AgentContext = { userId, workspaceId, role: 'owner' };
    return { token: signAgentToken(ctx), user: { id: userId, email: input.email, name: input.name }, workspaceId, role: ctx.role };
  }

  async login(input: { email: string; password: string; workspaceId?: string }) {
    return this.db.global(async (tx) => {
      const { rows } = await tx.query('select id, email, name, password_hash from users where lower(email) = lower($1)', [input.email]);
      const user = rows[0];
      if (!user || !(await verifyPassword(input.password, user.password_hash))) fail(401, 'invalid_credentials');
      const memberships = (await tx.query('select * from lookup_user_workspaces($1)', [user.id])).rows;
      const chosen = input.workspaceId ? memberships.find((m) => m.workspace_id === input.workspaceId) : memberships[0];
      if (!chosen) fail(403, 'no_workspace');
      const ctx: AgentContext = { userId: user.id, workspaceId: chosen.workspace_id, role: chosen.role as Role };
      return {
        token: signAgentToken(ctx),
        user: { id: user.id, email: user.email, name: user.name },
        workspaceId: ctx.workspaceId,
        role: ctx.role,
        workspaces: memberships.map((m) => ({ id: m.workspace_id, name: m.workspace_name, role: m.role })),
      };
    });
  }

  /** Move a signed-in person to another of their workspaces: a new token, no password. */
  async switchWorkspace(agent: AgentContext, workspaceId: string) {
    return this.db.global(async (tx) => {
      const memberships = (await tx.query('select * from lookup_user_workspaces($1)', [agent.userId])).rows;
      const chosen = memberships.find((m) => m.workspace_id === workspaceId);
      if (!chosen) fail(403, 'no_workspace');
      const user = (await tx.query('select id, email, name from users where id = $1 and deleted_at is null', [agent.userId])).rows[0];
      if (!user) fail(401, 'unauthorized');
      const ctx: AgentContext = { userId: user.id, workspaceId: chosen.workspace_id, role: chosen.role as Role };
      return {
        token: signAgentToken(ctx),
        user: { id: user.id, email: user.email, name: user.name },
        workspaceId: ctx.workspaceId,
        role: ctx.role,
        workspaces: memberships.map((m) => ({ id: m.workspace_id, name: m.workspace_name, role: m.role })),
      };
    });
  }

  /** Every workspace the person belongs to, with the open conversations assigned to them in each. */
  async myWorkspaces(agent: AgentContext) {
    return this.db.global(async (tx) => {
      const memberships = (await tx.query('select * from lookup_user_workspaces($1)', [agent.userId])).rows;
      const counts = new Map<string, number>((await tx.query('select * from member_open_counts($1)', [agent.userId])).rows
        .map((r) => [r.workspace_id, r.open_mine]));
      return memberships.map((m) => ({
        id: m.workspace_id, name: m.workspace_name, role: m.role,
        current: m.workspace_id === agent.workspaceId, openMine: counts.get(m.workspace_id) ?? 0,
      }));
    });
  }

  private async sendVerification(userId: string, email: string) {
    const token = jwt.sign({}, config.agentJwtSecret, { algorithm: 'HS256', subject: userId, issuer: VERIFY_ISSUER, expiresIn: '2d' });
    await this.mailer.send({
      to: email,
      subject: 'Verify your email',
      text: `Confirm your email address: ${config.publicUrl}/inbox#verify=${token}`,
    });
  }

  async verifyEmail(token: string) {
    let userId: string;
    try {
      userId = (jwt.verify(token, config.agentJwtSecret, { algorithms: ['HS256'], issuer: VERIFY_ISSUER }) as jwt.JwtPayload).sub!;
    } catch {
      fail(400, 'invalid_token');
    }
    await this.db.global((tx) => tx.query('update users set email_verified_at = coalesce(email_verified_at, now()) where id = $1', [userId]));
    return { verified: true };
  }

  async invite(agent: AgentContext, input: { email: string; role: Role }, ip: string | null) {
    if (input.role === 'owner') fail(400, 'cannot_invite_owner');
    const token = randomToken('inv_');
    const id = uuidv7();
    const inviteUrl = `${config.publicUrl}/inbox#invite=${token}`;
    await this.db.tenant(agent.workspaceId, async (tx, after) => {
      await tx.query(
        `insert into invitations (id, workspace_id, email, role, token_hash, invited_by, expires_at)
         values ($1, $2, $3, $4, $5, $6, now() + interval '7 days')`,
        [id, agent.workspaceId, input.email, input.role, sha256(token), agent.userId]);
      await this.audit.log(tx, { workspaceId: agent.workspaceId, actorUserId: agent.userId, action: 'member.invited', targetType: 'invitation', targetId: id, ip, data: { email: input.email, role: input.role } });
      after(() => this.mailer.send({ to: input.email, subject: 'You are invited to a support workspace', text: `Join here: ${inviteUrl}` }));
    });
    // The admin who invited gets the link once, to send it themselves (email is
    // not always set up). Only its hash is stored, so it cannot be shown again;
    // a lost link is replaced by inviting the same email again.
    return { invitationId: id, inviteUrl, expiresInDays: 7, ...(config.isProd ? {} : { devToken: token }) };
  }

  async acceptInvite(input: { token: string; name: string; password: string }, ip: string | null) {
    const inv = await this.db.global(async (tx) => (await tx.query('select * from lookup_invitation($1)', [sha256(input.token)])).rows[0]);
    if (!inv) fail(400, 'invalid_invitation');

    return this.db.tenant(inv.workspace_id, async (tx) => {
      const marked = await tx.query('update invitations set accepted_at = now() where id = $1 and accepted_at is null', [inv.invitation_id]);
      if (!marked.rowCount) fail(400, 'invalid_invitation');
      const existing = (await tx.query('select id, password_hash from users where lower(email) = lower($1)', [inv.email])).rows[0];
      let userId: string;
      if (existing) {
        if (!(await verifyPassword(input.password, existing.password_hash))) fail(401, 'invalid_credentials');
        userId = existing.id;
      } else {
        userId = uuidv7();
        // The invite link reached this inbox, so the address is verified.
        await tx.query('insert into users (id, email, name, password_hash, email_verified_at) values ($1, $2, $3, $4, now())',
          [userId, inv.email, input.name, await hashPassword(input.password)]);
      }
      await tx.query(
        `insert into workspace_members (workspace_id, user_id, role) values ($1, $2, $3)
         on conflict (workspace_id, user_id) do update set deleted_at = null, role = excluded.role`,
        [inv.workspace_id, userId, inv.role]);
      await this.audit.log(tx, { workspaceId: inv.workspace_id, actorUserId: userId, action: 'member.joined', targetType: 'user', targetId: userId, ip });
      const ctx: AgentContext = { userId, workspaceId: inv.workspace_id, role: inv.role };
      return { token: signAgentToken(ctx), workspaceId: ctx.workspaceId, role: ctx.role, user: { id: userId, email: inv.email } };
    });
  }

  async members(agent: AgentContext) {
    return this.db.tenant(agent.workspaceId, async (tx) => (await tx.query(
      `select u.id, u.name, u.email, m.role, m.is_available
       from workspace_members m join users u on u.id = m.user_id
       where m.deleted_at is null order by m.created_at`)).rows);
  }

  /**
   * Removes a member. You can only remove someone below your own role (an
   * owner removes admins and agents; an admin removes agents), never the
   * owner. Their open conversations become unassigned, and their open inbox
   * connections are cut at once.
   */
  async removeMember(agent: AgentContext, userId: string, ip: string | null) {
    return this.db.tenant(agent.workspaceId, async (tx, after) => {
      const target = (await tx.query(
        'select role from workspace_members where user_id = $1 and deleted_at is null for update', [userId])).rows[0];
      if (!target) fail(404, 'not_found');
      if (userId === agent.userId) fail(400, 'cannot_remove_self');
      if (target.role === 'owner' || rank[target.role as Role] >= rank[agent.role]) fail(403, 'forbidden');

      return this.releaseMember(tx, after, agent.workspaceId, agent.userId, userId, target.role, ip);
    });
  }

  /**
   * Takes someone out of a workspace: their open conversations go back to the
   * queue (and are redistributed), and their open inbox connections are cut.
   * Callers check who may do this; also used by the platform dashboard.
   */
  async releaseMember(tx: Tx, after: AfterCommit, workspaceId: string, actorUserId: string, userId: string, role: string, ip: string | null, actorType: 'agent' | 'system' = 'agent') {
    await tx.query('update workspace_members set deleted_at = now(), is_available = false where user_id = $1', [userId]);
    const released = (await tx.query(
      `update conversations set assignee_id = null, updated_at = now()
       where assignee_id = $1 and status in ('open', 'pending') returning id`, [userId])).rows.map((r) => r.id as string);
    for (const id of released) {
      await tx.query(
        `insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, kind, data)
         values ($1, $2, $3, $4, $5, 'assigned', $6)`,
        [uuidv7(), workspaceId, id, actorType, actorType === 'agent' ? actorUserId : null, JSON.stringify({ assigneeId: null, previousAssigneeId: userId, reason: 'member_removed' })]);
    }
    await this.audit.log(tx, { workspaceId, actorUserId, action: 'member.removed', targetType: 'user', targetId: userId, ip, data: { role, conversationsUnassigned: released.length } });
    after(() => this.realtime.disconnectAgent(workspaceId, userId));
    await this.assignment.fillQueue(tx, after, workspaceId);
    return { removed: userId, conversationsUnassigned: released.length };
  }

  /** Only the owner changes roles, and only between admin and agent. */
  async changeRole(agent: AgentContext, userId: string, role: 'admin' | 'agent', ip: string | null) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const target = (await tx.query(
        'select role from workspace_members where user_id = $1 and deleted_at is null for update', [userId])).rows[0];
      if (!target) fail(404, 'not_found');
      if (target.role === 'owner') fail(403, 'forbidden');
      await tx.query('update workspace_members set role = $2 where user_id = $1', [userId, role]);
      await this.audit.log(tx, { workspaceId: agent.workspaceId, actorUserId: agent.userId, action: 'member.role_changed', targetType: 'user', targetId: userId, ip, data: { from: target.role, to: role } });
      return { userId, role };
    });
  }

  async setAvailability(agent: AgentContext, available: boolean) {
    await this.db.tenant(agent.workspaceId, async (tx, after) => {
      await tx.query('update workspace_members set is_available = $1 where user_id = $2', [available, agent.userId]);
      // Coming back picks up conversations that waited while everyone was away or full.
      if (available) await this.assignment.fillQueue(tx, after, agent.workspaceId);
    });
    return { available };
  }

  async anyAgentAvailable(tx: Tx): Promise<boolean> {
    const { rowCount } = await tx.query('select 1 from workspace_members where is_available and deleted_at is null limit 1');
    return !!rowCount;
  }
}
