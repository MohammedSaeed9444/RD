import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { Agent, AgentContext, AgentGuard } from '../auth/agent-token';
import { parse, uuid } from '../common/http';
import { TicketsService } from './tickets.service';

const priority = z.enum(['low', 'normal', 'high', 'urgent']);
const shortText = z.string().trim().max(100).optional();

@Controller('v1')
@UseGuards(AgentGuard)
export class TicketsController {
  constructor(private tickets: TicketsService) {}

  @Post('tickets')
  create(@Agent() agent: AgentContext, @Body() body: unknown) {
    return this.tickets.create(agent, parse(z.object({
      conversationId: uuid.optional(),
      title: z.string().trim().min(1).max(300).optional(),
      description: z.string().max(20_000).optional(),
      priority: priority.default('normal'),
      assigneeId: uuid.optional(),
      status: z.enum(['open', 'in_progress', 'pending', 'resolved']).optional(),
      contactReasonId: uuid.optional(),
      userType: z.enum(['driver', 'customer']).optional(),
      city: z.enum(['Baghdad', 'Basra', 'Mosul']).optional(),
      rideId: shortText,
      customerRef: shortText,
      driverRef: shortText,
    }), body));
  }

  @Get('tickets')
  list(@Agent() agent: AgentContext, @Query() query: unknown) {
    return this.tickets.list(agent, parse(z.object({
      status: z.enum(['open', 'in_progress', 'pending', 'resolved', 'closed']).optional(),
      assignee: z.enum(['me']).optional(),
      q: z.string().max(200).optional(),
    }), query));
  }

  @Get('tickets/:id')
  get(@Agent() agent: AgentContext, @Param('id') id: string) {
    return this.tickets.get(agent, parse(uuid, id));
  }

  @Patch('tickets/:id')
  update(@Agent() agent: AgentContext, @Param('id') id: string, @Body() body: unknown) {
    return this.tickets.update(agent, parse(uuid, id), parse(z.object({
      title: z.string().trim().min(1).max(300).optional(),
      description: z.string().max(20_000).optional(),
      priority: priority.optional(),
      assigneeId: uuid.nullable().optional(),
    }), body));
  }

  @Post('tickets/:id/status')
  @HttpCode(200)
  status(@Agent() agent: AgentContext, @Param('id') id: string, @Body() body: unknown) {
    // Agents cannot close tickets: the ticket-close timer does that.
    const { to } = parse(z.object({ to: z.enum(['open', 'in_progress', 'pending', 'resolved']) }), body);
    return this.tickets.changeStatus(agent, parse(uuid, id), to);
  }

  @Post('tickets/:id/notify-customer')
  notify(@Agent() agent: AgentContext, @Param('id') id: string, @Body() body: unknown) {
    const input = parse(z.object({ body: z.string().trim().min(1).max(10_000) }), body);
    return this.tickets.notifyCustomer(agent, parse(uuid, id), input.body);
  }
}
