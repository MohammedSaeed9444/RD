import { Injectable } from '@nestjs/common';
import { AgentContext } from '../auth/agent-token';
import { uuidv7 } from '../common/crypto';
import { fail } from '../common/http';
import { ConversationsService, toConversation } from '../conversations/conversations.service';
import { TicketStatus, canMove, ticketMoves, ticketStatusLabel } from '../conversations/state-machine';
import { AfterCommit, Db, Tx } from '../db/db.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';

export function toTicket(r: any) {
  return {
    id: r.id, number: Number(r.number), conversationId: r.conversation_id, customerId: r.customer_id,
    title: r.title, description: r.description, status: r.status, priority: r.priority,
    assigneeId: r.assignee_id, source: r.source, createdBy: r.created_by,
    resolvedAt: r.resolved_at, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export interface CreateTicketInput {
  conversationId?: string;
  title: string;
  description?: string;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  assigneeId?: string;
}

@Injectable()
export class TicketsService {
  constructor(private db: Db, private conversations: ConversationsService, private realtime: RealtimeGateway) {}

  async create(agent: AgentContext, input: CreateTicketInput) {
    return this.db.tenant(agent.workspaceId, async (tx, after) => {
      let conv: any = null;
      if (input.conversationId) {
        conv = (await tx.query('select * from conversations where id = $1', [input.conversationId])).rows[0];
        if (!conv) fail(404, 'conversation_not_found');
      }
      // Row-locked counter gives each workspace gap-free ticket numbers.
      const number = (await tx.query(
        'update workspace_counters set next_ticket_no = next_ticket_no + 1 returning next_ticket_no - 1 as n')).rows[0].n;
      const ticket = (await tx.query(
        `insert into tickets (id, workspace_id, number, conversation_id, customer_id, title, description, priority, assignee_id, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning *`,
        [uuidv7(), agent.workspaceId, number, conv?.id ?? null, conv?.customer_id ?? null, input.title,
          input.description ?? null, input.priority, input.assigneeId ?? null, agent.userId])).rows[0];
      await this.event(tx, agent, ticket.id, 'created', { number: Number(number) });
      if (conv) await this.note(tx, after, agent, conv, `Ticket #${number} created: ${input.title}`);
      const out = toTicket(ticket);
      after(() => this.realtime.ticketUpdated(agent.workspaceId, out));
      return out;
    });
  }

  async list(agent: AgentContext, filter: { status?: TicketStatus; assignee?: 'me'; q?: string }) {
    return this.db.tenant(agent.workspaceId, async (tx) => (await tx.query(
      `select * from tickets
       where ($1::ticket_status is null or status = $1)
         and ($2::text is null or assignee_id = $3)
         and ($4::text is null or search @@ plainto_tsquery('simple', $4))
       order by case priority when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end, created_at desc
       limit 200`,
      [filter.status ?? null, filter.assignee ?? null, agent.userId, filter.q ?? null])).rows.map(toTicket));
  }

  async get(agent: AgentContext, id: string) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const t = (await tx.query('select * from tickets where id = $1', [id])).rows[0];
      if (!t) fail(404, 'not_found');
      const events = (await tx.query('select kind, actor_user_id, data, created_at from ticket_events where ticket_id = $1 order by created_at', [id])).rows;
      return { ...toTicket(t), events };
    });
  }

  /**
   * Changes a ticket's status. Never changes the conversation silently: when
   * the last unresolved ticket on an open or pending conversation is resolved,
   * the response asks the agent whether to resolve the conversation too.
   */
  async changeStatus(agent: AgentContext, id: string, to: TicketStatus) {
    return this.db.tenant(agent.workspaceId, async (tx, after) => {
      const t = (await tx.query('select * from tickets where id = $1 for update', [id])).rows[0];
      if (!t) fail(404, 'not_found');
      if (!canMove(ticketMoves, t.status, to, 'agent')) fail(409, 'transition_not_allowed');
      const updated = (await tx.query(
        `update tickets set status = $3::ticket_status, updated_at = now(),
           resolved_at = case when $3::ticket_status = 'resolved' then now() else null end
         where id = $1 and status = $2::ticket_status returning *`, [id, t.status, to])).rows[0];
      if (!updated) fail(409, 'status_changed');
      await this.event(tx, agent, id, 'status_changed', { from: t.status, to });

      let promptResolveConversation = false;
      let canNotifyCustomer = false;
      if (t.conversation_id) {
        const conv = (await tx.query('select * from conversations where id = $1', [t.conversation_id])).rows[0];
        if (conv.status !== 'closed') {
          await this.note(tx, after, agent, conv, `Ticket #${t.number} moved to ${ticketStatusLabel[to]}`);
        }
        if (to === 'resolved') {
          const others = await tx.query(
            `select 1 from tickets where conversation_id = $1 and id <> $2 and status not in ('resolved', 'closed') limit 1`,
            [conv.id, id]);
          promptResolveConversation = !others.rowCount && (conv.status === 'open' || conv.status === 'pending');
          canNotifyCustomer = conv.status === 'closed';
        }
      }
      const out = toTicket(updated);
      after(() => this.realtime.ticketUpdated(agent.workspaceId, out));
      return { ticket: out, promptResolveConversation, canNotifyCustomer };
    });
  }

  async update(agent: AgentContext, id: string, patch: { title?: string; description?: string; priority?: CreateTicketInput['priority']; assigneeId?: string | null }) {
    return this.db.tenant(agent.workspaceId, async (tx, after) => {
      const updated = (await tx.query(
        `update tickets set title = coalesce($2, title), description = coalesce($3, description),
           priority = coalesce($4, priority),
           assignee_id = case when $5 then $6::uuid else assignee_id end, updated_at = now()
         where id = $1 returning *`,
        [id, patch.title ?? null, patch.description ?? null, patch.priority ?? null, patch.assigneeId !== undefined, patch.assigneeId ?? null])).rows[0];
      if (!updated) fail(404, 'not_found');
      await this.event(tx, agent, id, 'updated', patch);
      const out = toTicket(updated);
      after(() => this.realtime.ticketUpdated(agent.workspaceId, out));
      return out;
    });
  }

  /**
   * Sends the customer an update about a ticket whose conversation is closed:
   * starts a new conversation linked to the old one, with the agent's message.
   */
  async notifyCustomer(agent: AgentContext, id: string, body: string) {
    return this.db.tenant(agent.workspaceId, async (tx, after) => {
      const t = (await tx.query('select * from tickets where id = $1', [id])).rows[0];
      if (!t) fail(404, 'not_found');
      if (!t.conversation_id) fail(409, 'no_conversation');
      const old = (await tx.query('select * from conversations where id = $1', [t.conversation_id])).rows[0];
      if (old.status !== 'closed') fail(409, 'conversation_not_closed');
      const conv = (await tx.query(
        `insert into conversations (id, workspace_id, app_id, customer_id, previous_conversation_id, status, assignee_id)
         values ($1, $2, $3, $4, $5, 'open', $6) returning *`,
        [uuidv7(), agent.workspaceId, old.app_id, old.customer_id, old.id, agent.userId])).rows[0];
      await tx.query(
        `insert into conversation_events (id, workspace_id, conversation_id, actor_type, actor_user_id, to_status) values ($1, $2, $3, 'agent', $4, 'open')`,
        [uuidv7(), agent.workspaceId, conv.id, agent.userId]);
      const { message } = await this.conversations.insertMessage(tx, after, agent.workspaceId, conv, {
        senderType: 'agent', senderUserId: agent.userId, body,
      });
      await tx.query('update tickets set conversation_id = $2, updated_at = now() where id = $1', [id, conv.id]);
      await this.event(tx, agent, id, 'customer_notified', { conversationId: conv.id });
      const out = toConversation(conv);
      after(() => this.realtime.conversationUpdated(agent.workspaceId, conv.customer_id, out));
      return { conversation: out, message };
    });
  }

  private async event(tx: Tx, agent: AgentContext, ticketId: string, kind: string, data: unknown) {
    await tx.query(
      'insert into ticket_events (id, workspace_id, ticket_id, actor_user_id, kind, data) values ($1, $2, $3, $4, $5, $6)',
      [uuidv7(), agent.workspaceId, ticketId, agent.userId, kind, JSON.stringify(data ?? {})]);
  }

  /** Ticket progress shows in the conversation as an internal note, never to the customer. */
  private note(tx: Tx, after: AfterCommit, agent: AgentContext, conv: any, body: string) {
    return this.conversations.insertMessage(tx, after, agent.workspaceId, conv, { senderType: 'system', body, isInternal: true });
  }
}
