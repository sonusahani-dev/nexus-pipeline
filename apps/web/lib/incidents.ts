// Re-export of the shared incident model (state machine, ranks, resolution types). Used by the UI to decide which controls to OFFER; the API enforces the machine.
export {
  TRANSITIONS, INCIDENT_STATUSES, SEVERITIES, RESOLUTION_TYPES, allowedTransitions, canTransition, isIncidentStatus, isSeverity, SUPPRESSION_MAX_S,
} from '../../../packages/shared/src/incidents';
export type { IncidentStatus, Severity, ResolutionType } from '../../../packages/shared/src/incidents';
