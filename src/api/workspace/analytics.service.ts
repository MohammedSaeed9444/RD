import { Injectable } from '@nestjs/common';
import { AgentContext } from '../auth/agent-token';
import { fail } from '../common/http';
import { Db, Tx } from '../db/db.service';
import { addDays, BusinessHours, businessClock, localDate, localMidnight } from './business-hours';
import { DashboardService } from './dashboard.service';

/**
 * Performance analytics for managers: KPIs for any period, per-agent figures,
 * daily trends and the conversations behind each number.
 *
 * How work is credited when several people touch a conversation:
 * - First response: whoever sent the first reply. Later replies: whoever sent each.
 * - Handled: everyone who replied in the period.
 * - Resolved: whoever resolved it last in the period; when the system resolved it
 *   (a pending conversation timing out), the person assigned at that moment.
 * - Reopened: counted against the resolution that the customer reopened.
 * - Ratings: the person assigned when the customer rated.
 * Automated messages (away replies, notes from the system) never count as replies.
 * Times are measured inside business hours when the workspace has them.
 */

export interface Period { fromDate: string; toDate: string; timeZone: string }
export interface Filters { agentId?: string | null; appId?: string | null }

type Sla = 'met' | 'breached' | null;

interface ConvFacts {
  id: string; appName: string; customer: string; status: string; assigneeId: string | null;
  createdAt: number; lastActivity: number; createdInRange: boolean;
  firstReply: { at: number; by: string; seconds: number } | null;
  firstResponseSla: Sla; firstResponseSlaOwner: string | null;
  replies: Array<{ at: number; by: string; seconds: number }>;
  handledBy: Set<string>; repliesBy: Map<string, number>;
  resolution: { at: number; by: string | null; seconds: number } | null;
  resolutionSla: Sla; resolutionSlaOwner: string | null;
  resolves: Array<{ at: number; by: string | null; reopened: boolean }>;
  transfers: Array<{ at: number; from: string; to: string }>;
  rating: { rating: number; by: string | null; at: number } | null;
}

interface Window { from: number; to: number; dayStarts: string[] }

const customerLabel = (name: string | null, kind: string) => name ?? (kind === 'guest' ? 'Visitor' : 'Customer');
const ms = (v: string | Date) => new Date(v).getTime();
const MAX_DAYS = 366;

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return Math.round(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
}
const percent = (part: number, whole: number) => (whole ? Math.round((100 * part) / whole) : null);

@Injectable()
export class AnalyticsService {
  constructor(private db: Db, private dashboards: DashboardService) {}

  // ------------------------------------------------------------------ public reports

