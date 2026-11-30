import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { config } from '../config';

export type Tx = PoolClient;
/** Registers work to run only after the transaction commits (events, emails). */
export type AfterCommit = (fn: () => void | Promise<void>) => void;

@Injectable()
export class Db implements OnModuleDestroy {
  /** Connects as app_user: row-level security always applies. */
  private readonly appPool = new Pool({ connectionString: config.dbApp, max: 20 });
  /** Connects as the owning role: only for background sweeps across workspaces. */
  private readonly systemPool = new Pool({ connectionString: config.dbSystem, max: 4 });

  /** Runs fn in a transaction scoped to one workspace. */
  tenant<T>(workspaceId: string, fn: (tx: Tx, after: AfterCommit) => Promise<T>): Promise<T> {
    return this.run(this.appPool, workspaceId, fn);
  }

  /** Transaction with no workspace set: only global tables and lookup functions are reachable. */
  global<T>(fn: (tx: Tx, after: AfterCommit) => Promise<T>): Promise<T> {
    return this.run(this.appPool, null, fn);
  }

  /** Bypasses row-level security. Use only for system jobs such as timer sweeps. */
  system<T>(fn: (tx: Tx, after: AfterCommit) => Promise<T>): Promise<T> {
    return this.run(this.systemPool, null, fn);
  }

  private async run<T>(pool: Pool, workspaceId: string | null, fn: (tx: Tx, after: AfterCommit) => Promise<T>) {
    const client = await pool.connect();
    const pending: Array<() => void | Promise<void>> = [];
    let result: T;
    try {
      await client.query('begin');
      if (workspaceId) await client.query(`select set_config('app.workspace_id', $1, true)`, [workspaceId]);
      result = await fn(client, (cb) => pending.push(cb));
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
    for (const cb of pending) {
      try {
        await cb();
      } catch (err) {
        console.error('after-commit task failed', err);
      }
    }
    return result;
  }

  async onModuleDestroy() {
    await Promise.all([this.appPool.end(), this.systemPool.end()]);
  }
}
