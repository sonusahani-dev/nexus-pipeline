import { Module } from '@nestjs/common';
import { LogRecordWriter } from './log-writer.js';
import { LogsController } from './logs.controller.js';
import { DEFAULT_LOGS_QUERY_OPTIONS, LOGS_QUERY_OPTIONS, LogsReadService } from './logs-read.service.js';

/**
 * logs module (task 3.14, ADR-001 section 5, FD-3). Owns log storage (log_records), the ingestion write interface (LogRecordWriter, registered in
 * the event writer registry by telemetry), retention and the read API. Allowed imports (matrix): platform, catalog.
 * This module is the WRITE side only and has no platform providers, so the worker process can load it without the HTTP stack.
 */
@Module({ providers: [LogRecordWriter], exports: [LogRecordWriter] })
export class LogsModule {}

/** HTTP read side (log explorer API). Loaded by the API process only. */
@Module({ controllers: [LogsController], providers: [LogsReadService, { provide: LOGS_QUERY_OPTIONS, useValue: { ...DEFAULT_LOGS_QUERY_OPTIONS } }] })
export class LogsReadModule {}
