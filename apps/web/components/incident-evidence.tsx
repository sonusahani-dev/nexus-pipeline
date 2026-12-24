'use client';
import Link from 'next/link';
import { useState, useTransition } from 'react';
import { can, type Role } from '../lib/rbac';
import { absoluteTime, errorGroupHref } from '../app/orgs/[orgId]/incidents/logic';
import { deploymentLinkView, evidenceText, reasonLabel } from '../app/orgs/[orgId]/incidents/evidence';
import type { IncidentLink, RelatedCandidate } from '../app/orgs/[orgId]/incidents/api';
import type { IncidentActionState } from '../app/actions/incidents';
import { DeploymentCard } from './deployment-card';

export interface EvidenceActions {
  attach: (expectedVersion: number, groupId: string) => Promise<IncidentActionState>;
  remove: (linkId: string) => Promise<IncidentActionState>;
}

function Why({ link }: { link: IncidentLink }) {
  return (
    <div className="muted">
      Why: {reasonLabel(link.reason)}{link.correlator ? ` (${link.correlator}${link.correlator_version ? ` v${link.correlator_version}` : ''})` : ''}. {evidenceText(link)}
    </div>
  );
}

/**
 * Evidence of the incident detail page: every link with its reason, correlator version and evidence text; deployment links as DeploymentCard; the read-only
 * "Possibly related" suggestions with an Attach button; manual attach and remove for incident.manage (the API enforces the permission and the version).
 * Everything from the API is rendered as text nodes.
 */
export function IncidentEvidence({ orgId, role, version, links, candidates, actions }: {
  orgId: string; role: Role; version: number; links: IncidentLink[]; candidates: RelatedCandidate[]; actions: EvidenceActions;
}) {
  const [state, setState] = useState<IncidentActionState>({});
  const [groupId, setGroupId] = useState('');
  const [pending, start] = useTransition();
  const manage = can(role, 'incident.manage');
  const run = (fn: () => Promise<IncidentActionState>, after?: () => void) => start(async () => { const r = await fn(); setState(r); if (r.ok) after?.(); });
  const active = links.filter((l) => !l.removed_at);
  const deployments = active.filter((l) => l.kind === 'deployment');
  const others = active.filter((l) => l.kind !== 'deployment');
  const removeButton = (l: IncidentLink) => manage && (
    <button type="button" className="danger" disabled={pending} onClick={() => run(() => actions.remove(l.id))}>Remove link</button>
  );
  return (
    <div>
      {active.length === 0 && <div className="empty">No linked evidence.</div>}
      {others.length > 0 && (
        <ul aria-label="Linked evidence">
          {others.map((l) => (
            <li key={l.id}>
              <span className="pill">{l.kind.replace(/_/g, ' ')}</span>{' '}
              {l.kind === 'error_group' && l.ref_id ? <Link href={errorGroupHref(orgId, l.ref_id)}>{l.ref_text || l.ref_id}</Link> : <span>{l.ref_text || l.ref_id}</span>}
              <Why link={l} />
              <div className="muted">linked {absoluteTime(l.added_at)} by {l.added_by_type}</div>
              {removeButton(l)}
            </li>
          ))}
        </ul>
      )}
      {deployments.map((l) => {
        const v = deploymentLinkView(l);
        if (!v) return null;
        return (
          <DeploymentCard key={l.id} orgId={orgId} suspects={[v]} heading="Linked deployment">
            {() => (<><Why link={l} />{removeButton(l)}</>)}
          </DeploymentCard>
        );
      })}
      <section aria-label="Possibly related">
        <h3>Possibly related</h3>
        <p className="muted">Error groups that started within a minute of this incident and are not linked to any open incident. Suggestions only: nothing is attached until a person does it.</p>
        {candidates.length === 0 && <div className="empty">No suggestions.</div>}
        <ul>
          {candidates.map((c) => (
            <li key={c.group.id}>
              <Link href={errorGroupHref(orgId, c.group.id)}>{c.group.type}</Link> {c.group.title ?? ''}
              <div className="muted">
                {c.group.service_name ?? 'unknown service'} · {c.group.occurrence_count} events · first seen {absoluteTime(c.group.first_seen_at)} ({Math.abs(Math.round(c.onset_delta_seconds))} s {c.onset_delta_seconds < 0 ? 'before' : 'after'} the incident began)
              </div>
              {manage && <button type="button" disabled={pending} onClick={() => run(() => actions.attach(version, c.group.id))}>Attach</button>}
            </li>
          ))}
        </ul>
      </section>
      {manage && (
        <form onSubmit={(e) => { e.preventDefault(); run(() => actions.attach(version, groupId.trim()), () => setGroupId('')); }}>
          <label>Attach an error group by id{' '}
            <input name="group_id" value={groupId} maxLength={36} required placeholder="error group id" onChange={(e) => setGroupId(e.target.value)} />
          </label>{' '}
          <button type="submit" disabled={pending}>Attach</button>
        </form>
      )}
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
