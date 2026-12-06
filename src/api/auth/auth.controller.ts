import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { clientIp, parse, uuid } from '../common/http';
import { Agent, AgentContext, AgentGuard, requireRole } from './agent-token';
import { AuthService } from './auth.service';

const password = z.string().min(10).max(200);

@Controller('v1')
export class AuthController {
  constructor(private auth: AuthService) {}

  @Post('auth/signup')
  signup(@Body() body: unknown, @Req() req: Request) {
    const input = parse(z.object({
      email: z.string().email().max(320),
      name: z.string().min(1).max(200),
      password,
      workspaceName: z.string().min(1).max(200),
    }), body);
    return this.auth.signup(input, clientIp(req));
  }

  @Post('auth/login')
  @HttpCode(200)
  login(@Body() body: unknown) {
    return this.auth.login(parse(z.object({ email: z.string().email(), password: z.string(), workspaceId: uuid.optional() }), body));
  }

  @Post('auth/switch-workspace')
  @HttpCode(200)
  @UseGuards(AgentGuard)
  switchWorkspace(@Agent() agent: AgentContext, @Body() body: unknown) {
    return this.auth.switchWorkspace(agent, parse(z.object({ workspaceId: uuid }), body).workspaceId);
  }

  @Get('me/workspaces')
  @UseGuards(AgentGuard)
  myWorkspaces(@Agent() agent: AgentContext) {
    return this.auth.myWorkspaces(agent);
  }

  @Post('auth/verify-email')
  @HttpCode(200)
  verify(@Body() body: unknown) {
    return this.auth.verifyEmail(parse(z.object({ token: z.string() }), body).token);
  }

  @Post('auth/accept-invite')
  @HttpCode(200)
  accept(@Body() body: unknown, @Req() req: Request) {
    return this.auth.acceptInvite(parse(z.object({ token: z.string(), name: z.string().min(1).max(200), password }), body), clientIp(req));
  }

  @Post('invitations')
  @UseGuards(AgentGuard)
  invite(@Agent() agent: AgentContext, @Body() body: unknown, @Req() req: Request) {
    requireRole(agent, 'admin');
    return this.auth.invite(agent, parse(z.object({ email: z.string().email(), role: z.enum(['admin', 'agent']) }), body), clientIp(req));
  }

  @Get('members')
  @UseGuards(AgentGuard)
  members(@Agent() agent: AgentContext) {
    return this.auth.members(agent);
  }

  @Delete('members/:userId')
  @UseGuards(AgentGuard)
  remove(@Agent() agent: AgentContext, @Param('userId') userId: string, @Req() req: Request) {
    requireRole(agent, 'admin');
    return this.auth.removeMember(agent, parse(uuid, userId), clientIp(req));
  }

  @Patch('members/:userId')
  @UseGuards(AgentGuard)
  changeRole(@Agent() agent: AgentContext, @Param('userId') userId: string, @Body() body: unknown, @Req() req: Request) {
    requireRole(agent, 'owner');
    const { role } = parse(z.object({ role: z.enum(['admin', 'agent']) }), body);
    return this.auth.changeRole(agent, parse(uuid, userId), role, clientIp(req));
  }

  @Get('me')
  @UseGuards(AgentGuard)
  me(@Agent() agent: AgentContext) {
    return agent;
  }

  @Post('me/availability')
  @HttpCode(200)
  @UseGuards(AgentGuard)
  availability(@Agent() agent: AgentContext, @Body() body: unknown) {
    return this.auth.setAvailability(agent, parse(z.object({ available: z.boolean() }), body).available);
  }
}
