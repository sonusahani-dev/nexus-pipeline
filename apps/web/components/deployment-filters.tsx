import type { ProjectOption } from '../app/orgs/[orgId]/deployments/api';
import { STATUSES } from '../app/orgs/[orgId]/deployments/api';

export interface DeploymentFilterValues { project: string; environment: string; status: string; release: string }

/** A plain GET form: filters live in the URL (shareable, no client state, no mutation). */
export function DeploymentFilters({ orgId, projects, values }: { orgId: string; projects: ProjectOption[]; values: DeploymentFilterValues }) {
  const envs = projects.filter((p) => !values.project || p.id === values.project).flatMap((p) => p.environments.map((e) => ({ id: e.id, label: projects.length > 1 ? `${p.name} / ${e.name}` : e.name })));
  return (
    <form method="get" action={`/orgs/${orgId}/deployments`} className="filters" aria-label="Deployment filters">
      <label>Project <select name="project" defaultValue={values.project}><option value="">All</option>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>{' '}
      <label>Environment <select name="environment" defaultValue={values.environment}><option value="">All</option>{envs.map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}</select></label>{' '}
      <label>Status <select name="status" defaultValue={values.status}><option value="">All</option>{STATUSES.map((s) => <option key={s} value={s}>{s.replace('_', ' ')}</option>)}</select></label>{' '}
      <label>Release <input type="text" name="release" defaultValue={values.release} maxLength={128} /></label>{' '}
      <button type="submit">Apply</button>
    </form>
  );
}
