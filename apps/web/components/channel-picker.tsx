'use client';
import type { ChannelOption } from '../app/orgs/[orgId]/channels/api';

/**
 * Channel picker of the rule form (plan B3.4). Enabled when the organization has channels the viewer may read; otherwise the caller keeps the disabled placeholder.
 * Shows names and types only (channel.read is metadata-only: no URL, recipient or secret exists in these options).
 */
export function ChannelPicker({ channels, selected, onChange, disabled }: { channels: ChannelOption[]; selected: string[]; onChange: (ids: string[]) => void; disabled?: boolean }) {
  return (
    <div className="field" role="group" aria-label="Notification channels">
      <span>Notification channels</span>
      {channels.map((c) => (
        <label key={c.id}>
          <input
            type="checkbox" name="channel_ids" value={c.id} disabled={disabled} checked={selected.includes(c.id)}
            onChange={(e) => onChange(e.target.checked ? [...new Set([...selected, c.id])] : selected.filter((x) => x !== c.id))}
          /> {c.name} <span className="muted">({c.type}{c.enabled ? '' : ', disabled'})</span>
        </label>
      ))}
      <span className="muted">Selected channels are notified whenever the rule fires. Up to 10.</span>
    </div>
  );
}
