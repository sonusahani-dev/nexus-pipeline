import type { ReactNode } from 'react';
import { listOrgs } from '../../../lib/api';
import { OrgSwitcher } from '../../../components/org-switcher';
import { OrgNavLinks } from '../../../components/org-nav-links';
import { ORG_NAV } from '../../../lib/nav';
import { can } from '../../../lib/rbac';
import { activateOrgAction } from '../../actions/orgs';

export const dynamic = 'force-dynamic';

export default async function OrgLayout({ children, params }: { children: ReactNode; params: Promise<{ orgId: string }> }) {
  const { orgId } = await params;
  const { items } = await listOrgs();
  const role = items.find((o) => o.id === orgId)?.role;
  const navItems = ORG_NAV.filter((n) => n.enabled && (!role || can(role, n.permission))).map((n) => ({
    href: n.href,
    label: n.label,
  }));
  return (
    <>
      <nav className="subnav" aria-label="Organization navigation">
        <OrgSwitcher orgs={items} current={orgId} activate={activateOrgAction} />
        <OrgNavLinks orgId={orgId} items={navItems} />
      </nav>
      {children}
    </>
  );
}
