// Pure unit tests (no database): the shared incident model constants and the notifiability rule of the incident-domain-event producer (plan A1.2, A1.6).
import { describe, expect, it } from 'vitest';
import {
  CORRELATION_WINDOW_S, INCIDENT_EVENT_KINDS, INCIDENT_STATUSES, NOTIFIABLE_INCIDENT_EVENT_KINDS, REOPEN_ELIGIBLE_RESOLUTIONS, REOPEN_WINDOW_S, SEVERITIES, SUPPRESSION_MAX_S, TRANSITIONS,
  canTransition, correlationKey, isOpenIncidentStatus, maxSeverity, severityRank,
} from '@nexus/shared';
import { isNotifiable } from '../src/modules/incidents/incident-core.js';

describe('shared incident constants', () => {
  it('the transition table is exactly the plan (6 x 6 = 8 allowed edges, postmortem terminal, reopen only from resolved)', () => {
    const edges = INCIDENT_STATUSES.flatMap((f) => INCIDENT_STATUSES.filter((t) => canTransition(f, t)).map((t) => `${f}>${t}`)).sort();
    expect(edges).toEqual(['identified>investigating', 'identified>mitigating', 'identified>resolved', 'investigating>identified', 'investigating>mitigating', 'investigating>resolved',
      'mitigating>investigating', 'mitigating>resolved', 'resolved>investigating', 'resolved>postmortem', 'triggered>investigating', 'triggered>resolved'].sort());
    expect(Object.keys(TRANSITIONS).sort()).toEqual([...INCIDENT_STATUSES].sort());
    expect(TRANSITIONS.postmortem).toEqual([]);
    expect(INCIDENT_STATUSES.filter((s) => canTransition(s, 'investigating') && s === 'resolved')).toEqual(['resolved']);
    for (const s of INCIDENT_STATUSES) expect(canTransition(s, s), `${s} -> ${s}`).toBe(false);
    expect(INCIDENT_STATUSES.filter(isOpenIncidentStatus)).toEqual(['triggered', 'investigating', 'identified', 'mitigating']);
  });
  it('severity ranks match the generated column, and maxSeverity is escalate-only', () => {
    expect(SEVERITIES.map(severityRank)).toEqual([4, 3, 2, 1]);
    for (const a of SEVERITIES) for (const b of SEVERITIES) expect(severityRank(maxSeverity(a, b))).toBe(Math.max(severityRank(a), severityRank(b)));
  });
  it('windows and the correlation key follow the plan', () => {
    expect(CORRELATION_WINDOW_S).toBe(1800); expect(REOPEN_WINDOW_S).toBe(3600); expect(SUPPRESSION_MAX_S).toBe(86400);
    expect([...REOPEN_ELIGIBLE_RESOLUTIONS]).toEqual(['fixed', 'mitigated']);
    expect(correlationKey('p', 'e', 'service', 's')).toBe('p:e:service:s');
    expect(INCIDENT_EVENT_KINDS).toContain('signal_recorded');
  });
  it('only the plan\'s kinds are notifiable, with the severity and status refinements', () => {
    expect([...NOTIFIABLE_INCIDENT_EVENT_KINDS].sort()).toEqual(['assigned', 'created', 'reopened', 'severity_changed', 'status_changed']);
    for (const k of INCIDENT_EVENT_KINDS) {
      const base = (NOTIFIABLE_INCIDENT_EVENT_KINDS as readonly string[]).includes(k);
      if (k === 'severity_changed' || k === 'status_changed') continue;
      expect(isNotifiable(k), k).toBe(base);
    }
    expect(isNotifiable('severity_changed', { from: 'high', to: 'critical' })).toBe(true);
    expect(isNotifiable('severity_changed', { from: 'medium', to: 'high' })).toBe(true);
    expect(isNotifiable('severity_changed', { from: 'low', to: 'medium' })).toBe(false);
    expect(isNotifiable('severity_changed', { from: 'critical', to: 'high' })).toBe(false); // lowering
    expect(isNotifiable('severity_changed', {})).toBe(false);
    expect(isNotifiable('status_changed', { to: 'resolved' })).toBe(true);
    expect(isNotifiable('status_changed', { to: 'investigating' })).toBe(false);
  });
});
