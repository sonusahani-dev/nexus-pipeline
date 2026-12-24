// Incident model constants (docs/PHASE3-IMPLEMENTATION-PLAN.md A1.2, ARCHITECTURE 7). Pure and dependency free: the API, the worker, the web UI and
// the notification module all import the same state machine and ranks, so no code path can invent a transition of its own.

export const INCIDENT_STATUSES = ['triggered', 'investigating', 'identified', 'mitigating', 'resolved', 'postmortem'] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
export const isIncidentStatus = (v: unknown): v is IncidentStatus => typeof v === 'string' && (INCIDENT_STATUSES as readonly string[]).includes(v);

/** Statuses in which an incident counts as open (not resolved, not in postmortem). */
export const OPEN_INCIDENT_STATUSES = ['triggered', 'investigating', 'identified', 'mitigating'] as const satisfies readonly IncidentStatus[];
export const isOpenIncidentStatus = (s: IncidentStatus): boolean => (OPEN_INCIDENT_STATUSES as readonly string[]).includes(s);

/** ARCHITECTURE 7.3. `resolved -> investigating` is the reopen; `postmortem` is terminal (a recurrence creates a new incident). */
export const TRANSITIONS: Readonly<Record<IncidentStatus, readonly IncidentStatus[]>> = {
  triggered: ['investigating', 'resolved'],
  investigating: ['identified', 'mitigating', 'resolved'],
  identified: ['investigating', 'mitigating', 'resolved'],
  mitigating: ['investigating', 'resolved'],
  resolved: ['postmortem', 'investigating'],
  postmortem: [],
};
export const allowedTransitions = (from: IncidentStatus): readonly IncidentStatus[] => TRANSITIONS[from];
export const canTransition = (from: IncidentStatus, to: IncidentStatus): boolean => TRANSITIONS[from].includes(to);

/** Highest first. */
export const SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const SEVERITY_RANK: Readonly<Record<Severity, number>> = { critical: 4, high: 3, medium: 2, low: 1 };
export const isSeverity = (v: unknown): v is Severity => typeof v === 'string' && (SEVERITIES as readonly string[]).includes(v);
export const severityRank = (s: Severity): number => SEVERITY_RANK[s];
/** Escalate-only merge used by the engine: the more severe of the two. */
export const maxSeverity = (a: Severity, b: Severity): Severity => (SEVERITY_RANK[b] > SEVERITY_RANK[a] ? b : a);

export const RESOLUTION_TYPES = ['fixed', 'mitigated', 'false_positive', 'duplicate', 'no_action'] as const;
export type ResolutionType = (typeof RESOLUTION_TYPES)[number];
export const isResolutionType = (v: unknown): v is ResolutionType => typeof v === 'string' && (RESOLUTION_TYPES as readonly string[]).includes(v);
/** Only these resolutions may be reopened by a later correlated firing (assumption A-A3); the others create a new incident. */
export const REOPEN_ELIGIBLE_RESOLUTIONS = ['fixed', 'mitigated'] as const satisfies readonly ResolutionType[];

export const INCIDENT_EVENT_KINDS = [
  'created', 'status_changed', 'severity_changed', 'assigned', 'unassigned', 'title_changed', 'summary_changed', 'signal_recorded', 'condition_cleared',
  'link_attached', 'link_detached', 'reopened', 'suppressed', 'unsuppressed', 'comment_added', 'comment_deleted', 'resolution_updated', 'postmortem_saved',
  'investigation_started', 'recommendation_decision', // the last two are reserved for Phase 5
] as const;
export type IncidentEventKind = (typeof INCIDENT_EVENT_KINDS)[number];

/** Kinds that Part B may turn into notifications (plan A1.6); every other kind is timeline-only and never enqueues `incident-domain-event`. */
export const NOTIFIABLE_INCIDENT_EVENT_KINDS = ['created', 'reopened', 'severity_changed', 'status_changed', 'assigned'] as const satisfies readonly IncidentEventKind[];

export const CORRELATION_WINDOW_S = 1800;
export const REOPEN_WINDOW_S = 3600;
export const TRACE_CORRELATION_WINDOW_S = 900;
export const DEPENDENCY_CORRELATION_WINDOW_S = 600;
export const RULE_LATENESS_S = 120;
export const REGRESSION_GRACE_S = 60;
/** A suppression window may reach at most this far ahead (A1.3). */
export const SUPPRESSION_MAX_S = 24 * 3600;

export type CorrelationScope = 'rule' | 'service' | 'project';
/** `project:environment:scope:value` (ARCHITECTURE 7.2). The environment is part of the key, so one rule firing in two environments never shares an incident. */
export const correlationKey = (projectId: string, environmentId: string, scope: CorrelationScope, value: string): string => `${projectId}:${environmentId}:${scope}:${value}`;

/** Canonical payloads of the two Part A to Part B queue contracts (plan, contract table). Ids and flags only. */
export interface IncidentDomainEventJob { organizationId: string; incidentId: string; incidentEventId: string; kind: IncidentEventKind; suppressed: boolean }
export interface RuleNotifyJob { organizationId: string; firingId: string; ruleId: string; incidentId: string | null; suppressed: boolean }
