import { Inject, Injectable, Optional } from '@nestjs/common';
import { CLOCK, JOB_QUEUES, JobHandlerRegistry, type Clock, type JobContext, type JobHandler } from '../platform/index.js';
import { processRuleFiring, type EngineResult } from './process-rule-firing.js';

/** `process-rule-firing` consumer (worker role). Registered in the JobHandlerRegistry on construction; loadable by the worker without the HTTP stack (CLOCK is optional). */
@Injectable()
export class ProcessRuleFiringHandler implements JobHandler<unknown> {
  readonly queue = JOB_QUEUES.processRuleFiring;
  private readonly clock: Clock;

  constructor(@Inject(JobHandlerRegistry) registry: JobHandlerRegistry, @Optional() @Inject(CLOCK) clock?: Clock) {
    this.clock = clock ?? { now: () => Date.now() };
    registry.register(this);
  }

  async handle(data: unknown, ctx: JobContext, _job?: { id: string }): Promise<void> { await this.run(data, ctx); }

  run(data: unknown, ctx: JobContext): Promise<EngineResult> {
    return processRuleFiring(ctx.db, ctx.sender, data, new Date(this.clock.now()));
  }
}
