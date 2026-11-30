import { Controller, Get, UseGuards } from '@nestjs/common';
import { Agent, AgentContext, AgentGuard, requireRole } from '../auth/agent-token';
import { Db } from '../db/db.service';

@Controller('v1')
@UseGuards(AgentGuard)
export class AuditController {
  constructor(private db: Db) {}

  @Get('audit-logs')
  logs(@Agent() agent: AgentContext) {
    requireRole(agent, 'admin');
    return this.db.tenant(agent.workspaceId, async (tx) => (await tx.query(
      'select id, actor_user_id, action, target_type, target_id, ip_address, data, created_at from audit_logs order by created_at desc limit 200')).rows);
  }

  /** Owners can see every time an operator read their workspace's content. */
  @Get('operator-access-log')
  operatorAccess(@Agent() agent: AgentContext) {
    requireRole(agent, 'owner');
    return this.db.tenant(agent.workspaceId, async (tx) => (await tx.query(
      'select id, reason, scope, target_id, created_at from admin_access_log order by created_at desc limit 200')).rows);
  }
}
