import { Injectable } from '@nestjs/common';
import { AgentContext } from '../auth/agent-token';
import { uuidv7 } from '../common/crypto';
import { fail } from '../common/http';
import { MailerService } from '../common/mailer.service';
import { AfterCommit, Db, Tx } from '../db/db.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { Actor, ConversationStatus, canMove, conversationMoves } from './state-machine';

export function toMessage(r: any) {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    senderType: r.sender_type,
    senderUserId: r.sender_user_id,
    body: r.body,
    isInternal: r.is_internal,
    clientMessageId: r.client_message_id,
    createdAt: r.created_at,
  };
}

export function toConversation(r: any) {
  return {
    id: r.id,
    appId: r.app_id,
    customerId: r.customer_id,
    status: r.status,
    assigneeId: r.assignee_id,
    subject: r.subject,
    lastMessageAt: r.last_message_at,
    previousConversationId: r.previous_conversation_id,
    createdAt: r.created_at,
  };
}

interface NewMessage {
  senderType: 'customer' | 'agent' | 'system';
  senderUserId?: string;
  senderCustomerId?: string;
  body: string;
  isInternal?: boolean;
  clientMessageId?: string;
}

@Injectable()
export class ConversationsService {
  constructor(private db: Db, private realtime: RealtimeGateway, private mailer: MailerService) {}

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
  async transition(tx: Tx, after: AfterCommit, workspaceId: string, conv: any, to: ConversationStatus, actor: Actor, actorUserId?: string) {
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
      `insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, from_status, to_status)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [uuidv7(), workspaceId, conv.id, actor, actorUserId ?? null, from, to]);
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
                    order by m.created_at desc limit 1) as last_body
       from conversations c where c.customer_id = $1 order by c.created_at desc limit 50`,
      [customerId])).rows.map((r) => ({ ...toConversation(r), lastMessage: r.last_body })));
  }

  async messagesForCustomer(workspaceId: string, customerId: string, conversationId: string, after?: string) {
    return this.db.tenant(workspaceId, async (tx) => {
      const own = await tx.query('select 1 from conversations where id = $1 and customer_id = $2', [conversationId, customerId]);
      if (!own.rowCount) fail(404, 'not_found');
      await tx.query('update conversations set customer_last_read = now() where id = $1', [conversationId]);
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
      const out = toConversation({ ...conv, last_message_at: message.createdAt });
      after(() => this.realtime.conversationUpdated(workspaceId, customerId, out));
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
      }
      if (!duplicate) {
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

  async listForAgent(agent: AgentContext, filter: { status?: ConversationStatus; assignee?: 'me' | 'unassigned'; q?: string }) {
    return this.db.tenant(agent.workspaceId, async (tx) => (await tx.query(
      `select c.*, cu.name as customer_name, cu.email as customer_email, cu.kind as customer_kind,
         (select body from messages m where m.conversation_id = c.id order by m.created_at desc limit 1) as last_body,
         (select count(*)::int from tickets t where t.conversation_id = c.id and t.status not in ('resolved', 'closed')) as open_tickets
       from conversations c join customers cu on cu.id = c.customer_id
       where ($1::conversation_status is null or c.status = $1)
         and ($2::text is null or ($2 = 'me' and c.assignee_id = $3) or ($2 = 'unassigned' and c.assignee_id is null))
         and ($4::text is null or exists (select 1 from messages m where m.conversation_id = c.id
                                          and m.search @@ plainto_tsquery('simple', $4)))
       order by c.last_message_at desc nulls last limit 200`,
      [filter.status ?? null, filter.assignee ?? null, agent.userId, filter.q ?? null])).rows.map((r) => ({
      ...toConversation(r),
      customer: { name: r.customer_name, email: r.customer_email, kind: r.customer_kind },
      lastMessage: r.last_body,
      openTickets: r.open_tickets,
    })));
  }

  async getForAgent(agent: AgentContext, id: string) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const conv = (await tx.query('select * from conversations where id = $1', [id])).rows[0];
      if (!conv) fail(404, 'not_found');
      await tx.query('update conversations set agent_last_read = now() where id = $1', [id]);
      const [customer, messages, tickets] = await Promise.all([
        tx.query('select id, kind, external_id, name, email, attributes, last_seen_at from customers where id = $1', [conv.customer_id]),
        tx.query('select * from messages where conversation_id = $1 and deleted_at is null order by created_at limit 1000', [id]),
        tx.query('select id, number, title, status, priority, assignee_id from tickets where conversation_id = $1 order by created_at', [id]),
      ]);
      return { ...toConversation(conv), customer: customer.rows[0], messages: messages.rows.map(toMessage), tickets: tickets.rows };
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

  async changeStatus(agent: AgentContext, id: string, to: ConversationStatus) {
    return this.db.tenant(agent.workspaceId, async (tx, after) => {
      const conv = await this.lockConversation(tx, id);
      const updated = await this.transition(tx, after, agent.workspaceId, conv, to, 'agent', agent.userId);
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
      const updated = (await tx.query('update conversations set assignee_id = $2, updated_at = now() where id = $1 returning *', [id, assigneeId])).rows[0];
      if (!updated) fail(404, 'not_found');
      const out = toConversation(updated);
      after(() => this.realtime.conversationUpdated(agent.workspaceId, updated.customer_id, out));
      return out;
    });
  }
}
