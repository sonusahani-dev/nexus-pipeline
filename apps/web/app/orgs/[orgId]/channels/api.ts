// Server-side API access of the channel pages. Reads use sessionGet (cookie forwarded, 401 redirects to login); mutations go through channelRequest, which is the rules
// pages' request helper (same-origin check, per-request CSRF token fetched server-side, cookie forwarded, structured problem+json errors). No token reaches the browser.
// The API returns METADATA ONLY on every read: nothing here can show a webhook URL, a signing secret or a recipient list, because the API never sends them.
import { sessionGet } from '../../../../lib/server';
import { ruleRequest, type RuleCallResult } from '../rules/api';

const enc = encodeURIComponent;

export interface ChannelDto {
  id: string; type: 'email' | 'webhook'; name: string; project_id: string | null; display_hint: string; min_severity: string; event_kinds: string[];
  enabled: boolean; disabled_reason: string | null; health: 'healthy' | 'failing' | 'disabled'; consecutive_failures: number;
  last_success_at: string | null; last_failure_at: string | null; created_at: string; updated_at: string; version: number;
}
export interface DeliveryDto {
  id: string; kind: string; event_type: string; subject_type: string | null; subject_id: string | null; state: string; attempts: number; next_attempt_at: string | null;
  last_error: string | null; last_http_status: number | null; skip_reason: string | null; created_at: string; updated_at: string; sent_at: string | null;
}
export interface MemberOption { userId: string; name: string; email: string }
export interface ChannelOption { id: string; name: string; type: string; enabled: boolean }

export const listChannels = (orgId: string): Promise<{ items: ChannelDto[] }> => sessionGet(`/orgs/${enc(orgId)}/channels`);
export const getChannel = (orgId: string, id: string): Promise<ChannelDto> => sessionGet(`/orgs/${enc(orgId)}/channels/${enc(id)}`);
export const listDeliveries = (orgId: string, id: string): Promise<{ items: DeliveryDto[]; next_cursor: string | null }> => sessionGet(`/orgs/${enc(orgId)}/channels/${enc(id)}/deliveries?limit=50`);

/** Channels offered by the rule form picker: failure to load (a role without channel.read, an API error) simply means "none available". */
export async function listChannelOptions(orgId: string): Promise<ChannelOption[]> {
  try {
    return (await listChannels(orgId)).items.map((c) => ({ id: c.id, name: c.name, type: c.type, enabled: c.enabled }));
  } catch {
    return [];
  }
}

export const channelRequest = ruleRequest;
export type ChannelCallResult<T = unknown> = RuleCallResult<T>;
