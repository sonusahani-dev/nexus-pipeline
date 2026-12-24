'use client';
import { useEffect, useRef, useState, useTransition } from 'react';
import { can, type Role } from '../lib/rbac';
import { ERROR_LABEL, STATE_LABEL } from '../app/orgs/[orgId]/channels/form-logic';
import type { ChannelActionState, DeliveryStatus } from '../app/actions/channels';
import { SecretOnce } from './channel-form';

export interface ChannelControlActions {
  toggle: (enabled: boolean) => Promise<ChannelActionState>;
  remove: () => Promise<ChannelActionState>;
  test: () => Promise<ChannelActionState>;
  rotate?: () => Promise<ChannelActionState>;
  status: (deliveryId: string) => Promise<DeliveryStatus | null>;
}

/** Enable/disable, test send (with polling of the delivery), rotate secret and delete. Rendered ONLY for roles holding `channel.manage` (the API enforces it as well). */
export function ChannelControls({ role, enabled, type, actions }: { role: Role; enabled: boolean; type: 'email' | 'webhook'; actions: ChannelControlActions }) {
  const [state, setState] = useState<ChannelActionState>({});
  const [secret, setSecret] = useState<string | null>(null);
  const [poll, setPoll] = useState<DeliveryStatus | null>(null);
  const [pending, start] = useTransition();
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  if (!can(role, 'channel.manage')) return null;

  const watch = (deliveryId: string, tries = 0) => {
    timer.current = setTimeout(async () => {
      const s = await actions.status(deliveryId);
      setPoll(s);
      if (s && ['queued', 'sending', 'retrying'].includes(s.state) && tries < 30) watch(deliveryId, tries + 1);
    }, 1500);
  };
  const run = (fn: () => Promise<ChannelActionState>, after?: (r: ChannelActionState) => void) => start(async () => {
    const r = await fn();
    setState(r);
    if (r.signingSecret) setSecret(r.signingSecret);
    after?.(r);
  });

  return (
    <div className="channel-controls">
      <button type="button" disabled={pending} onClick={() => run(() => actions.toggle(!enabled))}>{enabled ? 'Disable channel' : 'Enable channel'}</button>{' '}
      <button type="button" disabled={pending || !enabled} onClick={() => { setPoll(null); run(actions.test, (r) => { if (r.deliveryId) watch(r.deliveryId); }); }}>Send test</button>{' '}
      {type === 'webhook' && actions.rotate && (
        <><button type="button" disabled={pending} onClick={() => { if (typeof window === 'undefined' || window.confirm('Rotate the signing secret? The current secret stops working immediately.')) run(actions.rotate!); }}>Rotate secret</button>{' '}</>
      )}
      <button type="button" className="danger" disabled={pending} onClick={() => { if (typeof window === 'undefined' || window.confirm('Delete this channel? Its secrets are wiped and rules stop notifying it.')) run(actions.remove); }}>Delete channel</button>
      {state.error && <div className="error" role="alert">{state.error}</div>}
      {state.ok && <p className="ok" role="status">{state.ok}</p>}
      {poll && (
        <p role="status" aria-label="Test result">
          Test delivery: <strong>{STATE_LABEL[poll.state] ?? poll.state}</strong> after {poll.attempts} attempt{poll.attempts === 1 ? '' : 's'}
          {poll.lastError ? `: ${ERROR_LABEL[poll.lastError] ?? poll.lastError}` : ''}{poll.lastHttpStatus ? ` (HTTP ${poll.lastHttpStatus})` : ''}
        </p>
      )}
      {secret && <SecretOnce secret={secret} onDismiss={() => setSecret(null)} />}
    </div>
  );
}
