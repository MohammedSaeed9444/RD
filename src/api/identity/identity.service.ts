import { Injectable, Logger } from '@nestjs/common';
import jwt from 'jsonwebtoken';
import { config } from '../config';
import { AuditService } from '../common/audit.service';
import { decryptSecret, randomToken, sha256, uuidv7 } from '../common/crypto';
import { fail } from '../common/http';
import { EphemeralStore } from '../common/stores';
import { Db, Tx } from '../db/db.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { originAllowed } from './origin';

const MAX_TOKEN_LIFETIME_S = 600;
const MAX_CLOCK_SKEW_S = 60;
const RATE_LIMIT_PER_MINUTE = 30;
const MAX_ATTRS_BYTES = 4096;

export interface SessionRequest {
  widgetKey: string;
  identityToken?: string;
  guestToken?: string;
  context?: { locale?: string; timeZone?: string; language?: string };
  profile?: { name?: string; email?: string; username?: string };
  origin?: string;
  ip: string | null;
  userAgent?: string;
}

export interface WidgetContext {
  sessionId: string;
  workspaceId: string;
  appId: string;
  customerId: string;
}

interface VerifiedIdentity {
  keyId: string;
  sub: string;
  name?: string;
  email?: string;
  attrs?: Record<string, unknown>;
}

/** Thrown inside the checks so the failure can be audited with its detail. */
class CheckFailed extends Error {
  constructor(readonly status: number, readonly code: string, readonly detail: string) {
    super(code);
  }
}

/**
 * Implements "Identity Token Flow": the host app's backend signs a short-lived
 * HS256 JWT; only that signature decides who the customer is.
 */
@Injectable()
export class IdentityService {
  private readonly log = new Logger('Identity');

  constructor(
    private db: Db,
    private audit: AuditService,
    private store: EphemeralStore,
    private realtime: RealtimeGateway,
  ) {}

  async createSession(req: SessionRequest) {
    // 1. App exists.
    const app = await this.db.global(async (tx) =>
      (await tx.query('select * from lookup_app_by_widget_key($1)', [req.widgetKey])).rows[0]);
    if (!app) fail(404, 'app_not_found');

    try {
      // 2. Origin allowed (web only; mobile apps send no Origin).
      if (app.platform === 'web' && !originAllowed(req.origin, app.allowed_domains)) {
        throw new CheckFailed(403, 'origin_not_allowed', `origin ${req.origin ?? '(none)'}`);
      }
      // 3. Rate limit per IP and per app.
      const minute = Math.floor(Date.now() / 60_000);
      const [byIp, byApp] = await Promise.all([
        this.store.incr(`rl:ip:${req.ip}:${minute}`, 70),
        this.store.incr(`rl:app:${app.app_id}:${minute}`, 70),
      ]);
      if (byIp > RATE_LIMIT_PER_MINUTE || byApp > RATE_LIMIT_PER_MINUTE * 100) {
        throw new CheckFailed(429, 'rate_limited', `ip=${byIp} app=${byApp}`);
      }

      // 4-8. Identity token, if any.
      let identity: VerifiedIdentity | null = null;
      if (req.identityToken) {
        identity = await this.verifyIdentityToken(app.workspace_id, app.app_id, req.widgetKey, req.identityToken);
      } else if (app.require_identity) {
        throw new CheckFailed(401, 'identity_required', 'no identity token');
      }

      // 9-10. Customer and session.
      return await this.db.tenant(app.workspace_id, (tx, after) => this.openSession(tx, after, app, identity, req));
    } catch (err) {
      if (!(err instanceof CheckFailed)) throw err;
      // The widget sees only the code; the detail goes to the workspace's audit log.
      await this.db.tenant(app.workspace_id, (tx) => this.audit.log(tx, {
        workspaceId: app.workspace_id, action: 'widget.session_rejected', targetType: 'app', targetId: app.app_id,
        ip: req.ip, data: { code: err.code, detail: err.detail },
      })).catch((e) => this.log.error('could not audit rejection', e));
      fail(err.status, err.code);
    }
  }

