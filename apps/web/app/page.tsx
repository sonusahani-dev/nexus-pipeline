import { redirect } from 'next/navigation';
import { listOrgs } from '../lib/api';

export const dynamic = 'force-dynamic';

export default async function Home() {
  const { items, lastOrgId } = await listOrgs();
  const target = items.find((o) => o.id === lastOrgId) ?? items[0];
  redirect(target ? `/orgs/${encodeURIComponent(target.id)}/errors` : '/orgs/new');
}
