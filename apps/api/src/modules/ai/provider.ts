// Provider abstraction, FakeProvider, pricing table, and circuit breaker (ADR-006 3.5, AI-GOVERNANCE 5 & 8).
// No tools, no tool_choice, no data-access handles on LlmRequest (structural boundary).

export interface LlmRequest {
  system: string;
  input: string;
  responseSchema: Record<string, unknown>;
  maxOutputTokens: number;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface LlmResponse {
  outputText: string;
  usage: LlmUsage;
  model: string;
  providerRequestId?: string;
  finishReason: string;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  countTokens(req: Pick<LlmRequest, 'system' | 'input'>): Promise<number>;
  complete(req: LlmRequest): Promise<LlmResponse>;
}

export class TransientProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientProviderError';
  }
}

export const AI_BUDGET_DEFAULTS = {
  maxItems: 60,
  maxInputTokens: 24_000,
  maxOutputTokens: 4_000,
  maxCalls: 2,
  timeoutMs: 120_000,
  maxCostUsd: 0.25,
  dailyOrgMaxInvestigations: 20,
  dailyOrgMaxCostUsd: 5.0,
} as const;

export const PRICES_USD_PER_MTOK: Record<string, { in: number; out: number; verified: boolean }> = {
  'fake-1': { in: 1.0, out: 5.0, verified: true },
};

export function costUsd(model: string, usage: LlmUsage): number {
  const price = PRICES_USD_PER_MTOK[model];
  if (!price) {
    throw new Error(`No verified price entry configured for model "${model}"`);
  }
  return Number(((usage.inputTokens * price.in + usage.outputTokens * price.out) / 1_000_000).toFixed(6));
}

export type FakeScript = (req: LlmRequest, callIndex: number) => string | Promise<string>;

/**
 * Deterministic, free provider for CI, tests, and offline Failure Lab evaluation (U-3 remains pending S-6 real-provider run).
 */
export class FakeProvider implements LlmProvider {
  readonly name = 'fake';
  readonly model: string;
  readonly requests: LlmRequest[] = [];
  private readonly script: FakeScript;
  private readonly delayMs: number;
  private readonly fixedUsage?: LlmUsage;

  constructor(
    script: FakeScript,
    opts: { delayMs?: number; model?: string; usage?: LlmUsage } = {},
  ) {
    this.script = script;
    this.delayMs = opts.delayMs ?? 0;
    this.model = opts.model ?? 'fake-1';
    this.fixedUsage = opts.usage;
  }

  async countTokens(req: Pick<LlmRequest, 'system' | 'input'>): Promise<number> {
    // Deterministic token count for FakeProvider (real providers use their official count_tokens API).
    return Math.ceil((req.system.length + req.input.length) / 3);
  }

  async complete(req: LlmRequest): Promise<LlmResponse> {
    this.requests.push(req);
    const idx = this.requests.length - 1;

    if (this.delayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, this.delayMs);
        req.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('Investigation aborted'), { name: 'AbortError' }));
          },
          { once: true },
        );
      });
    }

    if (req.signal.aborted) {
      throw Object.assign(new Error('Investigation aborted'), { name: 'AbortError' });
    }

    const outputText = await this.script(req, idx);
    const inputTokens = this.fixedUsage?.inputTokens ?? (await this.countTokens(req));
    const outputTokens = this.fixedUsage?.outputTokens ?? Math.ceil(outputText.length / 3);

    return {
      outputText,
      usage: { inputTokens, outputTokens },
      model: this.model,
      providerRequestId: `fake-req-${idx + 1}`,
      finishReason: 'stop',
    };
  }
}

export class CircuitBreaker {
  private failures = 0;
  private openUntilMs = 0;

  constructor(
    private readonly threshold = 3,
    private readonly cooldownMs = 60_000,
  ) {}

  isOpen(nowMs = Date.now()): boolean {
    if (this.failures < this.threshold) return false;
    if (nowMs >= this.openUntilMs) {
      this.failures = 0;
      return false;
    }
    return true;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openUntilMs = 0;
  }

  recordFailure(nowMs = Date.now()): void {
    this.failures++;
    if (this.failures >= this.threshold) {
      this.openUntilMs = nowMs + this.cooldownMs;
    }
  }
}

/**
 * Default deterministic script for FakeProvider when no external provider is configured (S-6/U-3 pending).
 * Cites only evidence IDs present in the redacted pack DATA block.
 */
export const DEFAULT_FAKE_SCRIPT: FakeScript = (req) => {
  const packMatch = /<DATA>\n([\s\S]*?)\n<\/DATA>/.exec(req.input);
  const pack = packMatch ? JSON.parse(packMatch[1]!) : { items: [] };
  const items = Array.isArray(pack.items) ? pack.items : [];

  if (items.length === 0) {
    return JSON.stringify({
      summary: 'Insufficient telemetry evidence in the investigation window to form a hypothesis.',
      findings: [],
      recommendations: [],
      insufficient_evidence: true,
    });
  }

  const first = items[0]!;
  const statsEntries = Object.entries(first.stats ?? {});
  const firstStat = statsEntries[0];
  const factId = 'fact_1';
  const hypId = 'hyp_1';

  const findings: unknown[] = [
    {
      id: factId,
      kind: 'fact',
      statement: `Observed ${first.kind} evidence in ${first.source?.table ?? 'telemetry'} within the incident window.`,
      evidence_ids: [first.evidence_id],
      ...(firstStat
        ? {
            quoted_values: [
              {
                evidence_id: first.evidence_id,
                field: firstStat[0],
                value: String(firstStat[1]),
              },
            ],
          }
        : {}),
    },
    {
      id: hypId,
      kind: 'hypothesis',
      statement: `Primary anomaly correlates with ${first.kind} (${first.evidence_id}) during the incident onset window.`,
      rank: 1,
      supporting_evidence_ids: items.slice(0, 3).map((i: { evidence_id: string }) => i.evidence_id),
      gaps: ['Live provider synthesis pending S-6/U-3 completion; deterministic baseline summary shown.'],
    },
  ];

  return JSON.stringify({
    summary: `Analyzed ${items.length} redacted evidence items for incident ${pack.incident?.title ?? ''}.`.slice(0, 800),
    findings,
    recommendations: [
      {
        id: 'rec_1',
        hypothesis_id: hypId,
        text: 'Inspect the top-ranked error group and recent deployment/metric changes linked in the evidence pack.',
        risk: 'low',
      },
    ],
    insufficient_evidence: false,
  });
};
