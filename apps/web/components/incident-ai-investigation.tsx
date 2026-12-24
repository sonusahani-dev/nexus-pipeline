'use client';

import { useState } from 'react';
import { can, type Role } from '../lib/rbac';

export interface AiInvestigationSummary {
  id: string;
  status: string;
  provider: string;
  model: string;
  summary: string | null;
  insufficient_evidence: boolean;
  evidence_strength: { level: string; supporting_count: number; distinct_kinds: number; onset_aligned: boolean } | null;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  created_at: string;
}

export interface AiFindingItem {
  id: string;
  kind: 'fact' | 'hypothesis';
  statement: string;
  rank: number | null;
  evidenceIds: string[];
  evidenceStrength?: { level: string; supporting_count: number; distinct_kinds: number } | null;
}

export interface AiRecommendationItem {
  id: string;
  hypothesisId: string;
  text: string;
  risk: 'low' | 'medium' | 'high';
  status: 'proposed' | 'approved' | 'rejected';
  decisionNote?: string | null;
}

export interface AiInvestigationDetail {
  investigation: AiInvestigationSummary & {
    pack?: { items?: Array<{ evidence_id: string; kind: string; stats: Record<string, unknown>; samples: Array<{ text: string; occurred_at: string }> }> };
    failure_reason?: string | null;
  };
  findings: AiFindingItem[];
  recommendations: AiRecommendationItem[];
}

export function IncidentAiInvestigation({
  role,
  latest,
  actions,
}: {
  role: string;
  latest: AiInvestigationDetail | null;
  actions: {
    start: () => Promise<{ error?: string; ok?: string }>;
    cancel: (id: string) => Promise<{ error?: string; ok?: string }>;
    decide: (recId: string, decision: 'approved' | 'rejected', note?: string) => Promise<{ error?: string; ok?: string }>;
  };
}) {
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const canManage = can(role as Role, 'incident.manage');

  const run = async (fn: () => Promise<{ error?: string; ok?: string }>) => {
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const r = await fn();
      if (r.error) setErr(r.error);
      if (r.ok) setMsg(r.ok);
    } finally {
      setBusy(false);
    }
  };

  const inv = latest?.investigation;
  const facts = (latest?.findings ?? []).filter((f) => f.kind === 'fact');
  const hypotheses = (latest?.findings ?? []).filter((f) => f.kind === 'hypothesis');
  const packItems = inv?.pack?.items ?? [];

  return (
    <section aria-label="AI Investigation" style={{ border: '1px solid var(--line-strong)', background: 'var(--card)', padding: '1rem', borderRadius: 'var(--radius-md)', marginTop: '1rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '1rem' }}>
        <h2 style={{ margin: 0 }}>AI Investigation</h2>
        {canManage && (
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            {inv && (inv.status === 'queued' || inv.status === 'running') ? (
              <button type="button" disabled={busy} onClick={() => run(() => actions.cancel(inv.id))}>
                Cancel Investigation
              </button>
            ) : (
              <button type="button" disabled={busy} onClick={() => run(() => actions.start())}>
                Start AI Investigation
              </button>
            )}
          </div>
        )}
      </div>

      {err && <p className="error" role="alert">{err}</p>}
      {msg && <p className="muted">{msg}</p>}

      {!inv ? (
        <p className="muted">No AI investigation has been run for this incident yet.</p>
      ) : (
        <div style={{ marginTop: '0.75rem' }}>
          <p className="muted">
            Status: <strong>{inv.status}</strong> | Provider: {inv.provider}/{inv.model} | Tokens: {inv.input_tokens} in / {inv.output_tokens} out | Cost: ${inv.cost_usd.toFixed(4)}
            {inv.evidence_strength ? ` | Evidence strength: ${inv.evidence_strength.level}` : ''}
          </p>
          {inv.failure_reason && <p className="error">{inv.failure_reason}</p>}
          {inv.summary && <p style={{ whiteSpace: 'pre-wrap' }}>{inv.summary}</p>}

          {facts.length > 0 && (
            <>
              <h3>Observed Facts</h3>
              <ul>
                {facts.map((f) => (
                  <li key={f.id}>
                    {f.statement} <span className="muted">[{f.evidenceIds.join(', ')}]</span>
                  </li>
                ))}
              </ul>
            </>
          )}

          {hypotheses.length > 0 && (
            <>
              <h3>Hypotheses</h3>
              <ul>
                {hypotheses.map((h) => (
                  <li key={h.id}>
                    #{h.rank ?? 1}: {h.statement}{' '}
                    <span className="muted">
                      (strength: {h.evidenceStrength?.level ?? 'unknown'}, evidence: {h.evidenceIds.join(', ')})
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}

          {(latest?.recommendations ?? []).length > 0 && (
            <>
              <h3>Recommended Steps (Human Decision Only)</h3>
              <ul>
                {latest!.recommendations.map((rec) => (
                  <li key={rec.id} style={{ marginBottom: '0.5rem' }}>
                    <span>[{rec.risk}] {rec.text} — <strong>{rec.status}</strong></span>
                    {canManage && rec.status === 'proposed' && (
                      <span style={{ marginLeft: '0.75rem', display: 'inline-flex', gap: '0.4rem' }}>
                        <button type="button" disabled={busy} onClick={() => run(() => actions.decide(rec.id, 'approved'))}>Approve</button>
                        <button type="button" disabled={busy} onClick={() => run(() => actions.decide(rec.id, 'rejected'))}>Reject</button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}

          {packItems.length > 0 && (
            <details style={{ marginTop: '0.75rem' }}>
              <summary>Evidence Pack Snapshot ({packItems.length} redacted items)</summary>
              <ul>
                {packItems.map((it) => (
                  <li key={it.evidence_id}>
                    <code>{it.evidence_id}</code> ({it.kind}): {JSON.stringify(it.stats)}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
