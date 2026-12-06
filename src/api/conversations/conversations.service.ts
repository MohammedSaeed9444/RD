import { Injectable } from '@nestjs/common';
import { AgentContext } from '../auth/agent-token';
import { uuidv7 } from '../common/crypto';
import { fail } from '../common/http';
import { MailerService } from '../common/mailer.service';
import { AfterCommit, Db, Tx } from '../db/db.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { WorkspaceService } from '../workspace/workspace.service';
import { AssignmentService } from './assignment.service';
import { Actor, ConversationStatus, canMove, conversationMoves } from './state-machine';

import { toConversation, toMessage } from './mappers';
export { toConversation, toMessage };

const AWAY_REPLY_EVERY_HOURS = 12;

interface NewMessage {
  senderType: 'customer' | 'agent' | 'system';
  senderUserId?: string;
  senderCustomerId?: string;
  body: string;
  isInternal?: boolean;
  clientMessageId?: string;
}


/**
 * Timestamps inside JSON built by the database arrive as text in Postgres format
 * ("2026-12-06T04:21:17.123456+00:00"); turn them into Dates like ordinary columns,
 * so every API response formats them the same way.
 */
function jsonDates<T extends Record<string, any>>(row: T): T {
  const out: Record<string, any> = { ...row };
  for (const k of Object.keys(out)) {
    if (/(_at|_read|_since)$/.test(k) && typeof out[k] === 'string') out[k] = new Date(out[k]);
  }
  return out as T;
}

@Injectable()
export class ConversationsService {
  constructor(
    private db: Db,
    private realtime: RealtimeGateway,
    private mailer: MailerService,
    private workspace: WorkspaceService,
    private assignment: AssignmentService,
  ) {}

  /**
   * Outside business hours, or with nobody available, the customer gets the
   * workspace's away message, at most once every 12 hours per conversation.
   */
  private async maybeAwayReply(tx: Tx, after: AfterCommit, workspaceId: string, conv: any) {
    const a = await this.workspace.availability(tx);
    if (a.online) return;
    const recent = await tx.query(
      `select 1 from messages where conversation_id = $1 and sender_type = 'system' and not is_internal
         and created_at > now() - make_interval(hours => $2) limit 1`, [conv.id, AWAY_REPLY_EVERY_HOURS]);
    if (recent.rowCount) return;
    await this.insertMessage(tx, after, workspaceId, conv, { senderType: 'system', body: a.awayMessage });
  }

  // ------------------------------------------------------------------ shared

  /** Inserts a message once per clientMessageId; a retry returns the original. */
  async insertMessage(tx: Tx, after: AfterCommit, workspaceId: string, conv: any, m: NewMessage) {
    const inserted = (await tx.query(
      `insert into messages (id, workspace_id, conversation_id, sender_type, sender_user_id, sender_customer_id, body, is_internal, client_message_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       on conflict (conversation_id, client_message_id) where client_message_id is not null do nothing
       returning *`,
      [uuidv7(), workspaceId, conv.id, m.senderType, m.senderUserId ?? null, m.senderCustomerId ?? null,
        m.body, m.isInternal ?? false, m.clientMessageId ?? null])).rows[0];
    if (!inserted) {
      const existing = (await tx.query('select * from messages where conversation_id = $1 and client_message_id = $2',
        [conv.id, m.clientMessageId])).rows[0];
      return { message: toMessage(existing), duplicate: true };
    }
    if (!m.isInternal) {
      await tx.query('update conversations set last_message_at = $2, updated_at = now() where id = $1', [conv.id, inserted.created_at]);
    }
    const message = toMessage(inserted);
    after(() => this.realtime.messageCreated(workspaceId, conv.customer_id, message));
    return { message, duplicate: false };
  }

