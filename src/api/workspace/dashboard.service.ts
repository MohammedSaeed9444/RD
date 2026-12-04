import { Injectable } from '@nestjs/common';
import { AgentContext } from '../auth/agent-token';
import { Db, Tx } from '../db/db.service';

/** A chat counts as "waiting too long" after this many minutes without an answer. */
export const ATTENTION_MINUTES = 5;

const customerLabel = (name: string | null, kind: string) => name ?? (kind === 'guest' ? 'Visitor' : 'Customer');
const seconds = (v: unknown) => (v === null || v === undefined ? null : Math.round(Number(v)));

/**
 * The team leader's dashboard: what is happening right now, how the period went
 * compared with the one before, why customers got in touch, how each agent did,
 * and the chats that need someone's attention.
 */
@Injectable()
export class DashboardService {
  constructor(private db: Db) {}

  /** timeZone decides where "today" starts; it comes from the viewer's browser. */
  dashboard(agent: AgentContext, days: number, timeZone: string) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const [now, current, previous, reasons, agents, attention, availability] = await Promise.all([
        this.now(tx),
        this.totals(tx, days, 0),
        this.totals(tx, days, 1),
        this.reasons(tx, days),
        this.agents(tx, days),
        this.attention(tx, days),
        this.availability(tx, days, timeZone),
      ]);
      for (const m of now.team) m.availableTodaySeconds = availability.today.get(m.id) ?? 0;
      for (const a of agents) a.availableSeconds = availability.period.get(a.id) ?? 0;
      return {
        days, generatedAt: new Date().toISOString(), attentionMinutes: ATTENTION_MINUTES,
        todayStartedAt: availability.todayStart, availabilityTrackedSince: availability.trackedSince,
        now, current, previous, reasons, agents, attention,
      };
    });
  }

  // ------------------------------------------------------------------ right now

  private async now(tx: Tx) {
    const r = (await tx.query(
      `with open_convs as (
         select c.id, c.assignee_id,
                (select m.sender_type from messages m where m.conversation_id = c.id and not m.is_internal and m.deleted_at is null
                  and m.sender_type <> 'system' order by m.created_at desc limit 1) as last_sender,
                (select max(m.created_at) from messages m where m.conversation_id = c.id and m.sender_type = 'customer' and m.deleted_at is null) as last_customer_at
         from conversations c where c.status = 'open')
       select count(*)::int as open,
              count(*) filter (where assignee_id is null)::int as unassigned,
              count(*) filter (where last_sender = 'customer')::int as awaiting_reply,
              extract(epoch from now() - min(last_customer_at) filter (where last_sender = 'customer')) as longest_wait
       from open_convs`)).rows[0];
    const team = (await tx.query(
      `select u.id, u.name, wm.role, wm.is_available,
              (select count(*)::int from conversations c where c.assignee_id = u.id and c.status = 'open') as open_now
       from workspace_members wm join users u on u.id = wm.user_id
       where wm.deleted_at is null order by wm.is_available desc, lower(u.name)`)).rows;
    return {
      open: r.open, unassigned: r.unassigned, awaitingReply: r.awaiting_reply, longestWaitSeconds: seconds(r.longest_wait),
      team: team.map((m) => ({ id: m.id, name: m.name, role: m.role, available: m.is_available, openNow: m.open_now, availableTodaySeconds: 0 })),
    };
  }

  // ------------------------------------------------------------------ period totals

  /** offset 0 is the chosen period; offset 1 is the period of the same length just before it. */
  private async totals(tx: Tx, days: number, offset: number) {
    const r = (await tx.query(
      `with bounds as (
         select now() - make_interval(days => $1 * ($2 + 1)) as a, now() - make_interval(days => $1 * $2) as b),
       first_replies as (
         select c.id, (select min(m.created_at) from messages m where m.conversation_id = c.id and m.sender_type = 'agent'
                         and not m.is_internal and m.deleted_at is null) - c.created_at as wait
         from conversations c, bounds where c.created_at >= bounds.a and c.created_at < bounds.b),
       resolves as (
         select distinct on (e.conversation_id) e.conversation_id, e.created_at - c.created_at as took
         from conversation_events e join conversations c on c.id = e.conversation_id, bounds
         where e.kind = 'status' and e.to_status = 'resolved' and e.created_at >= bounds.a and e.created_at < bounds.b
         order by e.conversation_id, e.created_at)
       select
         (select count(*)::int from first_replies) as new_conversations,
         (select count(*)::int from resolves) as resolved,
         (select extract(epoch from percentile_cont(0.5) within group (order by wait)) from first_replies where wait is not null) as first_response,
         (select extract(epoch from percentile_cont(0.5) within group (order by took)) from resolves) as resolution,
         (select count(*)::int from csat_responses s, bounds where s.created_at >= bounds.a and s.created_at < bounds.b) as ratings,
         (select round(avg(rating)::numeric, 2)::float from csat_responses s, bounds where s.created_at >= bounds.a and s.created_at < bounds.b) as rating_avg,
         (select count(*)::int from csat_responses s, bounds where s.rating >= 4 and s.created_at >= bounds.a and s.created_at < bounds.b) as satisfied`,
      [days, offset])).rows[0];
    return {
      newConversations: r.new_conversations,
      resolved: r.resolved,
      firstResponseSeconds: seconds(r.first_response),
      resolutionSeconds: seconds(r.resolution),
      ratings: r.ratings,
      ratingAverage: r.rating_avg,
      satisfiedPercent: r.ratings ? Math.round((100 * r.satisfied) / r.ratings) : null,
    };
  }

  // ------------------------------------------------------------------ contact reasons

  private async reasons(tx: Tx, days: number) {
    const rows = (await tx.query(
      `select r.id, r.name, r.archived_at is not null as archived,
              count(c.id) filter (where c.resolved_at > now() - make_interval(days => $1))::int as current,
              count(c.id) filter (where c.resolved_at <= now() - make_interval(days => $1)
                                    and c.resolved_at > now() - make_interval(days => $1 * 2))::int as previous
       from contact_reasons r left join conversations c on c.contact_reason_id = r.id
       group by r.id
       order by current desc, lower(r.name)`, [days])).rows;
    // Deleted reasons only matter while they still have conversations in the two periods.
    return rows.filter((r) => !r.archived || r.current || r.previous)
      .map((r) => ({ id: r.id, name: r.name, archived: r.archived, count: r.current, previousCount: r.previous }));
  }

  // ------------------------------------------------------------------ agents

  private async agents(tx: Tx, days: number) {
    const rows = (await tx.query(
      `with since as (select now() - make_interval(days => $1) as a),
       firsts as (
         select distinct on (m.conversation_id) m.conversation_id, m.sender_user_id, m.created_at - c.created_at as wait
         from messages m join conversations c on c.id = m.conversation_id, since
         where c.created_at >= since.a and m.sender_type = 'agent' and not m.is_internal and m.deleted_at is null
         order by m.conversation_id, m.created_at)
       select u.id, u.name, wm.role, wm.is_available,
         (select count(distinct m.conversation_id)::int from messages m, since
           where m.sender_user_id = u.id and m.sender_type = 'agent' and not m.is_internal and m.created_at >= since.a) as handled,
         (select count(distinct e.conversation_id)::int from conversation_events e, since
           where e.actor_user_id = u.id and e.kind = 'status' and e.to_status = 'resolved' and e.created_at >= since.a) as resolved,
         (select extract(epoch from percentile_cont(0.5) within group (order by f.wait)) from firsts f where f.sender_user_id = u.id) as first_response,
         (select round(avg(s.rating)::numeric, 2)::float from csat_responses s, since where s.assignee_id = u.id and s.created_at >= since.a) as rating_avg,
         (select count(*)::int from csat_responses s, since where s.assignee_id = u.id and s.created_at >= since.a) as ratings,
         (select count(*)::int from conversations c where c.assignee_id = u.id and c.status = 'open') as open_now
       from workspace_members wm join users u on u.id = wm.user_id
       where wm.deleted_at is null
       order by lower(u.name)`, [days])).rows;
    return rows.map((r) => ({
      id: r.id, name: r.name, role: r.role, available: r.is_available,
      handled: r.handled, resolved: r.resolved, firstResponseSeconds: seconds(r.first_response),
      ratingAverage: r.rating_avg, ratings: r.ratings, openNow: r.open_now, availableSeconds: 0,
    }));
  }

  // ------------------------------------------------------------------ time available

  /**
   * Seconds each member was switched to Available since local midnight (today)
   * and in the chosen period. Each history row starts a stretch that lasts until
   * the member's next row, or until now; stretches are clipped to the window.
   * Nothing is known before tracking started, so that time counts as away.
   */
  private async availability(tx: Tx, days: number, timeZone: string) {
    const rows = (await tx.query(
      `with bounds as (
         select (date_trunc('day', now() at time zone $2) at time zone $2) as today, now() - make_interval(days => $1) as period),
       stretches as (
         select user_id, available, created_at as starts,
                lead(created_at, 1, now()) over (partition by user_id order by created_at, id) as ends
         from member_availability_events)
       select s.user_id,
         coalesce(sum(extract(epoch from s.ends - greatest(s.starts, b.today))) filter (where s.available and s.ends > b.today), 0) as today,
         coalesce(sum(extract(epoch from s.ends - greatest(s.starts, b.period))) filter (where s.available and s.ends > b.period), 0) as period
       from stretches s, bounds b
       group by s.user_id`, [days, timeZone])).rows;
    const meta = (await tx.query(
      `select (date_trunc('day', now() at time zone $1) at time zone $1) as today,
              (select min(created_at) from member_availability_events) as since`, [timeZone])).rows[0];
    return {
      today: new Map<string, number>(rows.map((r) => [r.user_id, Math.round(Number(r.today))])),
      period: new Map<string, number>(rows.map((r) => [r.user_id, Math.round(Number(r.period))])),
      todayStart: meta.today as string,
      trackedSince: meta.since as string | null,
    };
  }

  // ------------------------------------------------------------------ needs attention

  private async attention(tx: Tx, days: number) {
    const unassigned = (await tx.query(
      `select c.id, c.created_at, cu.name, cu.kind,
              (select body from messages m where m.conversation_id = c.id and m.sender_type = 'customer' order by m.created_at desc limit 1) as preview
       from conversations c join customers cu on cu.id = c.customer_id
       where c.status = 'open' and c.assignee_id is null and c.created_at < now() - make_interval(mins => $1)
       order by c.created_at limit 10`, [ATTENTION_MINUTES])).rows;
    const noReply = (await tx.query(
      `select * from (
         select c.id, c.assignee_id, cu.name, cu.kind, last.body as preview, last.created_at as since, last.sender_type
         from conversations c join customers cu on cu.id = c.customer_id
         cross join lateral (select m.body, m.created_at, m.sender_type from messages m
                             where m.conversation_id = c.id and not m.is_internal and m.deleted_at is null and m.sender_type <> 'system'
                             order by m.created_at desc limit 1) last
         where c.status = 'open') x
       where x.sender_type = 'customer' and x.since < now() - make_interval(mins => $1)
       order by x.since limit 10`, [ATTENTION_MINUTES])).rows;
    const lowRatings = (await tx.query(
      `select s.conversation_id, s.rating, s.comment, s.assignee_id, s.created_at, cu.name, cu.kind
       from csat_responses s join customers cu on cu.id = s.customer_id
       where s.rating <= 2 and s.created_at > now() - make_interval(days => $1)
       order by s.created_at desc limit 10`, [days])).rows;
    return {
      unassigned: unassigned.map((r) => ({ conversationId: r.id, customer: customerLabel(r.name, r.kind), since: r.created_at, preview: r.preview })),
      noReply: noReply.map((r) => ({ conversationId: r.id, customer: customerLabel(r.name, r.kind), assigneeId: r.assignee_id, since: r.since, preview: r.preview })),
      lowRatings: lowRatings.map((r) => ({
        conversationId: r.conversation_id, customer: customerLabel(r.name, r.kind), rating: r.rating, comment: r.comment, assigneeId: r.assignee_id, createdAt: r.created_at,
      })),
    };
  }
}
