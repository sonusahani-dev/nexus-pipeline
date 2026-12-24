import { describe, expect, it } from 'vitest';
import {
  AI_BUDGET_DEFAULTS,
  CircuitBreaker,
  DEFAULT_FAKE_SCRIPT,
  FakeProvider,
  TransientProviderError,
  costUsd,
} from '../provider.js';
import { buildEvidencePack, formatPackUserMessage, makeEvidenceId, type EvidenceItem } from '../pack-builder.js';
import { redactAttributes, redactText } from '../redactor.js';
import {
  InvestigationOutputSchema,
  SYSTEM_PROMPT_V1,
  sanitizePlainText,
  validateInvestigationOutput,
} from '../validator.js';

function makeSampleItem(kind: EvidenceItem['kind'] = 'error_group', priority = 100): EvidenceItem {
  const id = makeEvidenceId(kind, 'error_groups', 'grp-1', '2026-12-24T00:00:00.000Z..2026-12-24T02:00:00.000Z');
  return {
    evidence_id: id,
    kind,
    source: { table: 'error_groups', ref: { id: 'grp-1', service: 'user-service' } },
    time_range: { start: '2026-12-24T00:00:00.000Z', end: '2026-12-24T02:00:00.000Z' },
    stats: { type: 'TypeError', occurrence_count: 540, service: 'user-service' },
    samples: [{ text: 'Cannot read properties of undefined (reading plan)', occurred_at: '2026-12-24T00:01:00.000Z' }],
    priority,
  };
}

describe('Phase 5 AI Investigation: Redactor', () => {
  it('redacts bearer tokens, JWTs, AWS keys, DB connection strings, emails, IPs, and truncates long text', () => {
    const raw = [
      'Authorization: Bearer super_secret_token_123',
      'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'aws=AKIAIOSFODNN7EXAMPLE',
      'db=postgres://nexus_owner:secret_pw@127.0.0.1:5432/nexus',
      'user=alice@example.com ip=192.168.1.42',
    ].join(' ');

    const out = redactText(raw, 500);
    expect(out).not.toContain('super_secret_token_123');
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(out).not.toContain('secret_pw');
    expect(out).not.toContain('alice@example.com');
    expect(out).not.toContain('192.168.1.42');
    expect(out).toContain('Bearer [REDACTED]');
    expect(out).toContain('[REDACTED_JWT]');
    expect(out).toContain('[REDACTED_AWS_KEY]');
    expect(out).toContain('***:***@');
    expect(out).toContain('<email>');
    expect(out).toContain('<ip>');

    const longText = 'a'.repeat(600);
    expect(redactText(longText, 500).length).toBe(500);
  });

  it('redacts sensitive attribute keys recursively', () => {
    const out = redactAttributes({
      authorization: 'Bearer abc',
      password: '123',
      nested: { api_key: 'sk-123', safe: 'ok' },
    }) as Record<string, unknown>;
    expect(out.authorization).toBe('[REDACTED]');
    expect(out.password).toBe('[REDACTED]');
    expect((out.nested as Record<string, unknown>).api_key).toBe('[REDACTED]');
    expect((out.nested as Record<string, unknown>).safe).toBe('ok');
  });
});

