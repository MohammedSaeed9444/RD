import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { clientIp, parse, uuid } from '../common/http';
import { Operator, PlatformAdmin, PlatformGuard } from './platform-token';
import { PlatformService } from './platform.service';

const teamRole = z.enum(['admin', 'agent']);

@Controller('v1/platform')
export class PlatformController {
  constructor(private platform: PlatformService) {}

  @Post('login')
  @HttpCode(200)
  login(@Body() body: unknown, @Req() req: Request) {
    return this.platform.login(parse(z.object({ email: z.string().email().max(320), password: z.string().max(200) }), body), clientIp(req));
  }

  @Get('me')
  @UseGuards(PlatformGuard)
  me(@Operator() op: PlatformAdmin) {
    return op;
  }

  @Get('accounts')
  @UseGuards(PlatformGuard)
  accounts() {
    return this.platform.accounts();
  }

  @Delete('accounts/:userId')
  @UseGuards(PlatformGuard)
  deleteAccount(@Operator() op: PlatformAdmin, @Param('userId') userId: string, @Req() req: Request) {
    return this.platform.deleteAccount(op, parse(uuid, userId), clientIp(req));
  }

  @Get('workspaces')
  @UseGuards(PlatformGuard)
  workspaces() {
    return this.platform.workspaces();
  }

  @Post('workspaces')
  @UseGuards(PlatformGuard)
  createWorkspace(@Operator() op: PlatformAdmin, @Body() body: unknown, @Req() req: Request) {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(200) }), body);
    return this.platform.createWorkspace(op, name, clientIp(req));
  }

  @Patch('workspaces/:id')
  @UseGuards(PlatformGuard)
  renameWorkspace(@Operator() op: PlatformAdmin, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const { name } = parse(z.object({ name: z.string().trim().min(1).max(200) }), body);
    return this.platform.renameWorkspace(op, parse(uuid, id), name, clientIp(req));
  }

  @Get('workspaces/:id/team')
  @UseGuards(PlatformGuard)
  team(@Param('id') id: string) {
    return this.platform.team(parse(uuid, id));
  }

  @Get('workspaces/:id/activity')
  @UseGuards(PlatformGuard)
  activity(@Param('id') id: string) {
    return this.platform.activity(parse(uuid, id));
  }

  @Post('workspaces/:id/invitations')
  @UseGuards(PlatformGuard)
  invite(@Operator() op: PlatformAdmin, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const input = parse(z.object({ email: z.string().trim().email().max(320), role: teamRole }), body);
    return this.platform.invite(op, parse(uuid, id), input, clientIp(req));
  }

  @Delete('workspaces/:id/invitations/:invitationId')
  @UseGuards(PlatformGuard)
  revokeInvitation(@Operator() op: PlatformAdmin, @Param('id') id: string, @Param('invitationId') invitationId: string, @Req() req: Request) {
    return this.platform.revokeInvitation(op, parse(uuid, id), parse(uuid, invitationId), clientIp(req));
  }

  @Patch('workspaces/:id/members/:userId')
  @UseGuards(PlatformGuard)
  changeRole(@Operator() op: PlatformAdmin, @Param('id') id: string, @Param('userId') userId: string, @Body() body: unknown, @Req() req: Request) {
    const { role } = parse(z.object({ role: teamRole }), body);
    return this.platform.changeRole(op, parse(uuid, id), parse(uuid, userId), role, clientIp(req));
  }

  @Delete('workspaces/:id/members/:userId')
  @UseGuards(PlatformGuard)
  remove(@Operator() op: PlatformAdmin, @Param('id') id: string, @Param('userId') userId: string, @Req() req: Request) {
    return this.platform.removeMember(op, parse(uuid, id), parse(uuid, userId), clientIp(req));
  }
}
