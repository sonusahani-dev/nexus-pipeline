import { timeAgo } from '../lib/format';
import { ERROR_LABEL, SKIP_LABEL, STATE_LABEL } from '../app/orgs/[orgId]/channels/form-logic';
import type { DeliveryDto } from '../app/orgs/[orgId]/channels/api';

/** Delivery history of one channel (the API returns the last 50): state, attempts, time and the GENERIC error code. Never a body, URL or secret. */
export function ChannelDeliveries({ items, now }: { items: DeliveryDto[]; now?: number }) {
  if (items.length === 0) return <div className="empty">No deliveries yet. Use "Send test" to try the channel.</div>;
  return (
    <table aria-label="Deliveries">
      <thead><tr><th>When</th><th>Event</th><th>State</th><th className="num">Attempts</th><th>Result</th></tr></thead>
      <tbody>
        {items.map((d) => (
          <tr key={d.id} data-state={d.state}>
            <td className="muted">{timeAgo(d.created_at, now)}</td>
            <td>{d.event_type}{d.kind === 'test' && <span className="pill">test</span>}</td>
            <td>{STATE_LABEL[d.state] ?? d.state}</td>
            <td className="num">{d.attempts}</td>
            <td className="muted">
              {d.state === 'delivered' && d.last_http_status ? `HTTP ${d.last_http_status}` : null}
              {d.state === 'delivered' && !d.last_http_status ? 'sent' : null}
              {(d.state === 'failed' || d.state === 'retrying') && (d.last_error ? `${ERROR_LABEL[d.last_error] ?? d.last_error}${d.last_http_status ? ` (HTTP ${d.last_http_status})` : ''}` : '-')}
              {d.state === 'retrying' && d.next_attempt_at ? ` , next try ${new Date(d.next_attempt_at).toISOString().slice(11, 19)} UTC` : null}
              {d.state === 'suppressed' && (d.skip_reason ? (SKIP_LABEL[d.skip_reason] ?? d.skip_reason) : 'skipped')}
              {(d.state === 'queued' || d.state === 'sending') && '-'}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
