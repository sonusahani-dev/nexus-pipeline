'use client';
import { useState, useTransition } from 'react';
import { Button, Input, Select } from './ui';
import { can, type Role } from '../lib/rbac';
import { RESOLUTION_TYPES, SEVERITIES, SUPPRESSION_MAX_S, type IncidentStatus } from '../lib/incidents';
import { needsDialog, offeredTransitions, suppressUntil, transitionLabel, validateTransition, type TransitionForm } from '../app/orgs/[orgId]/incidents/logic';
import type { IncidentActionState } from '../app/actions/incidents';

export interface IncidentControlActions {
  transition: (expectedVersion: number, form: TransitionForm) => Promise<IncidentActionState>;
  assign: (expectedVersion: number, userId: string | null) => Promise<IncidentActionState>;
  setSeverity: (expectedVersion: number, severity: string) => Promise<IncidentActionState>;
  suppress: (expectedVersion: number, untilIso: string, reason: string) => Promise<IncidentActionState>;
  unsuppress: (expectedVersion: number) => Promise<IncidentActionState>;
}
export interface AssignableMember { userId: string; name: string; email: string }

/** Transition dialog: collects the resolution (type + note) or the postmortem. Rendered inline, all fields are plain inputs. */
export function TransitionDialog({ to, onSubmit, onCancel, pending }: { to: IncidentStatus; onSubmit: (f: TransitionForm) => void; onCancel: () => void; pending?: boolean }) {
  const [type, setType] = useState('');
  const [note, setNote] = useState('');
  const [postmortem, setPostmortem] = useState('');
  const [error, setError] = useState<string | undefined>();
  return (
    <form role="dialog" aria-label={to === 'resolved' ? 'Resolve incident' : 'Postmortem'} onSubmit={(e) => {
      e.preventDefault();
      const f: TransitionForm = { to, resolutionType: type, resolutionNote: note, postmortem };
      const bad = validateTransition(f);
      if (bad) { setError(bad); return; }
      setError(undefined);
      onSubmit(f);
    }}>
      {to === 'resolved' && (
        <>
          <label>Resolution type{' '}
            <Select name="resolution_type" value={type} required onChange={(e) => setType(e.target.value)}>
              <option value="">choose...</option>
              {RESOLUTION_TYPES.map((r) => <option key={r} value={r}>{r}</option>)}
            </Select>
          </label>
          <label>Resolution note <textarea name="resolution_note" value={note} maxLength={4000} required onChange={(e) => setNote(e.target.value)} /></label>
        </>
      )}
      {to === 'postmortem' && <label>Postmortem <textarea name="postmortem" value={postmortem} maxLength={20000} required onChange={(e) => setPostmortem(e.target.value)} /></label>}
      {error && <div className="error" role="alert">{error}</div>}
      <button type="submit" disabled={pending}>{to === 'resolved' ? 'Resolve' : 'Save postmortem'}</button>{' '}
      <button type="button" onClick={onCancel}>Cancel</button>
    </form>
  );
}

/** Header controls of the incident detail page. Mutating controls exist ONLY for roles holding incident.manage (the API enforces it as well). */
export function IncidentControls({ role, status, severity, version, assigneeId, suppressed, suppressedUntil, members, actions }: {
  role: Role; status: IncidentStatus; severity: string; version: number; assigneeId: string | null; suppressed: boolean; suppressedUntil: string | null;
  members: AssignableMember[]; actions: IncidentControlActions;
}) {
  const [dialog, setDialog] = useState<IncidentStatus | null>(null);
  const [state, setState] = useState<IncidentActionState>({});
  const [reason, setReason] = useState('');
  const [hours, setHours] = useState('1');
  const [pending, start] = useTransition();
  if (!can(role, 'incident.manage')) return <p className="muted">Read-only access: you can view this incident but not change it.</p>;
  const run = (fn: () => Promise<IncidentActionState>) => start(async () => { const r = await fn(); setState(r); if (r.ok) setDialog(null); });
  const targets = offeredTransitions(status, role);
  return (
    <div>
      <div role="group" aria-label="Status transitions">
        {targets.length === 0 && <span className="muted">No further status changes (terminal).</span>}
        {targets.map((to) => (
          <button key={to} type="button" disabled={pending} onClick={() => (needsDialog(to) ? setDialog(to) : run(() => actions.transition(version, { to })))}>{transitionLabel(status, to)}</button>
        ))}
      </div>
      {dialog && <TransitionDialog to={dialog} pending={pending} onCancel={() => setDialog(null)} onSubmit={(f) => run(() => actions.transition(version, f))} />}
      <p>
        <label>Severity{' '}
          <Select value={severity} disabled={pending} onChange={(e) => run(() => actions.setSeverity(version, e.target.value))}>
            {SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
          </Select>
        </label>{' '}
        <label>Assignee{' '}
          <Select value={assigneeId ?? ''} disabled={pending} onChange={(e) => run(() => actions.assign(version, e.target.value || null))}>
            <option value="">unassigned</option>
            {members.map((m) => <option key={m.userId} value={m.userId}>{m.name || m.email}</option>)}
          </Select>
        </label>
      </p>
      <div>
        {suppressed ? (
          <Button type="button" variant="secondary" disabled={pending} onClick={() => run(() => actions.unsuppress(version))}>Remove suppression{suppressedUntil ? ` (until ${suppressedUntil})` : ''}</Button>
        ) : (
          <form onSubmit={(e) => { e.preventDefault(); run(() => actions.suppress(version, suppressUntil(Number(hours)), reason)); }}>
            <label>Suppress notifications for{' '}
              <Select value={hours} onChange={(e) => setHours(e.target.value)}>
                {[1, 4, 12, SUPPRESSION_MAX_S / 3600].map((h) => <option key={h} value={String(h)}>{h} h</option>)}
              </Select>
            </label>{' '}
            <Input name="reason" placeholder="reason" value={reason} maxLength={500} required onChange={(e) => setReason(e.target.value)} aria-label="Suppression reason" />{' '}
            <Button type="submit" disabled={pending}>Suppress</Button>
          </form>
        )}
      </div>
      {state.error && (
        <div className="error" role="alert">
          {state.error}
          {state.conflict && <> <button type="button" onClick={() => { if (typeof window !== 'undefined') window.location.reload(); }}>Reload</button></>}
        </div>
      )}
      {state.ok && <p className="ok" role="status">{state.ok}</p>}
    </div>
  );
}
