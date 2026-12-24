import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ApiError, getError, listOrgs } from '../../../../../lib/api';
import { ErrorDetailView } from '../../../../../components/error-detail';

export const dynamic = 'force-dynamic';

export default async function ErrorDetailPage({ params }: { params: Promise<{ orgId: string; id: string }> }) {
  const { orgId, id } = await params;
  let detail;
  let role;
  try {
    detail = await getError(orgId, id);
    role = (await listOrgs()).items.find((o) => o.id === orgId)?.role;
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return (
      <>
        <p><Link href={`/orgs/${orgId}/errors`}>&larr; All errors</Link></p>
        <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view this error.' : 'Could not load this error. Is the API running?'}</div>
      </>
    );
  }
  return (
    <>
      <p><Link href={`/orgs/${orgId}/errors`}>&larr; All errors</Link></p>
      <ErrorDetailView detail={detail} orgId={orgId} {...(role ? { role } : {})} />
    </>
  );
}
