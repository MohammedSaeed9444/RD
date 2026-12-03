import { Body, Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { Agent, AgentContext, AgentGuard } from '../auth/agent-token';
import { parse, uuid } from '../common/http';
import { ConversationsService } from './conversations.service';

@Controller('v1/conversations')
@UseGuards(AgentGuard)
export class ConversationsController {
  constructor(private conversations: ConversationsService) {}

  @Get()
  list(@Agent() agent: AgentContext, @Query() query: unknown) {
    const filter = parse(z.object({
      status: z.enum(['open', 'pending', 'resolved', 'closed']).optional(),
      assignee: z.enum(['me', 'unassigned']).optional(),
      q: z.string().max(200).optional(),
      label: uuid.optional(),
      app: uuid.optional(),
      sort: z.enum(['recent', 'waiting']).optional(),
    }), query);
    return this.conversations.listForAgent(agent, filter);
  }

  // Declared before ':id' so "counts" is not read as a conversation ID.
  @Get('counts')
  counts(@Agent() agent: AgentContext) {
    return this.conversations.counts(agent);
  }

  @Get(':id')
  get(@Agent() agent: AgentContext, @Param('id') id: string) {
    return this.conversations.getForAgent(agent, parse(uuid, id));
  }

  @Post(':id/messages')
  reply(@Agent() agent: AgentContext, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(z.object({
      body: z.string().trim().min(1).max(10_000),
      isInternal: z.boolean().default(false),
      clientMessageId: z.string().min(8).max(100).optional(),
    }), body);
    return this.conversations.replyByAgent(agent, parse(uuid, id), input);
  }

  @Post(':id/status')
  @HttpCode(200)
  status(@Agent() agent: AgentContext, @Param('id') id: string, @Body() body: unknown) {
    // Agents cannot close: closing happens only through the reopen-window timer.
    const { to, reasonId } = parse(z.object({ to: z.enum(['open', 'pending', 'resolved']), reasonId: uuid.optional() }), body);
    return this.conversations.changeStatus(agent, parse(uuid, id), to, reasonId);
  }

  @Post(':id/assign')
  @HttpCode(200)
  assign(@Agent() agent: AgentContext, @Param('id') id: string, @Body() body: unknown) {
    const { userId } = parse(z.object({ userId: uuid.nullable() }), body);
    return this.conversations.assign(agent, parse(uuid, id), userId);
  }
}
