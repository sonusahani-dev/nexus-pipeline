'use server';
import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { ruleRequest } from '../orgs/[orgId]/rules/api';
import { describeRuleError, type FieldError, type RuleFormValues, buildCreateRequest, buildUpdateRequest, validateForm, errorsByField } from '../orgs/[orgId]/rules/form-logic';

const enc = encodeURIComponent;

export interface RuleActionState {
  error?: string;
  ok?: string;
  /** path (as in the API's errors[]) -> message */
  fields?: Record<string, string>;
}
export interface TestResult { environment_id: string; would_fire: boolean; observed_value: number | null; window_start: string; window_end: string; sample_group_ids: string[]; reason?: string }
export interface TestActionState { error?: string; results?: TestResult[] }

const fail = (r: { status: number; code?: string; message: string; errors?: FieldError[] }): RuleActionState => {
  const d = describeRuleError(r.status, r.code, r.message, r.errors);
  return { error: d.message, fields: d.fields };
};

/** Creates a rule, then goes to its detail page. Client-side validation is repeated here; the API remains the authority. */
export async function createRuleAction(orgId: string, values: RuleFormValues): Promise<RuleActionState> {
  const local = validateForm(values);
  if (local.length) return { error: 'Fix the highlighted fields.', fields: errorsByField(local) };
  const r = await ruleRequest<{ id: string }>(`/orgs/${enc(orgId)}/rules`, 'POST', buildCreateRequest(values));
  if (!r.ok) return fail(r);
  revalidatePath(`/orgs/${orgId}/rules`);
  redirect(`/orgs/${enc(orgId)}/rules/${enc(r.data.id)}`);
}

export async function updateRuleAction(orgId: string, ruleId: string, expectedVersion: number, values: RuleFormValues): Promise<RuleActionState> {
  const local = validateForm(values);
  if (local.length) return { error: 'Fix the highlighted fields.', fields: errorsByField(local) };
  const r = await ruleRequest(`/orgs/${enc(orgId)}/rules/${enc(ruleId)}`, 'PATCH', buildUpdateRequest(values, expectedVersion));
  if (!r.ok) return fail(r);
  revalidatePath(`/orgs/${orgId}/rules`);
  revalidatePath(`/orgs/${orgId}/rules/${ruleId}`);
  return { ok: 'Rule saved.' };
}

export async function toggleRuleAction(orgId: string, ruleId: string, expectedVersion: number, enabled: boolean): Promise<RuleActionState> {
  const r = await ruleRequest(`/orgs/${enc(orgId)}/rules/${enc(ruleId)}`, 'PATCH', { expected_version: expectedVersion, enabled });
  if (!r.ok) return fail(r);
  revalidatePath(`/orgs/${orgId}/rules`);
  revalidatePath(`/orgs/${orgId}/rules/${ruleId}`);
  return { ok: enabled ? 'Rule enabled.' : 'Rule disabled.' };
}

export async function deleteRuleAction(orgId: string, ruleId: string): Promise<RuleActionState> {
  const r = await ruleRequest(`/orgs/${enc(orgId)}/rules/${enc(ruleId)}`, 'DELETE');
  if (!r.ok) return fail(r);
  revalidatePath(`/orgs/${orgId}/rules`);
  redirect(`/orgs/${enc(orgId)}/rules`);
}

/** Dry run of the STORED rule (read-only on the API side). */
export async function testRuleAction(orgId: string, ruleId: string, environmentId?: string): Promise<TestActionState> {
  const r = await ruleRequest<{ results: TestResult[] }>(`/orgs/${enc(orgId)}/rules/${enc(ruleId)}/test`, 'POST', environmentId ? { environment_id: environmentId } : {});
  if (!r.ok) return { error: describeRuleError(r.status, r.code, r.message, r.errors).message };
  return { results: r.data.results };
}
