import { Module } from '@nestjs/common';
import { AiController } from './ai.controller.js';
import { AiService } from './ai.service.js';
import { InvestigateHandler } from './investigate.handler.js';

/** Worker-safe module: registers only the pg-boss InvestigateHandler (no DB_APP / HTTP controller). */
@Module({
  providers: [InvestigateHandler],
})
export class AiModule {}

/** HTTP API module: exposes AI investigation & recommendation endpoints using DB_APP. */
@Module({
  controllers: [AiController],
  providers: [AiService],
  exports: [AiService],
})
export class AiApiModule {}
