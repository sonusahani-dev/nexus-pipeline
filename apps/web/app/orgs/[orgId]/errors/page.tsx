import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ApiError, listErrors } from '../../../../lib/api';
import { ErrorsTable } from '../../../../components/errors-table';

export const dynamic = 'force-dynamic';

export default async function ErrorsPage({ params, searchParams }: { params: Promise<{ orgId: string }>; searchParams: Promise<{ cursor?: string }> }) {
  const { orgId } = await params;
  const { cursor } = await searchParams;
  let page;
  try {
    page = await listErrors(orgId, cursor); // a 401 redirects to login inside the client
  } catch (e) {
    if (e instanceof ApiError && e.notFound) notFound();
    return (
      <>
        <h1>Errors</h1>
        <div className="error" role="alert">{e instanceof ApiError && e.forbidden ? 'You do not have permission to view errors.' : `Could not load errors${e instanceof ApiError ? ` (${e.status})` : ''}. Is the API running?`}</div>
      </>
    );
  }
  return (
    <>
      <h1>Errors</h1>
      <ErrorsTable orgId={orgId} items={page.items} />
      {page.nextCursor && <p><Link href={`/orgs/${orgId}/errors?cursor=${encodeURIComponent(page.nextCursor)}`}>Older errors</Link></p>}
    </>
  );
}
