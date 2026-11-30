import { BadRequestException, HttpException } from '@nestjs/common';
import type { Request } from 'express';
import { ZodTypeAny, z } from 'zod';

/** Validates a request body; on failure answers 400 with the issues. */
export function parse<S extends ZodTypeAny>(schema: S, value: unknown): z.infer<S> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new BadRequestException({
      error: 'invalid_request',
      issues: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    });
  }
  return result.data;
}

/** An error the client sees only as a code, e.g. { "error": "token_invalid" }. */
export function fail(status: number, code: string): never {
  throw new HttpException({ error: code }, status);
}

export function clientIp(req: Request): string | null {
  return req.ip ?? null;
}

export function bearer(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return null;
  return header.slice(7).trim() || null;
}

export const uuid = z.string().uuid();
