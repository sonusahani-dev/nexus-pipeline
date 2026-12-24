import type { ReactNode } from 'react';
import Link from 'next/link';
import { listOrgs } from '../../../lib/api';
import { OrgSwitcher } from '../../../components/org-switcher';
import { ORG_NAV } from '../../../lib/nav';
import { can } from '../../../lib/rbac';
import { activateOrgAction } from '../../actions/orgs';

export const dynamic = 'force-dynamic';

export default async function OrgLayout({ children, params }: { children: ReactNode; params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const { items } = await listOrgs();
  const e = encodeURIComponent(orgId);
  const role = items.find((o) => o.id === orgId)?.role;
  return (
    <>
      <nav className="subnav">
        <OrgSwitcher orgs={items} current={orgId} activate={activateOrgAction} />
        {ORG_NAV.filter((n) => n.enabled && (!role || can(role, n.permission))).map((n) => (
          <Link key={n.href} href={`/orgs/${e}/${n.href}`}>{n.label}</Link>
        ))}
      </nav>
      {children}
    </>
  );
}
