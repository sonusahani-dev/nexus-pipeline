'use client';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

export interface OrgNavLinkItem {
  href: string;
  label: string;
}

export function OrgNavLinks({ orgId, items }: { orgId: string; items: OrgNavLinkItem[] }) {
  const pathname = usePathname();
  const base = `/orgs/${encodeURIComponent(orgId)}`;

  return (
    <div className="subnav-links" role="navigation" aria-label="Organization sections">
      {items.map((n) => {
        const target = `${base}/${n.href}`;
        const active = pathname === target || pathname.startsWith(`${target}/`);
        return (
          <Link
            key={n.href}
            href={target}
            aria-current={active ? 'page' : undefined}
            className={active ? 'is-active' : undefined}
          >
            {n.label}
          </Link>
        );
      })}
    </div>
  );
}