  private async verifyIdentityToken(workspaceId: string, appId: string, widgetKey: string, token: string): Promise<VerifiedIdentity> {
    // 4. Header: HS256 only, and a kid naming an active key of this app.
    const decoded = jwt.decode(token, { complete: true });
    if (!decoded || typeof decoded.payload === 'string') throw new CheckFailed(401, 'token_invalid', 'not a JWT');
    if (decoded.header.alg !== 'HS256') throw new CheckFailed(401, 'token_invalid', `alg ${decoded.header.alg}`);
    const kid = decoded.header.kid;
    if (!kid) throw new CheckFailed(401, 'token_invalid', 'missing kid');

    const key = await this.db.tenant(workspaceId, async (tx) => (await tx.query(
      'select id, secret_enc from app_signing_keys where kid = $1 and app_id = $2 and revoked_at is null', [kid, appId])).rows[0]);
    if (!key) throw new CheckFailed(401, 'token_invalid', `unknown or revoked kid ${kid}`);

    // 5-7. Signature (constant-time inside jsonwebtoken), audience, expiry.
    let p: jwt.JwtPayload;
    try {
      p = jwt.verify(token, decryptSecret(key.secret_enc), {
        algorithms: ['HS256'],
        audience: widgetKey,
        clockTolerance: 5,
      }) as jwt.JwtPayload;
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) throw new CheckFailed(401, 'token_expired', 'exp passed');
      throw new CheckFailed(401, 'token_invalid', (err as Error).message);
    }
    const now = Math.floor(Date.now() / 1000);
    if (typeof p.iat !== 'number' || typeof p.exp !== 'number') throw new CheckFailed(401, 'token_invalid', 'iat and exp required');
    if (p.iat > now + MAX_CLOCK_SKEW_S) throw new CheckFailed(401, 'token_expired', 'iat in the future');
    if (p.exp - p.iat > MAX_TOKEN_LIFETIME_S) throw new CheckFailed(401, 'token_expired', 'lifetime over 10 minutes');
    if (typeof p.sub !== 'string' || !p.sub || p.sub.length > 255) throw new CheckFailed(401, 'token_invalid', 'bad sub');
    if (typeof p.jti !== 'string' || !p.jti || p.jti.length > 200) throw new CheckFailed(401, 'token_invalid', 'missing jti');

    const attrs = p.attrs && typeof p.attrs === 'object' ? (p.attrs as Record<string, unknown>) : undefined;
    if (attrs && Buffer.byteLength(JSON.stringify(attrs)) > MAX_ATTRS_BYTES) throw new CheckFailed(401, 'token_invalid', 'attrs over 4 KB');

    // 8. Replay: each jti works once, until the token would have expired anyway.
    const fresh = await this.store.claim(`jti:${appId}:${p.jti}`, p.exp - now + MAX_CLOCK_SKEW_S);
    if (!fresh) throw new CheckFailed(401, 'token_reused', `jti ${p.jti}`);

