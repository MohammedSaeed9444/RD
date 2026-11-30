import { Body, Controller, Delete, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Agent, AgentContext, AgentGuard, requireRole } from '../auth/agent-token';
import { clientIp, parse, uuid } from '../common/http';
import { AppsService } from './apps.service';

// A host, optionally with a port or a leading wildcard: example.com, *.example.com, localhost:4000
const domain = z.string().regex(/^(\*\.)?[a-z0-9.-]+(:\d{1,5})?$/i, 'must be a host such as example.com or *.example.com');

@Controller('v1/apps')
@UseGuards(AgentGuard)
export class AppsController {
  constructor(private apps: AppsService) {}

  @Get()
  list(@Agent() agent: AgentContext) {
    return this.apps.list(agent);
  }

  @Post()
  create(@Agent() agent: AgentContext, @Body() body: unknown, @Req() req: Request) {
    requireRole(agent, 'admin');
    const input = parse(z.object({
      name: z.string().min(1).max(200),
      platform: z.enum(['web', 'ios', 'android']).default('web'),
      allowedDomains: z.array(domain).max(50).default([]),
      requireIdentity: z.boolean().default(false),
    }), body);
    return this.apps.create(agent, input, clientIp(req));
  }

  @Patch(':id')
  update(@Agent() agent: AgentContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    requireRole(agent, 'admin');
    const patch = parse(z.object({
      name: z.string().min(1).max(200).optional(),
      allowedDomains: z.array(domain).max(50).optional(),
      requireIdentity: z.boolean().optional(),
    }), body);
    return this.apps.update(agent, parse(uuid, id), patch, clientIp(req));
  }

  @Post(':id/keys')
  createKey(@Agent() agent: AgentContext, @Param('id') id: string, @Req() req: Request) {
    requireRole(agent, 'admin');
    return this.apps.createKey(agent, parse(uuid, id), clientIp(req));
  }

  @Delete(':id/keys/:kid')
  revokeKey(@Agent() agent: AgentContext, @Param('id') id: string, @Param('kid') kid: string, @Req() req: Request) {
    requireRole(agent, 'admin');
    return this.apps.revokeKey(agent, parse(uuid, id), kid, clientIp(req));
  }
}
