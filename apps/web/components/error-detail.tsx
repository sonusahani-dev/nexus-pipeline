import type { ErrorDetail, ErrorGroup } from '../lib/api';
import { attrValue, frameLine, timeAgo } from '../lib/format';
import { can, type Role } from '../lib/rbac';
import { setErrorStatusAction } from '../app/actions/errors';
import { ActionForm } from './action-form';

/** Lifecycle fields added by the status API (task 3.7); optional so older payloads still render. */
type Lifecycle = ErrorGroup & { regressed?: boolean; resolvedAt?: string | null; resolvedInRelease?: string | null; ignoredUntil?: string | null };

/** Resolve / reopen / ignore (incident.manage). Rendered only for roles that hold the permission; the API enforces it regardless. */
function StatusControls({ orgId, group }: { orgId: string; group: Lifecycle }) {
  const hidden = (status: string) => (
    <>
      <input type="hidden" name="orgId" value={orgId} />
      <input type="hidden" name="id" value={group.id} />
      <input type="hidden" name="status" value={status} />
    </>
  );
  return (
    <section className="card" aria-label="Status">
      {group.status === 'unresolved' && (
        <>
          <ActionForm action={setErrorStatusAction} submit="Resolve" inline>
            {hidden('resolved')}
            <input type="text" name="resolvedInRelease" placeholder="Resolved in release (optional)" maxLength={200} aria-label="Resolved in release" />
          </ActionForm>
          <ActionForm action={setErrorStatusAction} submit="Ignore" inline>{hidden('ignored')}</ActionForm>
        </>
      )}
      {(group.status === 'resolved' || group.status === 'ignored') && <ActionForm action={setErrorStatusAction} submit="Reopen" inline>{hidden('unresolved')}</ActionForm>}
    </section>
  );
}

/** Plain-text rendering only (SECURITY: stack traces, messages and attributes come from customer applications). */
export function ErrorDetailView({ detail, now, orgId, role }: { detail: ErrorDetail; now?: number; orgId?: string; role?: Role }) {
  const { events } = detail;
  const group: Lifecycle = detail.group;
  const latest = events[0];
  return (
    <>
      <h1>
        {group.type}
        {group.regressed && group.status === 'unresolved' ? <> <span className="pill" title="Resolved earlier, then seen again">Regressed</span></> : null}
      </h1>
      <p className="muted">Status: <span className="pill">{group.status}</span>{group.status === 'resolved' && group.resolvedInRelease ? ` in release ${group.resolvedInRelease}` : ''}</p>
      {orgId && role && can(role, 'incident.manage') && <StatusControls orgId={orgId} group={group} />}
      <p className="title">{group.title}</p>
      <p className="muted">
        {group.service} · {group.environment} · {group.occurrenceCount} events · first seen {timeAgo(group.firstSeenAt, now)} · last seen {timeAgo(group.lastSeenAt, now)}
        {group.culprit ? ` · ${group.culprit}` : ''}
      </p>
      <p className="muted" aria-label="Releases">
        First seen in release {group.firstSeenRelease ? <span className="pill">{group.firstSeenRelease}</span> : 'unknown'}
        {group.lastSeenRelease && group.lastSeenRelease !== group.firstSeenRelease ? <> · latest release <span className="pill">{group.lastSeenRelease}</span></> : null}
      </p>
      {latest?.frames && latest.frames.length > 0 && (
        <section className="card" aria-label="Stack trace">
          <pre>{latest.frames.map((f, i) => <div key={i} className={f.in_app ? 'inapp' : 'lib'}>{f.in_app ? '▸ ' : '  '}{frameLine(f)}{'\n'}</div>)}</pre>
        </section>
      )}
      <h2>Recent events</h2>
      {events.map((e) => (
        <section className="card" key={e.id}>
          <div><strong>{e.severity}</strong> · <span title={e.occurredAt}>{timeAgo(e.occurredAt, now)}</span>{e.release ? ` · release ${e.release}` : ''}{e.handled ? ' · handled' : ' · unhandled'}</div>
          <pre>{e.message}</pre>
          {Object.keys(e.attributes ?? {}).length > 0 && <pre className="muted">{Object.entries(e.attributes).map(([k, v]) => `${k}: ${attrValue(v)}`).join('\n')}</pre>}
        </section>
      ))}
    </>
  );
}
