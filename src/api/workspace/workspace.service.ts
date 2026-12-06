import { Injectable } from '@nestjs/common';
import { AgentContext } from '../auth/agent-token';
import { AuditService } from '../common/audit.service';
import { uuidv7 } from '../common/crypto';
import { fail } from '../common/http';
import { Db, Tx } from '../db/db.service';
import { AssignmentService } from '../conversations/assignment.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { BusinessHours, isWithinHours } from './business-hours';

export interface WorkspaceSettings {
  name?: string;
  businessHours?: BusinessHours | null;
  awayMessage?: string;
  greeting?: string;
  csatEnabled?: boolean;
  autoAssign?: boolean;
  maxOpenPerAgent?: number | null;
  slaFirstResponseMinutes?: number;
  slaResolutionMinutes?: number;
  agentAnalyticsEnabled?: boolean;
}

function toSettings(w: any) {
  return {
    id: w.id, name: w.name, timezone: w.timezone,
    businessHours: w.business_hours, awayMessage: w.away_message, greeting: w.greeting, csatEnabled: w.csat_enabled,
    autoAssign: w.auto_assign, maxOpenPerAgent: w.max_open_per_agent,
    slaFirstResponseMinutes: w.sla_first_response_minutes, slaResolutionMinutes: w.sla_resolution_minutes,
    agentAnalyticsEnabled: w.agent_analytics_enabled,
  };
}

const toReply = (r: any) => ({ id: r.id, title: r.title, shortcut: r.shortcut, body: r.body, createdBy: r.created_by, updatedAt: r.updated_at });
const toLabel = (r: any) => ({ id: r.id, name: r.name, color: r.color });

@Injectable()
export class WorkspaceService {
  constructor(private db: Db, private audit: AuditService, private realtime: RealtimeGateway, private assignment: AssignmentService) {}

  // ------------------------------------------------------------------ settings and availability

  get(agent: AgentContext) {
    return this.db.tenant(agent.workspaceId, async (tx) => toSettings((await tx.query('select * from workspaces')).rows[0]));
  }

  update(agent: AgentContext, patch: WorkspaceSettings, ip: string | null) {
    return this.db.tenant(agent.workspaceId, async (tx, after) => {
      const w = (await tx.query(
        `update workspaces set
           name = coalesce($1, name),
           business_hours = case when $2 then $3::jsonb else business_hours end,
           away_message = coalesce($4, away_message),
           greeting = coalesce($5, greeting),
           csat_enabled = coalesce($6, csat_enabled),
           auto_assign = coalesce($7, auto_assign),
           max_open_per_agent = case when $8 then $9::int else max_open_per_agent end,
           sla_first_response_minutes = coalesce($10, sla_first_response_minutes),
           sla_resolution_minutes = coalesce($11, sla_resolution_minutes),
           agent_analytics_enabled = coalesce($12, agent_analytics_enabled),
           updated_at = now()
         returning *`,
        [patch.name ?? null, patch.businessHours !== undefined, patch.businessHours ? JSON.stringify(patch.businessHours) : null,
          patch.awayMessage ?? null, patch.greeting ?? null, patch.csatEnabled ?? null,
          patch.autoAssign ?? null, patch.maxOpenPerAgent !== undefined, patch.maxOpenPerAgent ?? null,
          patch.slaFirstResponseMinutes ?? null, patch.slaResolutionMinutes ?? null, patch.agentAnalyticsEnabled ?? null])).rows[0];
      // Turning distribution on, or raising the cap, can place waiting conversations now.
      await this.assignment.fillQueue(tx, after, agent.workspaceId);
      await this.audit.log(tx, { workspaceId: agent.workspaceId, actorUserId: agent.userId, action: 'workspace.settings_updated', targetType: 'workspace', targetId: agent.workspaceId, ip, data: { fields: Object.keys(patch) } });
      return toSettings(w);
    });
  }

