// Public surface of the logs module. Other modules import only from here.
export { LogsModule, LogsReadModule } from './logs.module.js';
export { LogRecordWriter } from './log-writer.js';
export { LOGS_QUERY_OPTIONS, DEFAULT_LOGS_QUERY_OPTIONS, type LogsQueryOptions } from './logs-read.service.js';

import type { EventWriter } from '../platform/index.js';
import type { StoredOf } from '@nexus/shared';
/** The write interface implemented by LogRecordWriter (registered by telemetry/register-writers.ts). */
export type LogsWriter = EventWriter<StoredOf<'log'>>;
