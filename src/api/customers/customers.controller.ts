import { Body, Controller, Get, Param, Patch, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { Agent, AgentContext, AgentGuard } from '../auth/agent-token';
import { AuditService } from '../common/audit.service';
import { clientIp, fail, parse, uuid } from '../common/http';
import { Db } from '../db/db.service';

const toCustomer = (c: any) => ({
  id: c.id, kind: c.kind, externalId: c.external_id, name: c.name, email: c.email,
  attributes: c.attributes, lastSeenAt: c.last_seen_at, createdAt: c.created_at,
});

/** Contact details agents see and edit beside a conversation. */
@Controller('v1/customers')
@UseGuards(AgentGuard)
export class CustomersController {
  constructor(private db: Db, private audit: AuditService) {}

  @Get(':id')
  get(@Agent() agent: AgentContext, @Param('id') id: string) {
    return this.db.tenant(agent.workspaceId, async (tx) => {
      const c = (await tx.query('select * from customers where id = $1', [parse(uuid, id)])).rows[0];
      if (!c) fail(404, 'not_found');
      return toCustomer(c);
    });
  }

  /**
   * Name, email, phone and custom properties. Properties are merged; a
   * property set to null is removed. For signed-in customers, the host app's
   * next identity token can update name and email again.
   */
  @Patch(':id')
  update(@Agent() agent: AgentContext, @Param('id') id: string, @Body() body: unknown, @Req() req: Request) {
    const input = parse(z.object({
      name: z.string().trim().max(200).nullable().optional(),
      email: z.string().trim().email().max(320).nullable().optional(),
      phone: z.string().trim().regex(/^\+?[0-9 ()-]{4,30}$/, 'phone number').nullable().optional(),
      attributes: z.record(z.string().max(50), z.union([z.string().max(500), z.number(), z.boolean(), z.null()])).optional(),
    }), body);
    const props: Record<string, unknown> = { ...(input.attributes ?? {}) };
    if (input.phone !== undefined) props.phone = input.phone;
    const removed = Object.keys(props).filter((k) => props[k] === null);
    const set = Object.fromEntries(Object.entries(props).filter(([, v]) => v !== null));
    if (Buffer.byteLength(JSON.stringify(set)) > 8192) fail(400, 'attributes_too_large');

    return this.db.tenant(agent.workspaceId, async (tx) => {
      const c = (await tx.query(
        `update customers set
           name = case when $2 then $3 else name end,
           email = case when $4 then $5 else email end,
           attributes = (attributes || $6::jsonb) - $7::text[],
           updated_at = now()
         where id = $1 returning *`,
        [parse(uuid, id), input.name !== undefined, input.name ?? null, input.email !== undefined, input.email ?? null,
          JSON.stringify(set), removed])).rows[0];
      if (!c) fail(404, 'not_found');
      await this.audit.log(tx, { workspaceId: agent.workspaceId, actorUserId: agent.userId, action: 'customer.updated', targetType: 'customer', targetId: c.id, ip: clientIp(req), data: { fields: Object.keys(input) } });
      return toCustomer(c);
    });
  }
}
