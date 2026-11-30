import {
  CanActivate,
  ExecutionContext,
  Injectable,
  createParamDecorator,
} from '@nestjs/common';
import type { Request } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { bearer, fail } from '../common/http';
import { Db } from '../db/db.service';

export type Role = 'owner' | 'admin' | 'agent';
export interface AgentContext {
  userId: string;
  workspaceId: string;
  role: Role;
}

const ISSUER = 'support-platform/agent';

export function signAgentToken(ctx: AgentContext): string {
  return jwt.sign({ ws: ctx.workspaceId, role: ctx.role }, config.agentJwtSecret, {
    algorithm: 'HS256',
    subject: ctx.userId,
    issuer: ISSUER,
    expiresIn: '12h',
  });
}

export function verifyAgentToken(token: string): AgentContext | null {
  try {
    const p = jwt.verify(token, config.agentJwtSecret, { algorithms: ['HS256'], issuer: ISSUER }) as jwt.JwtPayload;
    if (typeof p.sub !== 'string' || typeof p.ws !== 'string') return null;
    return { userId: p.sub, workspaceId: p.ws, role: p.role as Role };
  } catch {
    return null;
  }
}

/**
 * A valid token is not enough: the person must still be a member of the
 * workspace. Their role is read from the database, not the token, so a
 * removal or a role change takes effect on the next request.
 */
export async function currentMembership(db: Db, token: AgentContext): Promise<AgentContext | null> {
  const row = await db.tenant(token.workspaceId, async (tx) => (await tx.query(
    'select role from workspace_members where user_id = $1 and deleted_at is null', [token.userId])).rows[0]);
  return row ? { ...token, role: row.role as Role } : null;
}

@Injectable()
export class AgentGuard implements CanActivate {
  constructor(private db: Db) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { agent?: AgentContext }>();
    const token = bearer(req);
    const claims = token ? verifyAgentToken(token) : null;
    const agent = claims ? await currentMembership(this.db, claims) : null;
    if (!agent) fail(401, 'unauthorized');
    req.agent = agent;
    return true;
  }
}

export const Agent = createParamDecorator((_: unknown, ctx: ExecutionContext): AgentContext => {
  return ctx.switchToHttp().getRequest().agent;
});

const rank: Record<Role, number> = { agent: 1, admin: 2, owner: 3 };
export function requireRole(agent: AgentContext, min: Role) {
  if (rank[agent.role] < rank[min]) fail(403, 'forbidden');
}