    return {
      keyId: key.id,
      sub: p.sub,
      name: typeof p.name === 'string' ? p.name.slice(0, 200) : undefined,
      email: typeof p.email === 'string' ? p.email.slice(0, 320) : undefined,
      attrs,
    };
  }

  private async openSession(tx: Tx, after: (fn: () => void) => void, app: any, identity: VerifiedIdentity | null, req: SessionRequest) {
    let customer: any;
    let newGuestToken: string | undefined;

    if (identity) {
      customer = (await tx.query(
        `insert into customers (id, workspace_id, kind, external_id, name, email, attributes, first_app_id, last_seen_at)
         values ($1, $2, 'identified', $3, $4, $5, $6, $7, now())
         on conflict (workspace_id, external_id) where external_id is not null do update set
           name = coalesce(excluded.name, customers.name),
           email = coalesce(excluded.email, customers.email),
           attributes = customers.attributes || excluded.attributes,
           last_seen_at = now(), updated_at = now()
         returning *`,
        [uuidv7(), app.workspace_id, identity.sub, identity.name ?? null, identity.email ?? null,
          JSON.stringify(identity.attrs ?? {}), app.app_id])).rows[0];
      if (req.guestToken) await this.mergeGuest(tx, after, app.workspace_id, req.guestToken, customer.id, req.ip);
    } else {
      // Guest: reuse the guest this browser already is, or start a new one.
      if (req.guestToken) {
        customer = (await tx.query(
          `update customers set last_seen_at = now() where guest_token_hash = $1 and kind = 'guest' and merged_into_id is null returning *`,
          [sha256(req.guestToken)])).rows[0];
      }
      if (!customer) {
        newGuestToken = randomToken('gt_');
        customer = (await tx.query(
          `insert into customers (id, workspace_id, kind, guest_token_hash, first_app_id, last_seen_at)
           values ($1, $2, 'guest', $3, $4, now()) returning *`,
          [uuidv7(), app.workspace_id, sha256(newGuestToken), app.app_id])).rows[0];
      }
      // The website named its signed-in user. This can only label this browser's own
      // guest; agents see it marked as not verified. A signed identity token wins.
      const p = req.profile;
      if (p && (p.name || p.email || p.username)) {
        customer = (await tx.query(
          `update customers set name = coalesce($2, name), email = coalesce($3, email),
             attributes = attributes || $4::jsonb, updated_at = now()
           where id = $1 returning *`,
          [customer.id, p.name ?? null, p.email ?? null, JSON.stringify(p.username ? { username: p.username } : {})])).rows[0];
      }
    }

    const ctx = Object.fromEntries(Object.entries(req.context ?? {}).filter(([, v]) => typeof v === 'string' && v));
    if (Object.keys(ctx).length) {
      await tx.query('update customers set attributes = attributes || $2::jsonb where id = $1', [customer.id, JSON.stringify(ctx)]);
    }

    const sessionToken = randomToken('ws_');
    const sessionId = uuidv7();
    const expires = (await tx.query(
      `insert into widget_sessions (id, workspace_id, app_id, customer_id, signing_key_id, token_hash, user_agent, ip_address, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(hours => $9)) returning expires_at`,
      [sessionId, app.workspace_id, app.app_id, customer.id, identity?.keyId ?? null, sha256(sessionToken),
        req.userAgent?.slice(0, 500) ?? null, req.ip, config.widgetSessionHours])).rows[0].expires_at;
    if (identity) await tx.query('update app_signing_keys set last_used_at = now() where id = $1', [identity.keyId]);

    return {
      sessionToken,
      expiresAt: expires,
      customer: { id: customer.id, kind: customer.kind, name: customer.name, email: customer.email },
      ...(newGuestToken ? { guestToken: newGuestToken } : {}),
    };
  }

  /**
   * Moves a guest's conversations and tickets to the identified customer.
   * Only a guest can be merged, only once, and only when its token arrives in
   * the same request as a valid identity token.
   */
  private async mergeGuest(tx: Tx, after: (fn: () => void) => void, workspaceId: string, guestToken: string, targetId: string, ip: string | null) {
    const guest = (await tx.query(
      `select id from customers where guest_token_hash = $1 and kind = 'guest' and merged_into_id is null for update`,
      [sha256(guestToken)])).rows[0];
    if (!guest) return;
    await tx.query('update conversations set customer_id = $2, updated_at = now() where customer_id = $1', [guest.id, targetId]);
    await tx.query('update tickets set customer_id = $2, updated_at = now() where customer_id = $1', [guest.id, targetId]);
    await tx.query('update messages set sender_customer_id = $2 where sender_customer_id = $1', [guest.id, targetId]);
    const sessions = (await tx.query(
      'update widget_sessions set revoked_at = now() where customer_id = $1 and revoked_at is null returning id', [guest.id])).rows.map((r) => r.id);
    await tx.query('update customers set merged_into_id = $2, guest_token_hash = null, updated_at = now() where id = $1', [guest.id, targetId]);
    await this.audit.log(tx, { workspaceId, action: 'customer.merged', targetType: 'customer', targetId, ip, data: { guestId: guest.id } });
    after(() => this.realtime.disconnectSessions(sessions));
  }

  async resolveSession(sessionToken: string): Promise<WidgetContext | null> {
    const s = await this.db.global(async (tx) => (await tx.query('select * from lookup_widget_session($1)', [sha256(sessionToken)])).rows[0]);
    return s ? { sessionId: s.session_id, workspaceId: s.workspace_id, appId: s.app_id, customerId: s.customer_id } : null;
  }

  async logout(ctx: WidgetContext) {
    await this.db.tenant(ctx.workspaceId, (tx, after) => {
      after(() => this.realtime.disconnectSessions([ctx.sessionId]));
      return tx.query('update widget_sessions set revoked_at = now() where id = $1', [ctx.sessionId]);
    });
    return { loggedOut: true };
  }
}
