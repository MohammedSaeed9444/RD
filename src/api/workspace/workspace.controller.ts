import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Agent, AgentContext, AgentGuard, requireRole } from '../auth/agent-token';
import { clientIp, parse, uuid } from '../common/http';
import { businessHoursSchema } from './business-hours';
import { AnalyticsService } from './analytics.service';
import { DashboardService } from './dashboard.service';
import { WorkspaceService } from './workspace.service';

/** An IANA time zone such as "Asia/Baghdad"; "today" starts at midnight there. */
const timeZone = z.string().max(64).default('UTC').refine((tz) => {
  try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; }
}, 'unknown time zone');

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD').refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'not a date');

/** ?from=YYYY-MM-DD&to=YYYY-MM-DD&tz=Area/City&agent=<id>&app=<id>; dates are whole local days, both included. */
function analyticsQuery(q: Record<string, unknown>) {
  const v = parse(z.object({
    from: day, to: day, tz: timeZone, agent: uuid.optional(), app: uuid.optional(),
  }), q);
  return { period: { fromDate: v.from, toDate: v.to, timeZone: v.tz }, filters: { agentId: v.agent ?? null, appId: v.app ?? null } };
}

const shortcut = z.string().regex(/^[a-z0-9_-]{1,32}$/, 'lowercase letters, digits, - and _ only');

@Controller('v1')
@UseGuards(AgentGuard)
export class WorkspaceController {
  constructor(private ws: WorkspaceService, private dashboards: DashboardService, private analytics: AnalyticsService) {}

  @Get('workspace')
  get(@Agent() agent: AgentContext) {
    return this.ws.get(agent);
  }

  @Patch('workspace')
  update(@Agent() agent: AgentContext, @Body() body: unknown, @Req() req: Request) {
    requireRole(agent, 'admin');
    return this.ws.update(agent, parse(z.object({
      name: z.string().trim().min(1).max(200).optional(),
      businessHours: businessHoursSchema.nullable().optional(),
      awayMessage: z.string().trim().min(1).max(1000).optional(),
      greeting: z.string().trim().min(1).max(500).optional(),
      csatEnabled: z.boolean().optional(),
      autoAssign: z.boolean().optional(),
      maxOpenPerAgent: z.number().int().min(1).max(100).nullable().optional(),
      slaFirstResponseMinutes: z.number().int().min(1).max(10080).optional(),
      slaResolutionMinutes: z.number().int().min(1).max(43200).optional(),
      agentAnalyticsEnabled: z.boolean().optional(),
    }), body), clientIp(req));
  }

  // Saved replies
  @Get('canned-responses')
  replies(@Agent() agent: AgentContext) {
    return this.ws.listReplies(agent);
  }

  @Post('canned-responses')
  createReply(@Agent() agent: AgentContext, @Body() body: unknown) {
    return this.ws.createReply(agent, parse(z.object({
      title: z.string().trim().min(1).max(200), shortcut, body: z.string().trim().min(1).max(10_000),
    }), body));
  }

  @Patch('canned-responses/:id')
  updateReply(@Agent() agent: AgentContext, @Param('id') id: string, @Body() body: unknown) {
    return this.ws.updateReply(agent, parse(uuid, id), parse(z.object({
      title: z.string().trim().min(1).max(200).optional(), shortcut: shortcut.optional(), body: z.string().trim().min(1).max(10_000).optional(),
    }), body));
  }

  @Delete('canned-responses/:id')
  deleteReply(@Agent() agent: AgentContext, @Param('id') id: string) {
    return this.ws.deleteReply(agent, parse(uuid, id));
  }

  // Labels
  @Get('labels')
  labels(@Agent() agent: AgentContext) {
    return this.ws.listLabels(agent);
  }

  @Post('labels')
  createLabel(@Agent() agent: AgentContext, @Body() body: unknown) {
    requireRole(agent, 'admin');
    return this.ws.createLabel(agent, parse(z.object({
      name: z.string().trim().min(1).max(50),
      color: z.enum(['gray', 'blue', 'green', 'yellow', 'orange', 'red', 'purple']).default('gray'),
    }), body));
  }

  @Delete('labels/:id')
  deleteLabel(@Agent() agent: AgentContext, @Param('id') id: string) {
    requireRole(agent, 'admin');
    return this.ws.deleteLabel(agent, parse(uuid, id));
  }

  @Put('conversations/:id/labels/:labelId')
  @HttpCode(200)
  addLabel(@Agent() agent: AgentContext, @Param('id') id: string, @Param('labelId') labelId: string) {
    return this.ws.setConversationLabel(agent, parse(uuid, id), parse(uuid, labelId), true);
  }

  @Delete('conversations/:id/labels/:labelId')
  removeLabel(@Agent() agent: AgentContext, @Param('id') id: string, @Param('labelId') labelId: string) {
    return this.ws.setConversationLabel(agent, parse(uuid, id), parse(uuid, labelId), false);
  }

  // Contact reasons: everyone reads the list (to resolve); admins change it.
  @Get('contact-reasons')
  reasons(@Agent() agent: AgentContext) {
    return this.ws.listReasons(agent);
  }

  @Post('contact-reasons')
  createReason(@Agent() agent: AgentContext, @Body() body: unknown) {
    requireRole(agent, 'admin');
    return this.ws.createReason(agent, parse(z.object({ name: z.string().trim().min(1).max(100) }), body).name);
  }

  @Patch('contact-reasons/:id')
  renameReason(@Agent() agent: AgentContext, @Param('id') id: string, @Body() body: unknown) {
    requireRole(agent, 'admin');
    return this.ws.renameReason(agent, parse(uuid, id), parse(z.object({ name: z.string().trim().min(1).max(100) }), body).name);
  }

  @Delete('contact-reasons/:id')
  archiveReason(@Agent() agent: AgentContext, @Param('id') id: string) {
    requireRole(agent, 'admin');
    return this.ws.archiveReason(agent, parse(uuid, id));
  }

  // Team leader's dashboard
  @Get('reports/dashboard')
  dashboard(@Agent() agent: AgentContext, @Query('days') days?: string, @Query('tz') tz?: string) {
    requireRole(agent, 'admin');
    return this.dashboards.dashboard(agent,
      parse(z.coerce.number().int().refine((d) => [1, 7, 30].includes(d), 'use 1, 7 or 30').default(7), days),
      parse(timeZone, tz));
  }

  // Performance analytics. Owners and admins see everyone; an agent sees only
  // their own profile, and only when the workspace has turned that on.
  @Get('analytics/overview')
  analyticsOverview(@Agent() agent: AgentContext, @Query() q: Record<string, unknown>) {
    requireRole(agent, 'admin');
    const { period, filters } = analyticsQuery(q);
    return this.analytics.overview(agent, period, filters);
  }

  @Get('analytics/agents')
  analyticsAgents(@Agent() agent: AgentContext, @Query() q: Record<string, unknown>) {
    requireRole(agent, 'admin');
    const { period, filters } = analyticsQuery(q);
    return this.analytics.agents(agent, period, filters);
  }

  @Get('analytics/agents/:id')
  analyticsAgent(@Agent() agent: AgentContext, @Param('id') id: string, @Query() q: Record<string, unknown>) {
    const { period, filters } = analyticsQuery(q);
    return this.analytics.agentProfile(agent, parse(uuid, id), period, filters);
  }

  // Satisfaction report
  @Get('reports/csat')
  csat(@Agent() agent: AgentContext, @Query('days') days?: string) {
    return this.ws.csatSummary(agent, parse(z.coerce.number().int().min(1).max(365).default(30), days));
  }
}
