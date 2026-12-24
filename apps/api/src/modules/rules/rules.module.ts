import { Module } from '@nestjs/common';
import { RuleFastPathHandler } from './fast-path.handler.js';
import { EvaluateRulesHandler } from './scheduler/evaluate-rules.handler.js';
import { RuleSweeper } from './scheduler/rule-sweeper.js';

/** rules module (Phase 3 skeleton; ADR-001 section 5): rule definitions, fast-path and scheduled evaluation, firings. Matrix: platform, catalog, telemetry, errors, metrics. NO import of deployments (queue jobs only, FD-2). */
@Module({ providers: [RuleFastPathHandler, EvaluateRulesHandler, RuleSweeper] })
export class RulesModule {}
