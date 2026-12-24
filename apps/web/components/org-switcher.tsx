'use client';
import { useRouter } from 'next/navigation';
import { useTransition } from 'react';
import { Select } from './ui';

/** Switching = navigate, then ask the API to remember the organization (server action POSTs /activate). */
export function OrgSwitcher({ orgs, current, activate }: { orgs: { id: string; name: string }[]; current: string; activate: (orgId: string) => Promise<void> }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <div className="org-switcher">
      <label className="muted">Organization{' '}
        <Select value={current} disabled={pending} aria-label="Organization" onChange={(e) => {
          const id = e.target.value;
          start(async () => { await activate(id); router.push(`/orgs/${encodeURIComponent(id)}/errors`); });
        }}>
          {!orgs.some((o) => o.id === current) && <option value={current}>(unknown)</option>}
          {orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
        </Select>
      </label>
      <a href="/orgs/new" className="nx-pill-action">New</a>
    </div>
  );
}
