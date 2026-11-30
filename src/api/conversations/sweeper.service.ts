import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { config } from '../config';
import { Db } from '../db/db.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { toConversation } from './conversations.service';

/**
 * The three timers from the state machine, run as an idempotent sweep:
 *   pending  -> resolved  after pending_timeout_days with no customer reply
 *   resolved -> closed    after reopen_window_days
 *   ticket resolved -> closed after ticket_close_days
 * Runs on the system connection because it spans all workspaces.
 */
@Injectable()
export class SweeperService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly log = new Logger('Sweeper');
  private timer?: NodeJS.Timeout;

  constructor(private db: Db, private realtime: RealtimeGateway) {}

  onApplicationBootstrap() {
    if (config.sweepIntervalMs > 0) {
      this.timer = setInterval(() => this.runOnce().catch((e) => this.log.error('sweep failed', e)), config.sweepIntervalMs);
      this.timer.unref();
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce() {
    return this.db.system(async (tx, after) => {
      const conversations = (await tx.query(`
        with due as (
          select c.id, c.status as from_status,
                 case when c.status = 'pending' then 'resolved' else 'closed' end::conversation_status as to_status
          from conversations c join workspaces w on w.id = c.workspace_id
          where (c.status = 'pending'  and c.pending_since < now() - make_interval(days => w.pending_timeout_days))
             or (c.status = 'resolved' and c.resolved_at   < now() - make_interval(days => w.reopen_window_days))
          for update of c skip locked
        ), moved as (
          update conversations c set status = due.to_status, updated_at = now(),
            pending_since = null,
            resolved_at = case when due.to_status = 'resolved' then now() else c.resolved_at end,
            closed_at   = case when due.to_status = 'closed' then now() else null end
          from due where c.id = due.id and c.status = due.from_status
          returning c.*, due.from_status
        ), logged as (
          insert into conversation_events (id, workspace_id, conversation_id, actor_type, from_status, to_status)
          select gen_random_uuid(), workspace_id, id, 'timer', from_status, status from moved
        )
        select * from moved`)).rows;

      const tickets = (await tx.query(`
        with due as (
          select t.id from tickets t join workspaces w on w.id = t.workspace_id
          where t.status = 'resolved' and t.resolved_at < now() - make_interval(days => w.ticket_close_days)
          for update of t skip locked
        ), moved as (
          update tickets t set status = 'closed', closed_at = now(), updated_at = now()
          from due where t.id = due.id and t.status = 'resolved'
          returning t.id, t.workspace_id
        ), logged as (
          insert into ticket_events (id, workspace_id, ticket_id, kind, data)
          select gen_random_uuid(), workspace_id, id, 'status_changed', '{"from":"resolved","to":"closed","by":"timer"}' from moved
        )
        select * from moved`)).rows;

      after(() => {
        for (const c of conversations) this.realtime.conversationUpdated(c.workspace_id, c.customer_id, toConversation(c));
      });
      if (conversations.length || tickets.length) {
        this.log.log(`moved ${conversations.length} conversations, closed ${tickets.length} tickets`);
      }
      return { conversations: conversations.length, tickets: tickets.length };
    });
  }
}
