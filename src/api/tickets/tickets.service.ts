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
    contactReasonId: r.contact_reason_id ?? null, contactReason: r.contact_reason_name ?? null,
    userType: r.user_type ?? null, city: r.city ?? null, rideId: r.ride_id ?? null,
    customerRef: r.customer_ref ?? null, driverRef: r.driver_ref ?? null,
  };
}

/** Tickets with their contact reason's name, for every read. */
const TICKET_SELECT = `select t.*, cr.name as contact_reason_name from tickets t
  left join contact_reasons cr on cr.id = t.contact_reason_id`;

export interface CreateTicketInput {
  conversationId?: string;
  /** Optional when a contact reason is given: the title is then made from the reason and ride. */
  title?: string;
  description?: string;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  assigneeId?: string;
  status?: 'open' | 'in_progress' | 'pending' | 'resolved';
  contactReasonId?: string;
  userType?: 'driver' | 'customer';
  city?: string;
  rideId?: string;
  customerRef?: string;
  driverRef?: string;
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
      let reasonName: string | null = null;
      if (input.contactReasonId) {
        const r = (await tx.query('select name from contact_reasons where id = $1 and archived_at is null', [input.contactReasonId])).rows[0];
        if (!r) fail(400, 'unknown_reason');
        reasonName = r.name;
      }
      const title = input.title?.trim() || (reasonName ? [reasonName, input.rideId ? `Ride ${input.rideId}` : null].filter(Boolean).join(' · ') : null);
      if (!title) fail(400, 'title_or_reason_required');
      const status = input.status ?? 'open';
      // Row-locked counter gives each workspace gap-free ticket numbers.
      const number = (await tx.query(
        'update workspace_counters set next_ticket_no = next_ticket_no + 1 returning next_ticket_no - 1 as n')).rows[0].n;
      const inserted = (await tx.query(
        `insert into tickets (id, workspace_id, number, conversation_id, customer_id, title, description, priority, assignee_id, created_by,
           status, resolved_at, contact_reason_id, user_type, city, ride_id, customer_ref, driver_ref)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::ticket_status, case when $11::ticket_status = 'resolved' then now() end,
           $12, $13, $14, $15, $16, $17) returning *`,
        [uuidv7(), agent.workspaceId, number, conv?.id ?? null, conv?.customer_id ?? null, title,
          input.description || null, input.priority, input.assigneeId ?? null, agent.userId,
          status, input.contactReasonId ?? null, input.userType ?? null, input.city || null, input.rideId || null,
          input.customerRef || null, input.driverRef || null])).rows[0];
      const ticket = { ...inserted, contact_reason_name: reasonName };
      await this.event(tx, agent, ticket.id, 'created', { number: Number(number) });
      if (conv) await this.note(tx, after, agent, conv, `Ticket #${number} created: ${title}`);
      const out = toTicket(ticket);
      after(() => this.realtime.ticketUpdated(agent.workspaceId, out));
      return out;
    });
  }

  async list(agent: AgentContext, filter: { status?: TicketStatus; assignee?: 'me'; q?: string }) {
    return this.db.tenant(agent.workspaceId, async (tx) => (await tx.query(
      `${TICKET_SELECT}
       where ($1::ticket_status is null or t.status = $1)
         and ($2::text is null or t.assignee_id = $3)
         and ($4::text is null or t.search @@ plainto_tsquery('simple', $4) or t.ride_id = $4)
       order by case t.priority when 'urgent' then 0 when 'high' then 1 when 'normal' then 2 else 3 end, t.created_at desc
       limit 200`,
      [filter.status ?? null, filter.assignee ?? null, agent.userId, filter.q ?? null])).rows.map(toTicket));
  }

  async get(agent: AgentContext, id: string) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const t = (await tx.query(`${TICKET_SELECT} where t.id = $1`, [id])).rows[0];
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
      const out = toTicket(await this.withReason(tx, updated));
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
      const out = toTicket(await this.withReason(tx, updated));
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

  /** Adds the contact reason's name to a ticket row read without it. */
  private async withReason(tx: Tx, row: any) {
    if (!row.contact_reason_id) return row;
    const r = (await tx.query('select name from contact_reasons where id = $1', [row.contact_reason_id])).rows[0];
    return { ...row, contact_reason_name: r?.name ?? null };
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
