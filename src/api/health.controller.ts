import { Controller, Get } from '@nestjs/common';
import { Db } from './db/db.service';

@Controller()
export class HealthController {
  constructor(private db: Db) {}

  @Get('health')
  async health() {
    await this.db.global((tx) => tx.query('select 1'));
    return { ok: true };
  }
}
