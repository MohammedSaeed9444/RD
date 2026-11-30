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

@Injectable()
export class AgentGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request & { agent?: AgentContext }>();
    const token = bearer(req);
    const agent = token ? verifyAgentToken(token) : null;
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
