import { Injectable, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { config } from '../config';

/**
 * Short-lived keys: used identity-token IDs (replay protection) and rate-limit
 * counters. Uses Redis when REDIS_URL is set, so every API instance shares
 * them; otherwise an in-memory map, which is correct for a single instance.
 */
@Injectable()
export class EphemeralStore implements OnModuleDestroy {
  private readonly redis = config.redisUrl ? new Redis(config.redisUrl) : null;
  private readonly memory = new Map<string, { value: number; expiresAt: number }>();

  /** Sets key only if absent. Returns false if it already existed. */
  async claim(key: string, ttlSeconds: number): Promise<boolean> {
    const ttl = Math.max(1, Math.ceil(ttlSeconds));
    if (this.redis) return (await this.redis.set(key, '1', 'EX', ttl, 'NX')) === 'OK';
    this.sweep();
    const existing = this.memory.get(key);
    if (existing && existing.expiresAt > Date.now()) return false;
    this.memory.set(key, { value: 1, expiresAt: Date.now() + ttl * 1000 });
    return true;
  }

  /** Increments a counter that expires ttlSeconds after it is first created. */
  async incr(key: string, ttlSeconds: number): Promise<number> {
    if (this.redis) {
      const n = await this.redis.incr(key);
      if (n === 1) await this.redis.expire(key, ttlSeconds);
      return n;
    }
    this.sweep();
    const entry = this.memory.get(key);
    if (entry && entry.expiresAt > Date.now()) {
      entry.value += 1;
      return entry.value;
    }
    this.memory.set(key, { value: 1, expiresAt: Date.now() + ttlSeconds * 1000 });
    return 1;
  }

  private lastSweep = 0;
  private sweep() {
    const now = Date.now();
    if (now - this.lastSweep < 10_000) return;
    this.lastSweep = now;
    for (const [k, v] of this.memory) if (v.expiresAt <= now) this.memory.delete(k);
  }

  async onModuleDestroy() {
    await this.redis?.quit();
  }
}