  /** Online = inside business hours and at least one agent marked available. */
  async availability(tx: Tx) {
    const w = (await tx.query('select business_hours, away_message, greeting, csat_enabled from workspaces')).rows[0];
    const inHours = isWithinHours(w.business_hours);
    const anyone = inHours
      ? !!(await tx.query('select 1 from workspace_members where is_available and deleted_at is null limit 1')).rowCount
      : false;
    return { online: inHours && anyone, inHours, awayMessage: w.away_message as string, greeting: w.greeting as string, csatEnabled: w.csat_enabled as boolean };
  }

  widgetConfig(workspaceId: string) {
    return this.db.tenant(workspaceId, async (tx) => {
      const a = await this.availability(tx);
      return { online: a.online, greeting: a.greeting, awayMessage: a.awayMessage, csatEnabled: a.csatEnabled };
    });
  }

  // ------------------------------------------------------------------ saved replies

  listReplies(agent: AgentContext) {
    return this.db.tenant(agent.workspaceId, async (tx) =>
      (await tx.query('select * from canned_responses order by shortcut')).rows.map(toReply));
  }

  createReply(agent: AgentContext, input: { title: string; shortcut: string; body: string }) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const dup = await tx.query('select 1 from canned_responses where shortcut = $1', [input.shortcut]);
      if (dup.rowCount) fail(409, 'shortcut_taken');
      return toReply((await tx.query(
        `insert into canned_responses (id, workspace_id, title, shortcut, body, created_by) values ($1, $2, $3, $4, $5, $6) returning *`,
        [uuidv7(), agent.workspaceId, input.title, input.shortcut, input.body, agent.userId])).rows[0]);
    });
  }

  /** The author or an admin can change or delete a saved reply. */
  updateReply(agent: AgentContext, id: string, patch: { title?: string; shortcut?: string; body?: string }) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      await this.ownReply(tx, agent, id);
      if (patch.shortcut) {
        const dup = await tx.query('select 1 from canned_responses where shortcut = $1 and id <> $2', [patch.shortcut, id]);
        if (dup.rowCount) fail(409, 'shortcut_taken');
      }
      return toReply((await tx.query(
        `update canned_responses set title = coalesce($2, title), shortcut = coalesce($3, shortcut), body = coalesce($4, body), updated_at = now()
         where id = $1 returning *`, [id, patch.title ?? null, patch.shortcut ?? null, patch.body ?? null])).rows[0]);
    });
  }

  deleteReply(agent: AgentContext, id: string) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      await this.ownReply(tx, agent, id);
      await tx.query('delete from canned_responses where id = $1', [id]);
      return { deleted: id };
    });
  }

  private async ownReply(tx: Tx, agent: AgentContext, id: string) {
    const r = (await tx.query('select created_by from canned_responses where id = $1', [id])).rows[0];
    if (!r) fail(404, 'not_found');
    if (r.created_by !== agent.userId && agent.role === 'agent') fail(403, 'forbidden');
  }

  // ------------------------------------------------------------------ labels

  listLabels(agent: AgentContext) {
    return this.db.tenant(agent.workspaceId, async (tx) => (await tx.query('select * from labels order by name')).rows.map(toLabel));
  }

  createLabel(agent: AgentContext, input: { name: string; color: string }) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const dup = await tx.query('select 1 from labels where lower(name) = lower($1)', [input.name]);
      if (dup.rowCount) fail(409, 'label_exists');
      return toLabel((await tx.query('insert into labels (id, workspace_id, name, color) values ($1, $2, $3, $4) returning *',
        [uuidv7(), agent.workspaceId, input.name, input.color])).rows[0]);
    });
  }

  deleteLabel(agent: AgentContext, id: string) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      await tx.query('delete from conversation_labels where label_id = $1', [id]);
      const { rowCount } = await tx.query('delete from labels where id = $1', [id]);
      if (!rowCount) fail(404, 'not_found');
      return { deleted: id };
    });
  }

  setConversationLabel(agent: AgentContext, conversationId: string, labelId: string, on: boolean) {
    return this.db.tenant(agent.workspaceId, async (tx, after) => {
      const conv = (await tx.query('select id, customer_id from conversations where id = $1', [conversationId])).rows[0];
      if (!conv) fail(404, 'not_found');
      const label = (await tx.query('select name from labels where id = $1', [labelId])).rows[0];
      if (!label) fail(404, 'label_not_found');
      const changed = on
        ? await tx.query(
          `insert into conversation_labels (workspace_id, conversation_id, label_id, added_by) values ($1, $2, $3, $4)
           on conflict do nothing`, [agent.workspaceId, conversationId, labelId, agent.userId])
        : await tx.query('delete from conversation_labels where conversation_id = $1 and label_id = $2', [conversationId, labelId]);
      if (changed.rowCount) {
        await tx.query(
          `insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, kind, data)
           values ($1, $2, $3, 'agent', $4, $5, $6)`,
          [uuidv7(), agent.workspaceId, conversationId, agent.userId, on ? 'label_added' : 'label_removed', JSON.stringify({ labelId, name: label.name })]);
      }
      const labels = (await tx.query(
        'select l.* from conversation_labels cl join labels l on l.id = cl.label_id where cl.conversation_id = $1 order by l.name',
        [conversationId])).rows.map(toLabel);
      after(() => this.realtime.server.to(`ws:${agent.workspaceId}`).emit('conversation.labels', { conversationId, labels }));
      return { conversationId, labels };
    });
  }

  // ------------------------------------------------------------------ contact reasons

  /** Active reasons, with how many conversations were resolved with each in the last 30 days. */
  listReasons(agent: AgentContext) {
    return this.db.tenant(agent.workspaceId, async (tx) => (await tx.query(
      `select r.id, r.name,
              (select count(*)::int from conversations c
                where c.contact_reason_id = r.id and c.resolved_at > now() - interval '30 days') as used_last_30_days
       from contact_reasons r where r.archived_at is null order by lower(r.name)`)).rows
      .map((r) => ({ id: r.id, name: r.name, usedLast30Days: r.used_last_30_days })));
  }

  createReason(agent: AgentContext, name: string) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const dup = await tx.query('select 1 from contact_reasons where archived_at is null and lower(name) = lower($1)', [name]);
      if (dup.rowCount) fail(409, 'reason_exists');
      const r = (await tx.query('insert into contact_reasons (id, workspace_id, name) values ($1, $2, $3) returning id, name',
        [uuidv7(), agent.workspaceId, name])).rows[0];
      return { ...r, usedLast30Days: 0 };
    });
  }

  renameReason(agent: AgentContext, id: string, name: string) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const dup = await tx.query('select 1 from contact_reasons where archived_at is null and lower(name) = lower($1) and id <> $2', [name, id]);
      if (dup.rowCount) fail(409, 'reason_exists');
      const r = (await tx.query('update contact_reasons set name = $2 where id = $1 and archived_at is null returning id, name', [id, name])).rows[0];
      if (!r) fail(404, 'not_found');
      return r;
    });
  }

  /** Archived, not deleted: conversations resolved with it keep their reason. */
  archiveReason(agent: AgentContext, id: string) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const { rowCount } = await tx.query('update contact_reasons set archived_at = now() where id = $1 and archived_at is null', [id]);
      if (!rowCount) fail(404, 'not_found');
      return { removed: id };
    });
  }

  // ------------------------------------------------------------------ satisfaction report

  csatSummary(agent: AgentContext, days: number) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const r = (await tx.query(
        `select count(*)::int as responses,
                round(avg(rating)::numeric, 2)::float as average,
                count(*) filter (where rating >= 4)::int as satisfied
         from csat_responses where created_at > now() - make_interval(days => $1)`, [days])).rows[0];
      const recent = (await tx.query(
        `select s.rating, s.comment, s.created_at, s.conversation_id, s.assignee_id, c.name as customer_name
         from csat_responses s join customers c on c.id = s.customer_id
         where s.created_at > now() - make_interval(days => $1) order by s.created_at desc limit 20`, [days])).rows;
      return {
        days,
        responses: r.responses,
        average: r.average,
        satisfiedPercent: r.responses ? Math.round((100 * r.satisfied) / r.responses) : null,
        recent: recent.map((x) => ({ rating: x.rating, comment: x.comment, createdAt: x.created_at, conversationId: x.conversation_id, assigneeId: x.assignee_id, customerName: x.customer_name })),
      };
    });
  }
}
