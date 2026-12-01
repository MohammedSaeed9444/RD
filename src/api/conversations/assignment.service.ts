import { Injectable } from '@nestjs/common';
import { uuidv7 } from '../common/crypto';
import { AfterCommit, Tx } from '../db/db.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { toConversation } from './mappers';

/**
 * Automatic distribution. Waiting conversations (open, unassigned) go, oldest
 * first, to the available member with the fewest open conversations; ties go
 * to whoever was assigned one longest ago. Members marked Away get nothing new.
 * If the workspace sets a per-agent cap, a member at the cap is skipped, and
 * conversations wait until someone has room.
 *
 * Call it inside a tenant transaction whenever capacity may have appeared:
 * a new or reopened conversation, a member switching to Available, or a
 * conversation leaving someone's open list.
 */
@Injectable()
export class AssignmentService {
  constructor(private realtime: RealtimeGateway) {}

  async fillQueue(tx: Tx, after: AfterCommit, workspaceId: string) {
    const ws = (await tx.query('select auto_assign, max_open_per_agent from workspaces')).rows[0];
    if (!ws?.auto_assign) return;
    // Locking the available members serialises concurrent runs, so two new
    // conversations at the same moment cannot both pick the same "least busy" person.
    const members = (await tx.query(
      `select user_id, last_assigned_at from workspace_members
       where is_available and deleted_at is null order by user_id for update`)).rows;
    if (!members.length) return;
    const loads = new Map<string, number>((await tx.query(
      `select assignee_id, count(*)::int as n from conversations
       where status = 'open' and assignee_id = any($1) group by assignee_id`,
      [members.map((m) => m.user_id)])).rows.map((r) => [r.assignee_id, r.n]));
    const cap: number | null = ws.max_open_per_agent;
    const pool = members.map((m) => ({ id: m.user_id as string, load: loads.get(m.user_id) ?? 0, last: m.last_assigned_at ? new Date(m.last_assigned_at).getTime() : 0 }));
    const room = () => pool.filter((p) => cap === null || p.load < cap);
    const free = room().reduce((s, p) => s + (cap === null ? Infinity : cap - p.load), 0);
    if (!free) return;

    const waiting = (await tx.query(
      `select id from conversations where status = 'open' and assignee_id is null
       order by created_at limit $1 for update skip locked`, [Number.isFinite(free) ? free : 100])).rows;
    for (const { id } of waiting) {
      const candidates = room();
      if (!candidates.length) break;
      candidates.sort((a, b) => a.load - b.load || a.last - b.last);
      const pick = candidates[0];
      const updated = (await tx.query(
        `update conversations set assignee_id = $2, updated_at = now() where id = $1 and assignee_id is null returning *`,
        [id, pick.id])).rows[0];
      if (!updated) continue;
      await tx.query(
        `insert into conversation_events (id, workspace_id, conversation_id, actor_type, kind, data)
         values ($1, $2, $3, 'system', 'assigned', $4)`,
        [uuidv7(), workspaceId, id, JSON.stringify({ assigneeId: pick.id, previousAssigneeId: null, reason: 'auto' })]);
      await tx.query('update workspace_members set last_assigned_at = now() where user_id = $1', [pick.id]);
      pick.load += 1;
      pick.last = Date.now();
      const out = toConversation(updated);
      after(() => {
        this.realtime.conversationUpdated(workspaceId, updated.customer_id, out);
        this.realtime.notifyAgents([pick.id], { kind: 'assigned', conversationId: id });
      });
    }
  }
}