  /** Race-safe status change: only applies if the status is still `from`. */
  async transition(tx: Tx, after: AfterCommit, workspaceId: string, conv: any, to: ConversationStatus, actor: Actor, actorUserId?: string,
    data?: Record<string, unknown>) {
    const from = conv.status as ConversationStatus;
    if (!canMove(conversationMoves, from, to, actor)) fail(409, 'transition_not_allowed');
    const updated = (await tx.query(
      `update conversations set status = $3::conversation_status, updated_at = now(),
         pending_since = case when $3::conversation_status = 'pending' then now() else null end,
         resolved_at   = case when $3::conversation_status = 'resolved' then now()
                              when $3::conversation_status = 'closed' then resolved_at else null end,
         closed_at     = case when $3::conversation_status = 'closed' then now() else null end
       where id = $1 and status = $2::conversation_status returning *`,
      [conv.id, from, to])).rows[0];
    if (!updated) fail(409, 'status_changed');
    await tx.query(
      `insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, from_status, to_status, data)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [uuidv7(), workspaceId, conv.id, actor, actorUserId ?? null, from, to, JSON.stringify(data ?? {})]);
    const out = toConversation(updated);
    after(() => this.realtime.conversationUpdated(workspaceId, updated.customer_id, out));
    return updated;
  }

  private async lockConversation(tx: Tx, id: string) {
    const conv = (await tx.query('select * from conversations where id = $1 for update', [id])).rows[0];
    if (!conv) fail(404, 'not_found');
    return conv;
  }

  // ------------------------------------------------------------------ customer side

  async listForCustomer(workspaceId: string, customerId: string) {
    return this.db.tenant(workspaceId, async (tx) => (await tx.query(
      `select c.*, (select body from messages m where m.conversation_id = c.id and not m.is_internal
                    order by m.created_at desc limit 1) as last_body,
              exists (select 1 from csat_responses s where s.conversation_id = c.id) as rated
       from conversations c where c.customer_id = $1 order by c.created_at desc limit 50`,
      [customerId])).rows.map((r) => ({ ...toConversation(r), lastMessage: r.last_body, rated: r.rated })));
  }

  /** Marks the conversation read by the customer and tells the agents (read receipts). */
  async markReadByCustomer(workspaceId: string, customerId: string, conversationId: string) {
    return this.db.tenant(workspaceId, async (tx, after) => {
      const row = (await tx.query(
        'update conversations set customer_last_read = now() where id = $1 and customer_id = $2 returning customer_last_read',
        [conversationId, customerId])).rows[0];
      if (!row) fail(404, 'not_found');
      after(() => this.realtime.server.to(`ws:${workspaceId}`).emit('conversation.read', { conversationId, by: 'customer', at: row.customer_last_read }));
      return { conversationId, readAt: row.customer_last_read };
    });
  }

  /** One rating per conversation, only once it is resolved or closed. */
  async rateByCustomer(workspaceId: string, customerId: string, conversationId: string, rating: number, comment?: string) {
    return this.db.tenant(workspaceId, async (tx, after) => {
      const conv = (await tx.query('select * from conversations where id = $1 and customer_id = $2', [conversationId, customerId])).rows[0];
      if (!conv) fail(404, 'not_found');
      const enabled = (await tx.query('select csat_enabled from workspaces')).rows[0].csat_enabled;
      if (!enabled) fail(409, 'ratings_disabled');
      if (conv.status !== 'resolved' && conv.status !== 'closed') fail(409, 'not_resolved');
      const row = (await tx.query(
        `insert into csat_responses (id, workspace_id, conversation_id, customer_id, assignee_id, rating, comment)
         values ($1, $2, $3, $4, $5, $6, $7) on conflict (conversation_id) do nothing returning *`,
        [uuidv7(), workspaceId, conversationId, customerId, conv.assignee_id, rating, comment ?? null])).rows[0];
      if (!row) fail(409, 'already_rated');
      const out = { conversationId, rating: row.rating, comment: row.comment, createdAt: row.created_at };
      after(() => this.realtime.server.to(`ws:${workspaceId}`).emit('csat.created', out));
      return out;
    });
  }

  async messagesForCustomer(workspaceId: string, customerId: string, conversationId: string, after?: string) {
    return this.db.tenant(workspaceId, async (tx, afterCommit) => {
      const own = (await tx.query(
        'update conversations set customer_last_read = now() where id = $1 and customer_id = $2 returning customer_last_read',
        [conversationId, customerId])).rows[0];
      if (!own) fail(404, 'not_found');
      afterCommit(() => this.realtime.server.to(`ws:${workspaceId}`).emit('conversation.read', { conversationId, by: 'customer', at: own.customer_last_read }));
      return (await tx.query(
        `select * from messages where conversation_id = $1 and not is_internal and deleted_at is null
           and ($2::timestamptz is null or created_at > $2) order by created_at limit 500`,
        [conversationId, after ?? null])).rows.map(toMessage);
    });
  }

  /** Starts a conversation. A retry with the same clientMessageId returns the first one. */
  async startByCustomer(workspaceId: string, appId: string, customerId: string, body: string, clientMessageId: string, previousId?: string) {
    return this.db.tenant(workspaceId, async (tx, after) => {
      const retry = (await tx.query(
        `select m.* from messages m join conversations c on c.id = m.conversation_id
         where c.customer_id = $1 and m.client_message_id = $2 limit 1`, [customerId, clientMessageId])).rows[0];
      if (retry) {
        const conv = (await tx.query('select * from conversations where id = $1', [retry.conversation_id])).rows[0];
        return { conversation: toConversation(conv), message: toMessage(retry) };
      }
      const conv = (await tx.query(
        `insert into conversations (id, workspace_id, app_id, customer_id, previous_conversation_id)
         values ($1, $2, $3, $4, $5) returning *`,
        [uuidv7(), workspaceId, appId, customerId, previousId ?? null])).rows[0];
      await tx.query(
        `insert into conversation_events (id, workspace_id, conversation_id, actor_type, to_status) values ($1, $2, $3, 'customer', 'open')`,
        [uuidv7(), workspaceId, conv.id]);
      const { message } = await this.insertMessage(tx, after, workspaceId, conv, {
        senderType: 'customer', senderCustomerId: customerId, body, clientMessageId,
      });
      await this.maybeAwayReply(tx, after, workspaceId, conv);
      const out = toConversation({ ...conv, last_message_at: message.createdAt });
      after(() => this.realtime.conversationUpdated(workspaceId, customerId, out));
      await this.assignment.fillQueue(tx, after, workspaceId);
      return { conversation: out, message };
    });
  }

  /**
   * A customer message reopens a pending or resolved conversation. On a
   * closed one it starts a new conversation linked to the old.
   */
  async replyByCustomer(workspaceId: string, appId: string, customerId: string, conversationId: string, body: string, clientMessageId: string) {
    const closed = await this.db.tenant(workspaceId, async (tx, after) => {
      const conv = await this.lockConversation(tx, conversationId);
      if (conv.customer_id !== customerId) fail(404, 'not_found');
      if (conv.status === 'closed') return conv;

      const { message, duplicate } = await this.insertMessage(tx, after, workspaceId, conv, {
        senderType: 'customer', senderCustomerId: customerId, body, clientMessageId,
      });
      let current = conv;
      if (!duplicate && (conv.status === 'pending' || conv.status === 'resolved')) {
        current = await this.transition(tx, after, workspaceId, conv, 'open', 'customer');
        // A reopened conversation keeps its assignee; one with none joins the queue.
        if (!current.assignee_id) await this.assignment.fillQueue(tx, after, workspaceId);
      }
      if (!duplicate) {
        await this.maybeAwayReply(tx, after, workspaceId, conv);
        // Tickets are not reopened: their assignees are told and decide.
        const assignees = (await tx.query(
          `select distinct assignee_id from tickets where conversation_id = $1 and status not in ('resolved', 'closed') and assignee_id is not null`,
          [conversationId])).rows.map((r) => r.assignee_id as string);
        if (assignees.length) after(() => this.realtime.notifyAgents(assignees, { kind: 'customer_replied', conversationId }));
      }
      return { conversation: toConversation(current), message };
    });
    if ('message' in closed) return closed;
    return this.startByCustomer(workspaceId, appId, customerId, body, clientMessageId, conversationId);
  }

  // ------------------------------------------------------------------ agent side

  /** Counts for the inbox views: mine, unassigned and all open conversations. */
  async counts(agent: AgentContext) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const r = (await tx.query(
        `select count(*) filter (where assignee_id = $1)::int as mine,
                count(*) filter (where assignee_id is null)::int as unassigned,
                count(*)::int as "all"
         from conversations where status = 'open'`, [agent.userId])).rows[0];
      return r as { mine: number; unassigned: number; all: number };
    });
  }

  async listForAgent(agent: AgentContext, filter: {
    status?: ConversationStatus; assignee?: 'me' | 'unassigned'; q?: string; label?: string; app?: string; sort?: 'recent' | 'waiting';
  }) {
    // "Longest wait" puts first the conversations whose customer has waited longest for a reply.
    const order = filter.sort === 'waiting'
      ? `(lm.sender_type = 'customer') desc, lm.created_at asc nulls last`
      : 'c.last_message_at desc nulls last';
    return this.db.tenant(agent.workspaceId, async (tx) => (await tx.query(
      `select c.*, cu.name as customer_name, cu.email as customer_email, cu.kind as customer_kind,
         a.name as app_name, lm.sender_type as last_sender, lm.created_at as last_at,
         lm.body as last_body,
         -- Who is owed a reply: the customer has written since the team last answered.
         case when rs.last_customer_at is null or rs.last_customer_at < coalesce(rs.last_agent_at, '-infinity') then null
              when rs.last_agent_at is null then 'unanswered'
              else 'awaiting_reply' end as reply_state,
         (select count(*)::int from tickets t where t.conversation_id = c.id and t.status not in ('resolved', 'closed')) as open_tickets,
         (select coalesce(json_agg(json_build_object('id', l.id, 'name', l.name, 'color', l.color) order by l.name), '[]')
            from conversation_labels cl join labels l on l.id = cl.label_id where cl.conversation_id = c.id) as labels,
         (select rating from csat_responses s where s.conversation_id = c.id) as rating
       from conversations c
       join customers cu on cu.id = c.customer_id
       join apps a on a.id = c.app_id
       left join lateral (select sender_type, created_at, body from messages m
                          where m.conversation_id = c.id and not m.is_internal
                          order by m.created_at desc limit 1) lm on true
       left join lateral (select max(created_at) filter (where sender_type = 'customer') as last_customer_at,
                                 max(created_at) filter (where sender_type = 'agent') as last_agent_at
                          from messages m where m.conversation_id = c.id and not m.is_internal and m.deleted_at is null) rs on true
       where ($1::conversation_status is null or c.status = $1)
         and ($2::text is null or ($2 = 'me' and c.assignee_id = $3) or ($2 = 'unassigned' and c.assignee_id is null))
         and ($4::text is null or exists (select 1 from messages m where m.conversation_id = c.id
                                          and m.search @@ plainto_tsquery('simple', $4)))
         and ($5::uuid is null or exists (select 1 from conversation_labels cl where cl.conversation_id = c.id and cl.label_id = $5))
         and ($6::uuid is null or c.app_id = $6)
       order by ${order} limit 200`,
      [filter.status ?? null, filter.assignee ?? null, agent.userId, filter.q ?? null, filter.label ?? null, filter.app ?? null])).rows.map((r) => ({
      ...toConversation(r),
      customer: { name: r.customer_name, email: r.customer_email, kind: r.customer_kind },
      appName: r.app_name,
      lastMessage: r.last_body,
      lastSender: r.last_sender,
      replyState: r.reply_state as 'unanswered' | 'awaiting_reply' | null,
      lastAt: r.last_at,
      openTickets: r.open_tickets,
      labels: r.labels,
      rating: r.rating,
    })));
  }

  async getForAgent(agent: AgentContext, id: string) {
    return this.db.tenant(agent.workspaceId, async (tx, after) => {
      // Everything the conversation page shows, in one query: the database is a round trip away.
      const row = (await tx.query(
        `with conv as (update conversations set agent_last_read = now() where id = $1 returning *)
         select row_to_json(conv) as conv,
           (select row_to_json(x) from (select id, kind, external_id, name, email, attributes, last_seen_at
                                        from customers where id = conv.customer_id) x) as customer,
           (select coalesce(json_agg(m order by m.created_at), '[]') from (
              select id, conversation_id, sender_type, sender_user_id, body, is_internal, client_message_id, created_at
              from messages where conversation_id = $1 and deleted_at is null order by created_at limit 1000) m) as messages,
           (select coalesce(json_agg(t order by t.created_at), '[]') from (
              select t.id, t.number, t.title, t.status, t.priority, t.assignee_id, t.user_type as "userType", t.city, t.ride_id as "rideId",
                     cr.name as "contactReason", t.created_at
              from tickets t left join contact_reasons cr on cr.id = t.contact_reason_id where t.conversation_id = $1) t) as tickets,
           (select coalesce(json_agg(l order by l.name), '[]') from (
              select l.id, l.name, l.color from conversation_labels cl join labels l on l.id = cl.label_id where cl.conversation_id = $1) l) as labels,
           (select row_to_json(s) from (select rating, comment, created_at from csat_responses where conversation_id = $1) s) as csat,
           (select row_to_json(a) from (select name, platform from apps where id = conv.app_id) a) as app,
           (select row_to_json(r) from (select id, name from contact_reasons where id = conv.contact_reason_id) r) as reason,
           (select coalesce(json_agg(e order by e.created_at), '[]') from (
              select kind, actor_type, actor_user_id, from_status, to_status, data, created_at
              from conversation_events where conversation_id = $1) e) as events,
           (select coalesce(json_agg(p order by p.created_at desc), '[]') from (
              select c.id, c.status, c.created_at,
                (select body from messages m where m.conversation_id = c.id and not m.is_internal order by m.created_at limit 1) as first_body
              from conversations c where c.customer_id = conv.customer_id and c.id <> $1 order by c.created_at desc limit 10) p) as previous
         from conv`, [id])).rows[0];
      if (!row) fail(404, 'not_found');
      const conv = jsonDates(row.conv);
      // Read receipt for the customer's widget.
      after(() => this.realtime.server.to(`customer:${conv.customer_id}`).emit('conversation.read', { conversationId: id, by: 'agent', at: conv.agent_last_read }));
      return {
        ...toConversation(conv), customer: jsonDates(row.customer), messages: row.messages.map((m: any) => toMessage(jsonDates(m))),
        tickets: row.tickets.map(({ created_at: _, ...t }: any) => t), labels: row.labels, csat: row.csat ? jsonDates(row.csat) : null,
        app: row.app, contactReason: row.reason,
        events: row.events.map((raw: any) => {
          const e = jsonDates(raw);
          return {
            kind: e.kind, actorType: e.actor_type, actorUserId: e.actor_user_id,
            fromStatus: e.from_status, toStatus: e.to_status, data: e.data, createdAt: e.created_at,
          };
        }),
        previousConversations: row.previous.map((raw: any) => {
          const p = jsonDates(raw);
          return { id: p.id, status: p.status, createdAt: p.created_at, firstMessage: p.first_body };
        }),
      };
    });
  }

  async replyByAgent(agent: AgentContext, id: string, input: { body: string; isInternal: boolean; clientMessageId?: string }) {
    let notify: { email: string; customerId: string } | null = null;
    const result = await this.db.tenant(agent.workspaceId, async (tx, after) => {
      const conv = await this.lockConversation(tx, id);
      if (conv.status === 'closed') fail(409, 'conversation_closed');
      const { message, duplicate } = await this.insertMessage(tx, after, agent.workspaceId, conv, {
        senderType: 'agent', senderUserId: agent.userId, body: input.body, isInternal: input.isInternal, clientMessageId: input.clientMessageId,
      });
      if (!duplicate && !input.isInternal) {
        await tx.query('update conversations set first_response_at = coalesce(first_response_at, now()) where id = $1', [id]);
        const c = (await tx.query('select email from customers where id = $1', [conv.customer_id])).rows[0];
        if (c?.email) notify = { email: c.email, customerId: conv.customer_id };
      }
      return message;
    });
    // Offline follow-up: email the customer if no widget of theirs is connected.
    const n = notify as { email: string; customerId: string } | null;
    if (n && !(await this.realtime.isCustomerOnline(n.customerId))) {
      await this.mailer.send({ to: n.email, subject: 'You have a new reply', text: input.body });
    }
    return result;
  }

  async changeStatus(agent: AgentContext, id: string, to: ConversationStatus, reasonId?: string) {
    return this.db.tenant(agent.workspaceId, async (tx, after) => {
      const conv = await this.lockConversation(tx, id);
      // Once the workspace has contact reasons, resolving needs one of them.
      let reason: { id: string; name: string } | null = null;
      if (to === 'resolved') {
        if (reasonId) {
          reason = (await tx.query('select id, name from contact_reasons where id = $1 and archived_at is null', [reasonId])).rows[0] ?? null;
          if (!reason) fail(400, 'unknown_reason');
        } else if ((await tx.query('select 1 from contact_reasons where archived_at is null limit 1')).rowCount) {
          fail(400, 'reason_required');
        }
      } else if (reasonId) {
        fail(400, 'reason_only_when_resolving');
      }
      if (reason) await tx.query('update conversations set contact_reason_id = $2 where id = $1', [id, reason.id]);
      const updated = await this.transition(tx, after, agent.workspaceId, conv, to, 'agent', agent.userId,
        reason ? { reasonId: reason.id, reason: reason.name } : undefined);
      // Leaving "open" frees a slot for whoever had it; reopening may need an assignee.
      await this.assignment.fillQueue(tx, after, agent.workspaceId);
      // Resolving with unresolved tickets is allowed, with a warning listing them.
      const openTickets = to === 'resolved'
        ? (await tx.query(`select id, number, title, status from tickets where conversation_id = $1 and status not in ('resolved', 'closed')`, [id])).rows
        : [];
      return { conversation: toConversation(updated), openTickets };
    });
  }

  async assign(agent: AgentContext, id: string, assigneeId: string | null) {
    return this.db.tenant(agent.workspaceId, async (tx, after) => {
      if (assigneeId) {
        const member = await tx.query('select 1 from workspace_members where user_id = $1 and deleted_at is null', [assigneeId]);
        if (!member.rowCount) fail(400, 'not_a_member');
      }
      const before = (await tx.query('select assignee_id from conversations where id = $1 for update', [id])).rows[0];
      if (!before) fail(404, 'not_found');
      // Agents take unassigned conversations for themselves and hand back their own.
      // Moving anyone else's conversation, or giving one to someone else, is for admins and the owner.
      if (agent.role === 'agent') {
        const mine = before.assignee_id === agent.userId;
        const takingFree = before.assignee_id === null && assigneeId === agent.userId;
        const handingBack = mine && assigneeId === null;
        if (!(takingFree || handingBack || (mine && assigneeId === agent.userId))) fail(403, 'forbidden');
      }
      const updated = (await tx.query('update conversations set assignee_id = $2, updated_at = now() where id = $1 returning *', [id, assigneeId])).rows[0];
      if (before.assignee_id !== assigneeId) {
        await tx.query(
          `insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, kind, data)
           values ($1, $2, $3, 'agent', $4, 'assigned', $5)`,
          [uuidv7(), agent.workspaceId, id, agent.userId, JSON.stringify({ assigneeId, previousAssigneeId: before.assignee_id })]);
        if (assigneeId && assigneeId !== agent.userId) {
          after(() => this.realtime.notifyAgents([assigneeId], { kind: 'assigned', conversationId: id }));
        }
      }
      const out = toConversation(updated);
      after(() => this.realtime.conversationUpdated(agent.workspaceId, updated.customer_id, out));
      // Someone's load went down; a waiting conversation may now fit.
      if (before.assignee_id && before.assignee_id !== assigneeId) await this.assignment.fillQueue(tx, after, agent.workspaceId);
      return out;
    });
  }
}
