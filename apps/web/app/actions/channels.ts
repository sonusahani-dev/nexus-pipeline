'use server';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { channelRequest, listDeliveries } from '../orgs/[orgId]/channels/api';
import { buildCreateBody, buildUpdateBody, describeChannelError, errorsByField, validateChannelForm, type ChannelFormValues, type FieldError } from '../orgs/[orgId]/channels/form-logic';

const enc = encodeURIComponent;

export interface ChannelActionState {
  error?: string;
  ok?: string;
  fields?: Record<string, string>;
  /** Present ONLY in the response to create and rotate-secret: the signing secret, shown once by the page and never stored in the browser. */
  signingSecret?: string;
  channelId?: string;
  deliveryId?: string;
}
export interface DeliveryStatus { state: string; attempts: number; lastError: string | null; lastHttpStatus: number | null; skipReason: string | null }

const fail = (r: { status: number; code?: string; message: string; errors?: FieldError[] }): ChannelActionState => {
  const d = describeChannelError(r.status, r.code, r.message, r.errors);
  return { error: d.message, fields: d.fields };
};

interface ChannelResponse { id: string; signing_secret?: string }

/** Creates a channel and returns its signing secret ONCE (webhooks). The page stays on the form so the secret can be copied before leaving. */
export async function createChannelAction(orgId: string, values: ChannelFormValues): Promise<ChannelActionState> {
  const local = validateChannelForm(values, false);
  if (local.length) return { error: 'Fix the highlighted fields.', fields: errorsByField(local) };
  const r = await channelRequest<ChannelResponse>(`/orgs/${enc(orgId)}/channels`, 'POST', buildCreateBody(values));
  if (!r.ok) return fail(r);
  revalidatePath(`/orgs/${orgId}/channels`);
  return { ok: 'Channel created.', channelId: r.data.id, ...(r.data.signing_secret ? { signingSecret: r.data.signing_secret } : {}) };
}

export async function updateChannelAction(orgId: string, channelId: string, values: ChannelFormValues): Promise<ChannelActionState> {
  const local = validateChannelForm(values, true);
  if (local.length) return { error: 'Fix the highlighted fields.', fields: errorsByField(local) };
  const r = await channelRequest(`/orgs/${enc(orgId)}/channels/${enc(channelId)}`, 'PATCH', buildUpdateBody(values));
  if (!r.ok) return fail(r);
  revalidatePath(`/orgs/${orgId}/channels`);
  revalidatePath(`/orgs/${orgId}/channels/${channelId}`);
  return { ok: 'Channel saved.' };
}

export async function toggleChannelAction(orgId: string, channelId: string, enabled: boolean): Promise<ChannelActionState> {
  const r = await channelRequest(`/orgs/${enc(orgId)}/channels/${enc(channelId)}`, 'PATCH', { enabled });
  if (!r.ok) return fail(r);
  revalidatePath(`/orgs/${orgId}/channels`);
  revalidatePath(`/orgs/${orgId}/channels/${channelId}`);
  return { ok: enabled ? 'Channel enabled.' : 'Channel disabled.' };
}

export async function deleteChannelAction(orgId: string, channelId: string): Promise<ChannelActionState> {
  const r = await channelRequest(`/orgs/${enc(orgId)}/channels/${enc(channelId)}`, 'DELETE');
  if (!r.ok) return fail(r);
  revalidatePath(`/orgs/${orgId}/channels`);
  redirect(`/orgs/${enc(orgId)}/channels`);
}

export async function testChannelAction(orgId: string, channelId: string): Promise<ChannelActionState> {
  const r = await channelRequest<{ delivery_id: string }>(`/orgs/${enc(orgId)}/channels/${enc(channelId)}/test`, 'POST', {});
  if (!r.ok) return fail(r);
  revalidatePath(`/orgs/${orgId}/channels/${channelId}`);
  return { ok: 'Test notification queued.', deliveryId: r.data.delivery_id };
}

export async function rotateSecretAction(orgId: string, channelId: string): Promise<ChannelActionState> {
  const r = await channelRequest<ChannelResponse>(`/orgs/${enc(orgId)}/channels/${enc(channelId)}/rotate-secret`, 'POST', {});
  if (!r.ok) return fail(r);
  revalidatePath(`/orgs/${orgId}/channels/${channelId}`);
  return { ok: 'Signing secret rotated. The previous secret no longer works.', ...(r.data.signing_secret ? { signingSecret: r.data.signing_secret } : {}) };
}

/** Polls one delivery (the test send) through the channel's delivery history; returns generic status fields only. */
export async function deliveryStatusAction(orgId: string, channelId: string, deliveryId: string): Promise<DeliveryStatus | null> {
  try {
    const page = await listDeliveries(orgId, channelId);
    const d = page.items.find((x) => x.id === deliveryId);
    return d ? { state: d.state, attempts: d.attempts, lastError: d.last_error, lastHttpStatus: d.last_http_status, skipReason: d.skip_reason } : null;
  } catch {
    return null;
  }
}