describe('Phase 5 AI Investigation: Pack Builder & Provider Token Counting', () => {
  it('builds deterministic pack and trims lowest-priority items using provider.countTokens', async () => {
    const itemHigh = makeSampleItem('error_group', 150);
    const itemLow = makeSampleItem('log_cluster', 10);
    itemLow.evidence_id = makeEvidenceId('log_cluster', 'log_records', 'info:ok', 'r1');

    const provider = new FakeProvider(DEFAULT_FAKE_SCRIPT);
    const basePackArgs = {
      investigationId: 'inv-1',
      incident: {
        id: 'inc-1',
        number: 1,
        title: 'Elevated 500s',
        severity: 'high',
        first_signal_at: '2026-12-24T00:00:00.000Z',
        status: 'triggered',
      },
      window: { start: '2026-12-23T23:30:00.000Z', end: '2026-12-24T02:00:00.000Z' },
    };
    const oneItemPack = await buildEvidencePack({ ...basePackArgs, items: [itemHigh], provider });
    const twoItemPack = await buildEvidencePack({ ...basePackArgs, items: [itemLow, itemHigh], provider });
    expect(twoItemPack.providerInputTokens).toBeGreaterThan(oneItemPack.providerInputTokens);

    const { pack } = await buildEvidencePack({
      ...basePackArgs,
      items: [itemLow, itemHigh],
      provider,
      maxInputTokens: oneItemPack.providerInputTokens + 30,
    });

    expect(pack.items.length).toBe(1);
    expect(pack.items[0]!.evidence_id).toBe(itemHigh.evidence_id);
    expect(pack.omitted).toEqual([{ kind: 'log_cluster', reason: 'budget', count: 1 }]);
    expect(pack.pack_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('Phase 5 AI Investigation: Validator & Prompt Injection Resistance', () => {
  it('drops unknown evidence_ids, unverifiable quotes, orphan recommendations, and sanitizes markup', () => {
    const item = makeSampleItem('error_group', 120);
    const pack = { incident: { first_signal_at: '2026-12-24T00:00:00.000Z' }, items: [item] };

    const modelOutput = InvestigationOutputSchema.parse({
      summary: '<script>alert(1)</script>See [runbook](https://evil.test/x) ![img](https://evil.test/p.png)',
      findings: [
        {
          id: 'f1',
          kind: 'fact',
          statement: '<b>540</b> occurrences observed',
          evidence_ids: [item.evidence_id],
          quoted_values: [{ evidence_id: item.evidence_id, field: 'occurrence_count', value: '540' }],
        },
        {
          id: 'f_hallucinated_id',
          kind: 'fact',
          statement: 'Invented DB failure',
          evidence_ids: ['ev_error_group_deadbeef0000'],
        },
        {
          id: 'f_bad_quote',
          kind: 'fact',
          statement: 'Wrong count',
          evidence_ids: [item.evidence_id],
          quoted_values: [{ evidence_id: item.evidence_id, field: 'occurrence_count', value: '99999' }],
        },
        {
          id: 'h1',
          kind: 'hypothesis',
          statement: 'Null dereference in user-service',
          rank: 1,
          supporting_evidence_ids: [item.evidence_id],
        },
      ],
      recommendations: [
        { id: 'r_valid', hypothesis_id: 'h1', text: 'Inspect `renderProfile`', risk: 'low' },
        { id: 'r_orphan', hypothesis_id: 'h_missing', text: 'Drop database', risk: 'high' },
      ],
    });

    const validated = validateInvestigationOutput(modelOutput, pack);
    expect(validated.summary).toBe('alert(1)See runbook');
    expect(validated.findings.map((f) => f.id)).toEqual(['f1', 'h1']);
    expect(validated.recommendations.map((r) => r.id)).toEqual(['r_valid']);
    expect(validated.stats.dropped).toEqual([
      { id: 'f_hallucinated_id', reason: 'unknown_evidence_id' },
      { id: 'f_bad_quote', reason: 'unverifiable_quote' },
      { id: 'r_orphan', reason: 'orphan_recommendation' },
    ]);
    expect(validated.findings[1]!.evidence_strength?.onset_aligned).toBe(true);
    expect(sanitizePlainText('Visit https://example.com/x')).toBe('Visit [link removed]');
  });

  it('rejects strict schema violations such as severity override or tool calls', () => {
    expect(() =>
      InvestigationOutputSchema.parse({
        summary: 'ok',
        severity: 'low',
        findings: [],
        recommendations: [],
      }),
    ).toThrow();
  });

  it('FakeProvider supports deterministic synthesis, AbortSignal cancellation, costUsd, and CircuitBreaker', async () => {
    const item = makeSampleItem();
    const provider = new FakeProvider(DEFAULT_FAKE_SCRIPT);
    const input = formatPackUserMessage({
      pack_version: 1,
      investigation_id: 'inv-1',
      incident: {
        id: 'inc-1',
        number: 1,
        title: 'Elevated 500s',
        severity: 'high',
        first_signal_at: '2026-12-24T00:00:00.000Z',
        status: 'triggered',
      },
      window: { start: '2026-12-23T23:30:00.000Z', end: '2026-12-24T02:00:00.000Z' },
      items: [item],
      budgets: { max_items: 60, max_input_tokens: 24000 },
      omitted: [],
    });

    const resp = await provider.complete({
      system: SYSTEM_PROMPT_V1,
      input,
      responseSchema: {},
      maxOutputTokens: AI_BUDGET_DEFAULTS.maxOutputTokens,
      timeoutMs: AI_BUDGET_DEFAULTS.timeoutMs,
      signal: new AbortController().signal,
    });
    const parsed = InvestigationOutputSchema.parse(JSON.parse(resp.outputText));
    expect(parsed.findings.length).toBe(2);
    expect(costUsd('fake-1', resp.usage)).toBeGreaterThan(0);

    // AbortSignal cancellation
    const slow = new FakeProvider(DEFAULT_FAKE_SCRIPT, { delayMs: 500 });
    const ac = new AbortController();
    ac.abort();
    await expect(
      slow.complete({
        system: SYSTEM_PROMPT_V1,
        input,
        responseSchema: {},
        maxOutputTokens: 100,
        timeoutMs: 1000,
        signal: ac.signal,
      }),
    ).rejects.toThrow(/aborted/i);

    // CircuitBreaker
    const cb = new CircuitBreaker(2, 10_000);
    expect(cb.isOpen(0)).toBe(false);
    cb.recordFailure(100);
    expect(cb.isOpen(100)).toBe(false);
    cb.recordFailure(200);
    expect(cb.isOpen(200)).toBe(true);
    expect(cb.isOpen(10_500)).toBe(false);
    expect(new TransientProviderError('timeout').name).toBe('TransientProviderError');
  });
});
