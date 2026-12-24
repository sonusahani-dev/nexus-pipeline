import { Controller, Get, Inject } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Db } from '@nexus/database';
import { DB_APP } from './tokens.js';
import { ProblemException } from './problem.js';

@Controller('health')
export class HealthController {
  constructor(@Inject(DB_APP) private readonly db: Db) {}

  /** Liveness: the process is up (no dependencies checked). */
  @Get('live')
  live(): { status: 'ok' } { return { status: 'ok' }; }

  /** Readiness: the database answers. (Migration-version and queue checks join in Phase 7.) */
  @Get('ready')
  async ready(): Promise<{ status: 'ok' }> {
    try { await this.db.execute(sql`select 1`); } catch { throw new ProblemException(503, 'not_ready', 'database unavailable'); }
    return { status: 'ok' };
  }
}
