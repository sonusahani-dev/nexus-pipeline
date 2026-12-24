import { INCIDENT_STATUSES, SEVERITIES } from '../lib/incidents';
import type { ListFilters } from '../app/orgs/[orgId]/incidents/logic';
import { Button, Input, Select } from './ui';

/** GET form: the filters live in the URL, so the page stays a server component and links are shareable. Free text is an input value, never markup. */
export function IncidentFilters({ orgId, filters, environments }: { orgId: string; filters: ListFilters; environments: Array<{ id: string; name: string }> }) {
  return (
    <form method="get" action={`/orgs/${encodeURIComponent(orgId)}/incidents`} aria-label="Incident filters">
      <Select name="status" defaultValue={filters.status?.[0] ?? ''} aria-label="Status">
        <option value="">any status</option>
        {INCIDENT_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
      </Select>{' '}
      <Select name="severity" defaultValue={filters.severity?.[0] ?? ''} aria-label="Severity">
        <option value="">any severity</option>
        {SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
      </Select>{' '}
      <Select name="environment_id" defaultValue={filters.environment_id ?? ''} aria-label="Environment">
        <option value="">any environment</option>
        {environments.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
      </Select>{' '}
      <Select name="assignee" defaultValue={filters.assignee ?? ''} aria-label="Assignee">
        <option value="">anyone</option>
        <option value="me">assigned to me</option>
        <option value="unassigned">unassigned</option>
      </Select>{' '}
      <Input name="service_id" placeholder="service id" defaultValue={filters.service_id ?? ''} aria-label="Service id" />{' '}
      <Input name="q" placeholder="title or #number" defaultValue={filters.q ?? ''} aria-label="Search" />{' '}
      <Select name="sort" defaultValue={filters.sort ?? 'opened'} aria-label="Sort">
        <option value="opened">newest first</option>
        <option value="severity">most severe first</option>
      </Select>{' '}
      <Button type="submit">Apply</Button>
    </form>
  );
}
