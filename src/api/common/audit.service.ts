import { Injectable } from '@nestjs/common';
import { Tx } from '../db/db.service';
import { uuidv7 } from './crypto';

export interface AuditEntry {
  workspaceId: string;
  actorUserId?: string | null;
  action: string; // e.g. 'member.invited', 'app.key_revoked'
  targetType?: string;
  targetId?: string | null;
  ip?: string | null;
  data?: Record<string, unknown>;
}

/** Insert-only: the app role has no update or delete grant on audit_logs. */
@Injectable()
export class AuditService {
  async log(tx: Tx, e: AuditEntry) {
    await tx.query(
      `insert into audit_logs (id, workspace_id, actor_user_id, action, target_type, target_id, ip_address, data)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [uuidv7(), e.workspaceId, e.actorUserId ?? null, e.action, e.targetType ?? null, e.targetId ?? null,
        e.ip ?? null, JSON.stringify(e.data ?? {})],
    );
  }
}
