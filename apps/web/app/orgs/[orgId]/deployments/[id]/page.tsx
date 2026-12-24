import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ApiError } from '../../../../../lib/api-core';
import { DeploymentDetailView } from '../../../../../components/deployment-detail';
import { DeploymentImpactPanel } from '../../../../../components/deployment-impact';
import { WINDOWS, getDeployment, getImpact } from '../api';

export const dynamic = 'force-dynamic';

export default async function DeploymentDetailPage({ params, searchParams }: { params: Promise<{ orgId: string; id: string }>; searchParams: Promise<{ window_minutes?: string }> }) {
  const { orgId, id } = await params;
  const w = Number((await searchParams).window_minutes);
  const windowMinutes = (WINDOWS as readonly number[]).includes(w) ? w : 30;
  let detail; let impact;
  try {
    detail = await getDeployment(orgId, id);
    impact = await getImpact(orgId, id, windowMinutes);
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return (
      <>
        <p><Link href={`/orgs/${orgId}/deployments`}>&larr; All deployments</Link></p>
        <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view this deployment.' : 'Could not load this deployment. Is the API running?'}</div>
      </>
    );
  }
  return (
    <>
      <p><Link href={`/orgs/${orgId}/deployments`}>&larr; All deployments</Link></p>
      <DeploymentDetailView orgId={orgId} detail={detail} />
      <DeploymentImpactPanel orgId={orgId} deploymentId={id} impact={impact} />
    </>
  );
}
