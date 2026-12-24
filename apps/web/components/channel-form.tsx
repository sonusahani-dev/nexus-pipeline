'use client';
import { useState, useTransition } from 'react';
import {
  EVENT_KINDS, EVENT_KIND_LABELS, SEVERITIES, errorsByField, validateChannelForm, type ChannelFormValues, type ChannelType,
} from '../app/orgs/[orgId]/channels/form-logic';
import type { MemberOption } from '../app/orgs/[orgId]/channels/api';
import type { ChannelActionState } from '../app/actions/channels';

export interface ChannelFormActions {
  create?: (values: ChannelFormValues) => Promise<ChannelActionState>;
  update?: (values: ChannelFormValues) => Promise<ChannelActionState>;
}
export interface ChannelFormProps {
  orgId: string;
  initial: ChannelFormValues;
  members: MemberOption[];
  projects: Array<{ id: string; name: string }>;
  /** Present when editing: the type cannot change and the destination is never shown (the API never returns it). */
  editing?: { type: ChannelType; displayHint: string };
  /** Hides the controls for roles without `channel.manage` (the API enforces it anyway). */
  readOnly?: boolean;
  actions?: ChannelFormActions;
}

const Err = ({ errors, path }: { errors: Record<string, string>; path: string }) =>
  errors[path] ? <div className="error field-error" role="alert" data-field={path}>{errors[path]}</div> : null;

/**
 * The signing secret is displayed ONCE, right after creation or rotation. It lives in component state only (never in storage, URL or cookies) and is
 * gone on the next navigation. There is no way to display it again: the API never returns it.
 */
export function SecretOnce({ secret, onDismiss }: { secret: string; onDismiss?: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="secret-once" role="alert" aria-label="Signing secret">
      <p><strong>Copy your signing secret now.</strong> It is shown only once and cannot be retrieved later. If you lose it, rotate the secret.</p>
      <code data-testid="signing-secret">{secret}</code>{' '}
      <button type="button" onClick={() => { void navigator.clipboard?.writeText(secret).then(() => setCopied(true)); }}>{copied ? 'Copied' : 'Copy'}</button>
      {onDismiss && <>{' '}<button type="button" onClick={onDismiss}>I have saved it</button></>}
      <p className="muted">Use it to verify the X-Nexus-Signature header of every delivery (see the verification snippet on the channel page).</p>
    </div>
  );
}

export function ChannelForm({ orgId, initial, members, projects, editing, readOnly, actions }: ChannelFormProps) {
  const [v, setV] = useState<ChannelFormValues>(initial);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<{ kind: 'error' | 'ok'; text: string } | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const isEdit = editing !== undefined;
  const set = <K extends keyof ChannelFormValues>(k: K, val: ChannelFormValues[K]) => setV((cur) => ({ ...cur, [k]: val }));
  const toggle = (list: string[], item: string, on: boolean) => (on ? [...new Set([...list, item])] : list.filter((x) => x !== item));

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    if (readOnly) return;
    const local = validateChannelForm(v, isEdit);
    if (local.length) { setFields(errorsByField(local)); setMessage({ kind: 'error', text: 'Fix the highlighted fields.' }); return; }
    setFields({}); setMessage(null);
    start(async () => {
      const r = isEdit ? await actions?.update?.(v) : await actions?.create?.(v);
      if (!r) return;
      setFields(r.fields ?? {});
      if (r.error) setMessage({ kind: 'error', text: r.error });
      else if (r.ok) {
        setMessage({ kind: 'ok', text: r.ok });
        if (r.signingSecret) setSecret(r.signingSecret);
        setV((cur) => ({ ...cur, url: '' })); // the destination is never kept in the page after saving
      }
    });
  };

  return (
    <form onSubmit={submit} className="form channel-form" aria-label={isEdit ? 'Edit channel' : 'New channel'} data-org={orgId}>
      {readOnly && <p className="muted" role="note">You can view this channel but not change it. Channels are managed by admins and owners.</p>}
      <fieldset disabled={readOnly || pending} style={{ border: 0, padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <label className="field">
          <span>Type</span>
          <select name="type" value={v.type} disabled={isEdit} onChange={(e) => set('type', e.target.value as ChannelType)}>
            <option value="webhook">Webhook (signed HTTPS POST)</option>
            <option value="email">Email (organization members)</option>
          </select>
        </label>
        <label className="field">
          <span>Name</span>
          <input name="name" value={v.name} maxLength={80} onChange={(e) => set('name', e.target.value)} />
          <Err errors={fields} path="name" />
        </label>

        {v.type === 'webhook' ? (
          <label className="field">
            <span>{isEdit ? 'New webhook URL' : 'Webhook URL'}</span>
            <input name="url" type="url" autoComplete="off" spellCheck={false} placeholder={isEdit ? 'Leave empty to keep the current destination' : 'https://hooks.example.com/nexus'} value={v.url} onChange={(e) => set('url', e.target.value)} />
            <span className="muted">{isEdit ? `Current destination: ${editing!.displayHint}. For your security the full URL is never shown again.` : 'Must be a public https address. Private networks, localhost and redirects are blocked.'}</span>
            <Err errors={fields} path="url" />
          </label>
        ) : (
          <div className="field" role="group" aria-label="Recipients">
            <span>Recipients</span>
            {members.length === 0 && <span className="muted">No members available.</span>}
            {members.map((m) => (
              <label key={m.userId}><input type="checkbox" name="recipient_user_ids" value={m.userId} checked={v.recipientUserIds.includes(m.userId)} onChange={(e) => set('recipientUserIds', toggle(v.recipientUserIds, m.userId, e.target.checked))} /> {m.name} <span className="muted">({m.email})</span></label>
            ))}
            <span className="muted">{isEdit ? `Currently: ${editing!.displayHint}. Select people only to replace the list. ` : ''}Only verified members of this organization can receive email, at most 10.</span>
            <Err errors={fields} path="recipient_user_ids" />
          </div>
        )}

        <label className="field">
          <span>Project</span>
          <select name="project_id" value={v.projectId} onChange={(e) => set('projectId', e.target.value)}>
            <option value="">All projects</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label className="field">
          <span>Minimum severity</span>
          <select name="min_severity" value={v.minSeverity} onChange={(e) => set('minSeverity', e.target.value)}>
            {SEVERITIES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          <Err errors={fields} path="min_severity" />
        </label>
        <div className="field" role="group" aria-label="Events">
          <span>Notify on</span>
          {EVENT_KINDS.map((k) => (
            <label key={k}><input type="checkbox" name="event_kinds" value={k} checked={v.eventKinds.includes(k)} onChange={(e) => set('eventKinds', toggle(v.eventKinds, k, e.target.checked))} /> {EVENT_KIND_LABELS[k]}</label>
          ))}
          <Err errors={fields} path="event_kinds" />
        </div>
      </fieldset>

      {message && <div className={message.kind === 'error' ? 'error' : 'ok'} role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</div>}
      {secret && <SecretOnce secret={secret} onDismiss={() => setSecret(null)} />}
      {!readOnly && <div><button type="submit" disabled={pending}>{pending ? 'Working...' : isEdit ? 'Save changes' : 'Create channel'}</button></div>}
    </form>
  );
}
