'use client';
import { useState, useTransition } from 'react';
import { can, type Role } from '../lib/rbac';
import type { RuleActionState } from '../app/actions/rules';

/** Enable/disable and delete controls of the rule detail page. Rendered ONLY for roles holding `rule.manage` (the API enforces it as well). */
export function RuleControls({ role, enabled, version, toggle, remove }: {
  role: Role;
  enabled: boolean;
  version: number;
  toggle: (expectedVersion: number, enabled: boolean) => Promise<RuleActionState>;
  remove: () => Promise<RuleActionState>;
}) {
  const [state, setState] = useState<RuleActionState>({});
  const [pending, start] = useTransition();
  if (!can(role, 'rule.manage')) return null;
  return (
    <div>
      <button type="button" disabled={pending} onClick={() => start(async () => setState(await toggle(version, !enabled)))}>{enabled ? 'Disable rule' : 'Enable rule'}</button>{' '}
      <button type="button" className="danger" disabled={pending} onClick={() => { if (typeof window === 'undefined' || window.confirm('Delete this rule? Its firing history is kept.')) start(async () => setState(await remove())); }}>Delete rule</button>
      {state.error && <div className="error" role="alert">{state.error}</div>}
      {state.ok && <p className="ok" role="status">{state.ok}</p>}
    </div>
  );
}
