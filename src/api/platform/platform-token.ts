import { CanActivate, ExecutionContext, Injectable, createParamDecorator } from '@nestjs/common';
import type { Request } from 'express';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { bearer, fail } from '../common/http';
import { Db } from '../db/db.service';

/**
 * The platform dashboard is for the people who run RD itself, not for client
 * teams. Its token has its own issuer, so an inbox token never opens it (and
 * the other way round), and it lasts only a working session.
 */
const ISSUER = 'support-platform/platform';

export interface PlatformAdmin { userId: string; email: string; name: string }

export function signPlatformToken(userId: string): string {
  return jwt.sign({}, config.agentJwtSecret, { algorithm: 'HS256', subject: userId, issuer: ISSUER, expiresIn: '8h' });
}

function verifyPlatformToken(token: string): string | null {
  try {
    const p = jwt.verify(token, config.agentJwtSecret, { algorithms: ['HS256'], issuer: ISSUER }) as jwt.JwtPayload;
    return typeof p.sub === 'string' ? p.sub : null;
  } catch {
    return null;
  }
}

/** Checks the flag in the database on every request, so taking it away works at once. */
@Injectable()
export class PlatformGuard implements CanActivate {
  constructor(private db: Db) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { platformAdmin?: PlatformAdmin }>();
    const token = bearer(req);
    const userId = token ? verifyPlatformToken(token) : null;
    const row = userId ? await this.db.global(async (tx) => (await tx.query(
      'select id, email, name from users where id = $1 and is_super_admin', [userId])).rows[0]) : null;
    if (!row) fail(401, 'unauthorized');
    req.platformAdmin = { userId: row.id, email: row.email, name: row.name };
    return true;
  }
}

export const Operator = createParamDecorator((_: unknown, ctx: ExecutionContext): PlatformAdmin => {
  return ctx.switchToHttp().getRequest().platformAdmin;
});