  overview(agent: AgentContext, period: Period, filters: Filters) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const ctx = await this.context(tx, period);
      // One connection runs one query at a time, so these go in turn.
      const cur = await this.facts(tx, ctx, ctx.window, filters);
      const prev = await this.facts(tx, ctx, ctx.previous, filters);
      const now = await this.dashboards.now(tx);
      const attention = await this.dashboards.attention(tx, ctx.window.dayStarts.length);
      const reasons = await this.reasons(tx, ctx.window, filters);
      const apps = await this.apps(tx);
      return {
        ...this.header(ctx, period),
        apps, agents: ctx.members.filter((m) => !m.removed).map((m) => ({ id: m.id, name: m.name })),
        totals: this.totals(cur, ctx, ctx.window, filters.agentId ?? null),
        previous: this.totals(prev, ctx, ctx.previous, filters.agentId ?? null),
        daily: this.daily(cur, ctx, filters.agentId ?? null),
        now, attention, reasons,
      };
    });
  }

  agents(agent: AgentContext, period: Period, filters: Filters) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const ctx = await this.context(tx, period);
      const cur = await this.facts(tx, ctx, ctx.window, filters);
      const openNow = await this.openNow(tx);
      const tickets = await this.ticketsCreated(tx, ctx.window, filters);
      const active = new Set<string>();
      for (const c of cur) {
        c.handledBy.forEach((id) => active.add(id));
        for (const r of c.resolves) if (r.by) active.add(r.by);
      }
      const rows = ctx.members
        .filter((m) => !m.removed || active.has(m.id))
        .map((m) => ({
          id: m.id, name: m.name, role: m.role, available: m.available, removed: m.removed, openNow: openNow.get(m.id) ?? 0,
          ...this.totals(cur, ctx, ctx.window, m.id),
          ...this.session(ctx, ctx.window, m.id),
          ticketsCreated: tickets.get(m.id) ?? 0,
        }));
      // The summary cards above the table: the whole team, and the period just before for comparison.
      const prev = await this.facts(tx, ctx, ctx.previous, filters);
      const team = this.totals(cur, ctx, ctx.window, null);
      const before = this.totals(prev, ctx, ctx.previous, null);
      const current = rows.filter((r) => !r.removed);
      return {
        ...this.header(ctx, period), apps: await this.apps(tx), agents: rows,
        team: {
          resolved: team.resolved, previousResolved: before.resolved,
          firstResponseAverageSeconds: team.firstResponseAverageSeconds, firstResponses: team.firstResponses,
          averageResponseSeconds: team.averageResponseSeconds, responses: team.responses,
          signedInNow: current.filter((r) => r.signedInNow).length, members: current.length,
        },
      };
    });
  }

  agentProfile(agent: AgentContext, userId: string, period: Period, filters: Filters) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const ctx = await this.context(tx, period);
      if (agent.role === 'agent' && (agent.userId !== userId || !ctx.agentAnalyticsEnabled)) fail(403, 'forbidden');
      const member = ctx.members.find((m) => m.id === userId);
      if (!member) fail(404, 'not_found');
      const f = { ...filters, agentId: userId };
      const cur = await this.facts(tx, ctx, ctx.window, f);
      const prev = await this.facts(tx, ctx, ctx.previous, f);
      const openNow = await this.openNow(tx);
      const tickets = await this.ticketsCreated(tx, ctx.window, filters);
      const involved = cur.filter((c) => c.handledBy.has(userId) || c.firstReply?.by === userId
        || c.resolves.some((r) => r.by === userId) || c.rating?.by === userId
        || c.transfers.some((t) => t.from === userId || t.to === userId)
        || (c.assigneeId === userId && (c.firstResponseSlaOwner === userId || c.resolutionSlaOwner === userId)));
      involved.sort((a, b) => b.lastActivity - a.lastActivity);
      return {
        ...this.header(ctx, period),
        apps: await this.apps(tx),
        agent: {
          id: member.id, name: member.name, role: member.role, available: member.available, removed: member.removed, openNow: openNow.get(userId) ?? 0,
          ...this.session(ctx, ctx.window, userId), ticketsCreated: tickets.get(userId) ?? 0,
        },
        totals: this.totals(cur, ctx, ctx.window, userId),
        previous: this.totals(prev, ctx, ctx.previous, userId),
        daily: this.daily(cur, ctx, userId),
        conversationCount: involved.length,
        conversations: involved.slice(0, 300).map((c) => this.conversationRow(c, userId, ctx.window)),
      };
    });
  }

  // ------------------------------------------------------------------ period and settings

  private async context(tx: Tx, period: Period) {
    const { fromDate, toDate, timeZone } = period;
    if (toDate < fromDate) fail(400, 'bad_range');
    const days: string[] = [];
    for (let d = fromDate; d <= toDate; d = addDays(d, 1)) {
      days.push(d);
      if (days.length > MAX_DAYS) fail(400, 'range_too_long');
    }
    const from = localMidnight(fromDate, timeZone);
    const end = localMidnight(addDays(toDate, 1), timeZone);
    if (from > Date.now()) fail(400, 'range_in_future');
    const to = Math.min(end, Date.now());
    // The period just before, cut to the same elapsed time so a part-day compares fairly.
    const prevFrom = localMidnight(addDays(fromDate, -days.length), timeZone);
    const prevDays = days.map((_, i) => addDays(fromDate, i - days.length));
    const w = (await tx.query(
      'select business_hours, sla_first_response_minutes, sla_resolution_minutes, agent_analytics_enabled from workspaces')).rows[0];
    const members = (await tx.query(
      `select u.id, u.name, wm.role, wm.is_available, wm.deleted_at is not null as removed
       from workspace_members wm join users u on u.id = wm.user_id order by lower(u.name)`)).rows
      .map((r) => ({ id: r.id as string, name: r.name as string, role: r.role as string, available: r.is_available as boolean, removed: r.removed as boolean }));
    // Each Available/Away row lasts until the member's next row; time before tracking began counts as away.
    const availability = new Map<string, Array<{ at: number; available: boolean }>>();
    for (const r of (await tx.query(
      'select user_id, available, created_at from member_availability_events where created_at < $1 order by user_id, created_at, id',
      [new Date(to)])).rows) {
      (availability.get(r.user_id) ?? availability.set(r.user_id, []).get(r.user_id)!).push({ at: ms(r.created_at), available: r.available });
    }
    // Inbox connected / disconnected, for Log in and Log out.
    const presence = new Map<string, Array<{ at: number; online: boolean }>>();
    for (const r of (await tx.query(
      'select user_id, online, created_at from member_presence_events where created_at < $1 order by user_id, created_at, id',
      [new Date(to)])).rows) {
      (presence.get(r.user_id) ?? presence.set(r.user_id, []).get(r.user_id)!).push({ at: ms(r.created_at), online: r.online });
    }
    const presenceSince = (await tx.query('select min(created_at) as since from member_presence_events')).rows[0].since as string | null;
    return {
      availability, presence, presenceSince,
      timeZone, members,
      businessHours: (w.business_hours ?? null) as BusinessHours | null,
      clock: businessClock(w.business_hours),
      targets: { firstResponseSeconds: w.sla_first_response_minutes * 60, resolutionSeconds: w.sla_resolution_minutes * 60 },
      agentAnalyticsEnabled: w.agent_analytics_enabled as boolean,
      window: { from, to, dayStarts: days } as Window,
      previous: { from: prevFrom, to: prevFrom + (to - from), dayStarts: prevDays } as Window,
    };
  }

  private header(ctx: Awaited<ReturnType<AnalyticsService['context']>>, period: Period) {
    return {
      range: {
        fromDate: period.fromDate, toDate: period.toDate, timeZone: period.timeZone, days: ctx.window.dayStarts.length,
        from: new Date(ctx.window.from).toISOString(), to: new Date(ctx.window.to).toISOString(),
        previousFrom: new Date(ctx.previous.from).toISOString(), previousTo: new Date(ctx.previous.to).toISOString(),
      },
      targets: {
        firstResponseMinutes: ctx.targets.firstResponseSeconds / 60, resolutionMinutes: ctx.targets.resolutionSeconds / 60,
        businessHours: ctx.businessHours ? ctx.businessHours.timezone : null,
      },
      agentAnalyticsEnabled: ctx.agentAnalyticsEnabled,
      presenceTrackedSince: ctx.presenceSince,
      generatedAt: new Date().toISOString(),
    };
  }

  private async apps(tx: Tx) {
    return (await tx.query('select id, name from apps order by lower(name)')).rows.map((r) => ({ id: r.id, name: r.name }));
  }

  private async openNow(tx: Tx) {
    const rows = (await tx.query(
      `select assignee_id, count(*)::int as n from conversations where status = 'open' and assignee_id is not null group by assignee_id`)).rows;
    return new Map<string, number>(rows.map((r) => [r.assignee_id, r.n]));
  }

  /** Tickets each member created in the period. */
  private async ticketsCreated(tx: Tx, w: Window, filters: Filters) {
    const rows = (await tx.query(
      `select t.created_by, count(*)::int as n from tickets t
       where t.created_by is not null and t.created_at >= $1 and t.created_at < $2
         and ($3::uuid is null or exists (select 1 from conversations c where c.id = t.conversation_id and c.app_id = $3))
       group by t.created_by`, [new Date(w.from), new Date(w.to), filters.appId ?? null])).rows;
    return new Map<string, number>(rows.map((r) => [r.created_by, r.n]));
  }

  /**
   * First log in and last log out touching the period, and the time spent Away
   * while signed in. A session that began before the period shows its real start;
   * one still going has no log out yet.
   */
  private session(ctx: Awaited<ReturnType<AnalyticsService['context']>>, w: Window, userId: string) {
    const now = Date.now();
    const sessions: Array<[number, number | null]> = [];
    for (const e of ctx.presence.get(userId) ?? []) {
      const open = sessions[sessions.length - 1];
      if (e.online && (!open || open[1] !== null)) sessions.push([e.at, null]);
      else if (!e.online && open && open[1] === null) open[1] = e.at;
    }
    const touching = sessions.filter(([a, b]) => a < w.to && (b ?? now) > w.from);
    const switches = (ctx.availability.get(userId) ?? []).map((r, i, all) => [r.at, all[i + 1]?.at ?? now, r.available] as const);
    // Away and Available both count only time with the inbox open, inside the period.
    let awaySeconds = 0, availableSeconds = 0;
    for (const [a, b] of touching) {
      const s0 = Math.max(a, w.from), s1 = Math.min(b ?? now, w.to);
      for (const [x, y, available] of switches) {
        const overlap = Math.max(0, Math.min(s1, y) - Math.max(s0, x));
        if (available) availableSeconds += overlap; else awaySeconds += overlap;
      }
    }
    const last = touching[touching.length - 1];
    return {
      loggedInAt: touching.length ? new Date(touching[0][0]).toISOString() : null,
      loggedOutAt: last && last[1] !== null ? new Date(last[1]).toISOString() : null,
      signedInNow: !!last && last[1] === null,
      awaySeconds: touching.length ? Math.round(awaySeconds / 1000) : null,
      availableSignedInSeconds: touching.length ? Math.round(availableSeconds / 1000) : null,
    };
  }

  private async reasons(tx: Tx, w: Window, filters: Filters) {
    return (await tx.query(
      `select r.name, r.archived_at is not null as archived, count(*)::int as count
       from conversations c join contact_reasons r on r.id = c.contact_reason_id
       where c.resolved_at >= $1 and c.resolved_at < $2 and ($3::uuid is null or c.app_id = $3)
       group by r.id order by count desc, lower(r.name) limit 12`,
      [new Date(w.from), new Date(w.to), filters.appId ?? null])).rows;
  }

  // ------------------------------------------------------------------ facts per conversation

  private async facts(tx: Tx, ctx: Awaited<ReturnType<AnalyticsService['context']>>, w: Window, filters: Filters): Promise<ConvFacts[]> {
    const from = new Date(w.from), to = new Date(w.to);
    const convs = (await tx.query(
      `select c.id, c.status, c.assignee_id, c.created_at, a.name as app_name, cu.name, cu.kind
       from conversations c join apps a on a.id = c.app_id join customers cu on cu.id = c.customer_id
       where c.created_at < $2 and ($3::uuid is null or c.app_id = $3) and (
         c.created_at >= $1
         or c.id in (select conversation_id from messages where created_at >= $1 and created_at < $2)
         or c.id in (select conversation_id from conversation_events where created_at >= $1 and created_at < $2)
         or c.id in (select conversation_id from csat_responses where created_at >= $1 and created_at < $2))`,
      [from, to, filters.appId ?? null])).rows;
    if (!convs.length) return [];
    const ids = convs.map((c) => c.id);
    const messages = await tx.query(
        `select conversation_id, sender_type, sender_user_id, created_at from messages
         where conversation_id = any($1::uuid[]) and created_at < $2 and not is_internal and deleted_at is null
           and sender_type in ('customer', 'agent')
         order by created_at, id`, [ids, to]);
    const events = await tx.query(
        `select conversation_id, kind, actor_user_id, from_status, to_status, data, created_at from conversation_events
         where conversation_id = any($1::uuid[]) and kind in ('status', 'assigned') order by created_at, id`, [ids]);
    const ratings = await tx.query(
        `select conversation_id, assignee_id, rating, created_at from csat_responses
         where conversation_id = any($1::uuid[]) and created_at >= $2 and created_at < $3`, [ids, from, to]);
    const group = <T extends { conversation_id: string }>(rows: T[]) => {
      const m = new Map<string, T[]>();
      for (const r of rows) (m.get(r.conversation_id) ?? m.set(r.conversation_id, []).get(r.conversation_id)!).push(r);
      return m;
    };
    const msgsBy = group(messages.rows), eventsBy = group(events.rows), ratingBy = group(ratings.rows);
    const inRange = (t: number) => t >= w.from && t < w.to;
    const { clock, targets } = ctx;

    return convs.map((c): ConvFacts => {
      const createdAt = ms(c.created_at);
      const evs = (eventsBy.get(c.id) ?? []).map((e) => ({ ...e, at: ms(e.created_at) }));
      const assigns = evs.filter((e) => e.kind === 'assigned');
      const assigneeAt = (t: number): string | null => {
        let who: string | null = null;
        for (const e of assigns) { if (e.at > t) break; who = e.data?.assigneeId ?? null; }
        return who;
      };
      const f: ConvFacts = {
        id: c.id, appName: c.app_name, customer: customerLabel(c.name, c.kind), status: c.status, assigneeId: c.assignee_id,
        createdAt, lastActivity: createdAt, createdInRange: inRange(createdAt),
        firstReply: null, firstResponseSla: null, firstResponseSlaOwner: null, replies: [], handledBy: new Set(), repliesBy: new Map(),
        resolution: null, resolutionSla: null, resolutionSlaOwner: null, resolves: [], transfers: [], rating: null,
      };

      // Replies: the first one is timed from the start of the conversation; each later
      // one from the earliest customer message it answers.
      let waitingSince: number | null = null;
      for (const m of msgsBy.get(c.id) ?? []) {
        const at = ms(m.created_at);
        if (inRange(at)) f.lastActivity = Math.max(f.lastActivity, at);
        if (m.sender_type === 'customer') { if (waitingSince === null) waitingSince = at; continue; }
        const by = m.sender_user_id as string;
        if (!f.firstReply) f.firstReply = { at, by, seconds: clock(createdAt, at) };
        else if (waitingSince !== null && inRange(at)) f.replies.push({ at, by, seconds: clock(waitingSince, at) });
        waitingSince = null;
        if (inRange(at)) { f.handledBy.add(by); f.repliesBy.set(by, (f.repliesBy.get(by) ?? 0) + 1); }
      }

      // Resolutions, reopenings and transfers.
      const statuses = evs.filter((e) => e.kind === 'status');
      for (const e of statuses) {
        if (e.to_status !== 'resolved' || !inRange(e.at)) continue;
        f.lastActivity = Math.max(f.lastActivity, e.at);
        const reopened = statuses.some((x) => x.at > e.at && x.from_status === 'resolved' && x.to_status === 'open');
        f.resolves.push({ at: e.at, by: e.actor_user_id ?? assigneeAt(e.at), reopened });
      }
      const last = f.resolves[f.resolves.length - 1];
      if (last) {
        f.resolution = { at: last.at, by: last.by, seconds: clock(createdAt, last.at) };
        f.resolutionSla = f.resolution.seconds <= targets.resolutionSeconds ? 'met' : 'breached';
        f.resolutionSlaOwner = last.by;
      }
      for (const e of assigns) {
        const prev = e.data?.previousAssigneeId, next = e.data?.assigneeId;
        if (prev && next && prev !== next && inRange(e.at)) {
          f.transfers.push({ at: e.at, from: prev, to: next });
          f.lastActivity = Math.max(f.lastActivity, e.at);
        }
      }

      // Service levels, judged for conversations that started in the period.
      if (f.createdInRange) {
        const endOfLook = w.to;
        const resolvedBefore = statuses.find((e) => e.to_status === 'resolved' && e.at < endOfLook);
        if (f.firstReply && f.firstReply.at < endOfLook) {
          f.firstResponseSla = f.firstReply.seconds <= targets.firstResponseSeconds ? 'met' : 'breached';
          f.firstResponseSlaOwner = f.firstReply.by;
        } else if (!resolvedBefore && clock(createdAt, endOfLook) > targets.firstResponseSeconds) {
          f.firstResponseSla = 'breached';
          f.firstResponseSlaOwner = assigneeAt(endOfLook);
        }
        const stillOpen = !statuses.some((e) => e.to_status === 'resolved' && e.at < endOfLook
          && !statuses.some((x) => x.at > e.at && x.at < endOfLook && x.to_status === 'open'));
        if (!f.resolution && stillOpen && clock(createdAt, endOfLook) > targets.resolutionSeconds) {
          f.resolutionSla = 'breached';
          f.resolutionSlaOwner = assigneeAt(endOfLook);
        }
      }

      const r = (ratingBy.get(c.id) ?? [])[0];
      if (r) {
        f.rating = { rating: r.rating, by: r.assignee_id, at: ms(r.created_at) };
        f.lastActivity = Math.max(f.lastActivity, f.rating.at);
      }
      return f;
    });
  }

  // ------------------------------------------------------------------ figures from facts

  /** Figures for the whole team (agentId null) or one person. */
  private totals(facts: ConvFacts[], ctx: Awaited<ReturnType<AnalyticsService['context']>>, w: Window, agentId: string | null) {
    const mine = (who: string | null | undefined) => agentId === null || who === agentId;
    let handled = 0, newConversations = 0, resolved = 0, resolves = 0, reopened = 0, transfersIn = 0, transfersOut = 0, transfers = 0;
    const first: number[] = [], next: number[] = [], resolution: number[] = [], ratings: number[] = [];
    const sla = { firstResponse: { met: 0, measured: 0 }, resolution: { met: 0, measured: 0 } };
    for (const c of facts) {
      if (c.createdInRange) newConversations++;
      if (agentId === null ? c.handledBy.size > 0 : c.handledBy.has(agentId)) handled++;
      if (c.firstReply && c.createdInRange && mine(c.firstReply.by)) first.push(c.firstReply.seconds);
      for (const r of c.replies) if (mine(r.by)) next.push(r.seconds);
      if (c.resolution && mine(c.resolution.by)) { resolved++; resolution.push(c.resolution.seconds); }
      for (const r of c.resolves) if (mine(r.by)) { resolves++; if (r.reopened) reopened++; }
      for (const t of c.transfers) {
        transfers++;
        if (t.to === agentId) transfersIn++;
        if (t.from === agentId) transfersOut++;
      }
      if (c.firstResponseSla && mine(c.firstResponseSlaOwner)) {
        sla.firstResponse.measured++;
        if (c.firstResponseSla === 'met') sla.firstResponse.met++;
      }
      if (c.resolutionSla && mine(c.resolutionSlaOwner)) {
        sla.resolution.measured++;
        if (c.resolutionSla === 'met') sla.resolution.met++;
      }
      if (c.rating && mine(c.rating.by)) ratings.push(c.rating.rating);
    }
    const mean = (xs: number[]) => (xs.length ? Math.round(xs.reduce((x, y) => x + y, 0) / xs.length) : null);
    const met = sla.firstResponse.met + sla.resolution.met, measured = sla.firstResponse.measured + sla.resolution.measured;
    return {
      newConversations, handled, resolved,
      firstResponseSeconds: median(first), firstResponses: first.length, firstResponseAverageSeconds: mean(first),
      averageResponseSeconds: mean([...first, ...next]), responses: first.length + next.length,
      nextResponseSeconds: median(next), nextResponses: next.length,
      resolutionSeconds: median(resolution),
      sla: { percent: percent(met, measured), met, measured, firstResponse: sla.firstResponse, resolution: sla.resolution },
      csat: {
        count: ratings.length,
        average: ratings.length ? Math.round((ratings.reduce((a, b) => a + b, 0) / ratings.length) * 100) / 100 : null,
        satisfiedPercent: percent(ratings.filter((r) => r >= 4).length, ratings.length),
      },
      reopened, resolves, reopenRate: percent(reopened, resolves),
      transfers: agentId === null ? transfers : transfersIn + transfersOut, transfersIn, transfersOut,
      availableSeconds: this.available(ctx, w, agentId),
    };
  }

  private daily(facts: ConvFacts[], ctx: Awaited<ReturnType<AnalyticsService['context']>>, agentId: string | null) {
    const mine = (who: string | null | undefined) => agentId === null || who === agentId;
    const day = (t: number) => localDate(t, ctx.timeZone);
    const rows = new Map(ctx.window.dayStarts.map((d) => [d, {
      date: d, newConversations: 0, handled: 0, resolved: 0, first: [] as number[], met: 0, measured: 0, ratings: [] as number[],
    }]));
    for (const c of facts) {
      const created = rows.get(day(c.createdAt));
      if (created && c.createdInRange && (agentId === null || c.firstReply?.by === agentId || c.assigneeId === agentId)) created.newConversations++;
      if (created && c.firstReply && c.createdInRange && mine(c.firstReply.by)) created.first.push(c.firstReply.seconds);
      if (created && c.firstResponseSla && mine(c.firstResponseSlaOwner)) { created.measured++; if (c.firstResponseSla === 'met') created.met++; }
      if (c.resolution && mine(c.resolution.by)) {
        const r = rows.get(day(c.resolution.at));
        if (r) { r.resolved++; if (c.resolutionSla) { r.measured++; if (c.resolutionSla === 'met') r.met++; } }
      }
      const days = new Set<string>();
      if (agentId === null ? c.handledBy.size : c.handledBy.has(agentId)) {
        // A conversation counts once on each day someone (or this person) replied in it.
        if (c.firstReply && (agentId === null || c.firstReply.by === agentId) && c.createdInRange) days.add(day(c.firstReply.at));
        for (const r of c.replies) if (mine(r.by)) days.add(day(r.at));
        if (!days.size) days.add(day(c.lastActivity));
      }
      for (const d of days) { const r = rows.get(d); if (r) r.handled++; }
      if (c.rating && mine(c.rating.by)) { const r = rows.get(day(c.rating.at)); if (r) r.ratings.push(c.rating.rating); }
    }
    return [...rows.values()].map((r) => ({
      date: r.date, newConversations: r.newConversations, handled: r.handled, resolved: r.resolved,
      firstResponseSeconds: median(r.first), slaPercent: percent(r.met, r.measured), slaMeasured: r.measured,
      csatAverage: r.ratings.length ? Math.round((r.ratings.reduce((a, b) => a + b, 0) / r.ratings.length) * 100) / 100 : null,
      csatCount: r.ratings.length,
    }));
  }

  private conversationRow(c: ConvFacts, userId: string, w: Window) {
    const slas = [c.firstResponseSla, c.resolutionSla].filter(Boolean);
    return {
      id: c.id, customer: c.customer, app: c.appName, status: c.status, createdAt: new Date(c.createdAt).toISOString(),
      lastActivity: new Date(c.lastActivity).toISOString(), startedInPeriod: c.createdAt >= w.from,
      firstResponseSeconds: c.firstReply?.seconds ?? null, firstResponseByThem: c.firstReply?.by === userId,
      replies: c.repliesBy.get(userId) ?? 0,
      resolutionSeconds: c.resolution?.seconds ?? null, resolvedByThem: c.resolution?.by === userId,
      sla: slas.includes('breached') ? 'breached' : slas.length ? 'met' : null,
      rating: c.rating?.rating ?? null, reopened: c.resolves.some((r) => r.reopened && r.by === userId),
      transfers: c.transfers.filter((t) => t.from === userId || t.to === userId).length,
      assignedToThem: c.assigneeId === userId,
    };
  }

  // ------------------------------------------------------------------ availability

  private available(ctx: Awaited<ReturnType<AnalyticsService['context']>>, w: Window, agentId: string | null): number {
    let total = 0;
    for (const [user, rows] of ctx.availability) {
      if (agentId !== null && user !== agentId) continue;
      for (let i = 0; i < rows.length; i++) {
        if (!rows[i].available) continue;
        const start = Math.max(rows[i].at, w.from), end = Math.min(rows[i + 1]?.at ?? Date.now(), w.to);
        if (end > start) total += end - start;
      }
    }
    return Math.round(total / 1000);
  }
}
