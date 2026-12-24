import { INCIDENT_STATUSES, SEVERITIES } from '../lib/incidents';
import type { IncidentSummary } from '../app/orgs/[orgId]/incidents/api';

/** Open-incident counts from /incidents/summary. */
export function IncidentSummaryBar({ summary }: { summary: IncidentSummary }) {
  const open = INCIDENT_STATUSES.filter((s) => s !== 'resolved' && s !== 'postmortem');
  return (
    <div className="muted" aria-label="Open incidents summary">
      <span data-testid="summary-severity">{SEVERITIES.map((s) => `${s}: ${summary.open_by_severity[s] ?? 0}`).join('  ')}</span>
      {' | '}
      <span data-testid="summary-status">{open.map((s) => `${s}: ${summary.open_by_status[s] ?? 0}`).join('  ')}</span>
    </div>
  );
}
