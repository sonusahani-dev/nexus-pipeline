// Public surface of the errors module (fingerprint grouping).
export { ErrorsModule, ErrorsReadModule } from './errors.module.js';
export { ErrorGroupingService, type GroupedEvent, type GroupingContext, type Occurrence, type GroupRef, type GroupFlip, REGRESSION_GRACE_SECONDS } from './error-grouping.service.js';
export { ErrorEvidenceReader, isTraceId, TRACE_ID_RE, type TraceEvent, type GroupActivity } from './error-evidence.reader.js';
