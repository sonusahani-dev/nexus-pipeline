// Public surface of the correlation submodule (re-exported by incidents/index.ts). `attachSubject` is for the engine and the link-deployment consumer.
export { attachSubject, lockProjectEnvironment, type AttachOutcome, type AttachTarget, type AttachOptions, type LinkKind, type LinkReason } from './attach-subject.js';
export { correlateGroup, correlateAndAttach, activeIncidentOfGroup, loadSubject, type Subject, type CorrelateResult } from './correlator.js';
export { decide, CORRELATOR_VERSION, type Decision } from './decide.js';
export { CorrelationJobsModule, CorrelationApiModule } from './correlation.module.js';
