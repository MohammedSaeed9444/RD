import { Injectable } from '@nestjs/common';
import { AgentContext } from '../auth/agent-token';
import { AuditService } from '../common/audit.service';
import { encryptSecret, randomToken, uuidv7 } from '../common/crypto';
import { fail } from '../common/http';
import { Db, Tx } from '../db/db.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';

const MAX_ACTIVE_KEYS = 2;

export interface CreateAppInput {
  name: string;
  platform: 'web' | 'ios' | 'android';
  allowedDomains: string[];
  requireIdentity: boolean;
}

@Injectable()
export class AppsService {
  constructor(private db: Db, private audit: AuditService, private realtime: RealtimeGateway) {}

  async create(agent: AgentContext, input: CreateAppInput, ip: string | null) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const appId = uuidv7();
      const widgetKey = randomToken('wk_', 16);
      await tx.query(
        `insert into apps (id, workspace_id, name, platform, widget_key, allowed_domains, require_identity)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [appId, agent.workspaceId, input.name, input.platform, widgetKey, input.allowedDomains, input.requireIdentity]);
      await this.audit.log(tx, { workspaceId: agent.workspaceId, actorUserId: agent.userId, action: 'app.created', targetType: 'app', targetId: appId, ip });
      const signingKey = await this.insertKey(tx, agent, appId, ip);
      return { app: await this.getApp(tx, appId), signingKey };
    });
  }

  async list(agent: AgentContext) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const apps = (await tx.query('select * from apps order by created_at')).rows;
      return Promise.all(apps.map((a) => this.withKeys(tx, a)));
    });
  }

  async update(agent: AgentContext, appId: string, patch: Partial<Pick<CreateAppInput, 'name' | 'allowedDomains' | 'requireIdentity'>>, ip: string | null) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const { rowCount } = await tx.query(
        `update apps set name = coalesce($2, name), allowed_domains = coalesce($3, allowed_domains),
           require_identity = coalesce($4, require_identity), updated_at = now() where id = $1`,
        [appId, patch.name ?? null, patch.allowedDomains ?? null, patch.requireIdentity ?? null]);
      if (!rowCount) fail(404, 'not_found');
      await this.audit.log(tx, { workspaceId: agent.workspaceId, actorUserId: agent.userId, action: 'app.updated', targetType: 'app', targetId: appId, ip, data: patch });
      return this.getApp(tx, appId);
    });
  }

  async createKey(agent: AgentContext, appId: string, ip: string | null) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      // Lock the app row so two concurrent rotations cannot exceed the limit.
      const app = await tx.query('select id from apps where id = $1 for update', [appId]);
      if (!app.rowCount) fail(404, 'not_found');
      const active = await tx.query('select count(*)::int as n from app_signing_keys where app_id = $1 and revoked_at is null', [appId]);
      if (active.rows[0].n >= MAX_ACTIVE_KEYS) fail(409, 'too_many_active_keys');
      return this.insertKey(tx, agent, appId, ip);
    });
  }

  /** Revoking a key also ends every widget session it started. */
  async revokeKey(agent: AgentContext, appId: string, kid: string, ip: string | null) {
    const revokedSessions = await this.db.tenant(agent.workspaceId, async (tx, after) => {
      const key = (await tx.query(
        'update app_signing_keys set revoked_at = now() where app_id = $1 and kid = $2 and revoked_at is null returning id',
        [appId, kid])).rows[0];
      if (!key) fail(404, 'not_found');
      const sessions = (await tx.query(
        'update widget_sessions set revoked_at = now() where signing_key_id = $1 and revoked_at is null returning id',
        [key.id])).rows.map((r) => r.id as string);
      await this.audit.log(tx, { workspaceId: agent.workspaceId, actorUserId: agent.userId, action: 'app.key_revoked', targetType: 'app', targetId: appId, ip, data: { kid, sessionsRevoked: sessions.length } });
      after(() => this.realtime.disconnectSessions(sessions));
      return sessions;
    });
    return { revoked: kid, sessionsRevoked: revokedSessions.length };
  }

  private async insertKey(tx: Tx, agent: AgentContext, appId: string, ip: string | null) {
    const kid = randomToken('kid_', 9);
    const secret = randomToken('sk_live_');
    await tx.query(
      'insert into app_signing_keys (id, workspace_id, app_id, kid, secret_enc, created_by) values ($1, $2, $3, $4, $5, $6)',
      [uuidv7(), agent.workspaceId, appId, kid, encryptSecret(secret), agent.userId]);
    await this.audit.log(tx, { workspaceId: agent.workspaceId, actorUserId: agent.userId, action: 'app.key_created', targetType: 'app', targetId: appId, ip, data: { kid } });
    // The secret is shown once and never again.
    return { kid, secret };
  }

  private async getApp(tx: Tx, appId: string) {
    const app = (await tx.query('select * from apps where id = $1', [appId])).rows[0];
    if (!app) fail(404, 'not_found');
    return this.withKeys(tx, app);
  }

  private async withKeys(tx: Tx, app: Record<string, any>) {
    const keys = (await tx.query(
      'select kid, created_at, last_used_at, revoked_at from app_signing_keys where app_id = $1 order by created_at', [app.id])).rows;
    return {
      id: app.id, name: app.name, platform: app.platform, widgetKey: app.widget_key,
      allowedDomains: app.allowed_domains, requireIdentity: app.require_identity, createdAt: app.created_at, keys,
    };
  }
}
