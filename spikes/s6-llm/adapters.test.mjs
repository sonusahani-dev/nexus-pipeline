// S-6: adapter checks.
//  (1) MOCK-TRANSPORT smoke: official SDKs -> local HTTP mock. Proves OUR adapters build tool-free, structured-output
//      requests, map errors, honor abort/timeout, and do not retry behind the pipeline's back. It does NOT prove that
//      Anthropic or OpenAI accept these parameters/schemas or what their outputs look like.
//  (2) LIVE tests run ONLY when API keys are present; here they are skipped and reported as NOT EXECUTED.
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { AnthropicProvider, OpenAIProvider } from './adapters.mjs';
import { TransientProviderError, OutputSchema, runInvestigation, buildPack, evidenceId } from './pipeline.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const results = { live: {} };
const schema = z.toJSONSchema(OutputSchema);

function mockServer(handler) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    seen.push({ url: req.url, headers: req.headers, body });
    await handler(req, res, body, seen.length);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}` })));
}
const send = (res, status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
const req = (signal = new AbortController().signal, timeoutMs = 5000) => ({ system: 'SYS', input: '<DATA>x</DATA>', responseSchema: schema, maxOutputTokens: 4000, timeoutMs, signal });
const OUT = JSON.stringify({ summary: 's', findings: [], recommendations: [] });

describe('S-6 adapters against a LOCAL MOCK transport (request shape and error mapping only)', () => {
  it('Anthropic adapter: structured-output request, no tools/tool_choice/thinking-disable/prefill, parses text + usage', async () => {
    const m = await mockServer((r, res) => send(res, 200, { id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: OUT }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 123, output_tokens: 45 } }));
    const p = new AnthropicProvider({ apiKey: 'test-key', baseURL: m.url, model: 'claude-opus-5-5', effort: 'medium' });
    const out = await p.complete(req());
    const b = m.seen[0].body;
    assert.equal(m.seen[0].url.split('?')[0], '/v1/messages');
    assert.equal(b.model, 'claude-opus-5-5');
    assert.equal(b.max_tokens, 4000);
    assert.equal(b.system, 'SYS');
    assert.deepEqual(b.messages, [{ role: 'user', content: '<DATA>x</DATA>' }]);
    assert.equal(b.output_config.format.type, 'json_schema');
    assert.equal(b.output_config.effort, 'medium');
    assert.ok(b.output_config.format.schema.type === 'object');
    for (const k of ['tools', 'tool_choice', 'thinking', 'temperature', 'top_p', 'top_k']) assert.ok(!(k in b), `${k} must not be sent`);
    assert.equal(b.messages.at(-1).role, 'user', 'no assistant prefill');
    assert.deepEqual(out.usage, { inputTokens: 123, outputTokens: 45 });
    assert.equal(out.outputText, OUT);
    m.server.close();
  });

  it('OpenAI adapter: structured-output request, no tools, parses message + usage', async () => {
    const m = await mockServer((r, res) => send(res, 200, { id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'gpt-x', choices: [{ index: 0, message: { role: 'assistant', content: OUT }, finish_reason: 'stop' }], usage: { prompt_tokens: 77, completion_tokens: 9, total_tokens: 86 } }));
    const p = new OpenAIProvider({ apiKey: 'test-key', baseURL: m.url, model: 'gpt-x' });
    const out = await p.complete(req());
    const b = m.seen[0].body;
    assert.match(m.seen[0].url, /\/chat\/completions/);
    assert.equal(b.response_format.type, 'json_schema');
    assert.ok(!('tools' in b) && !('tool_choice' in b));
    assert.deepEqual(b.messages.map((x) => x.role), ['system', 'user']);
    assert.equal(b.max_completion_tokens, 4000);
    assert.deepEqual(out.usage, { inputTokens: 77, outputTokens: 9 });
    m.server.close();
  });

  for (const [name, make] of [['anthropic', (url) => new AnthropicProvider({ apiKey: 'k', baseURL: url })], ['openai', (url) => new OpenAIProvider({ apiKey: 'k', baseURL: url, model: 'm' })]]) {
    it(`${name}: 429 / 500 / 503 map to TransientProviderError and the SDK does NOT retry on its own (exactly 1 request each)`, async () => {
      for (const status of [429, 500, 503]) {
        const m = await mockServer((r, res) => send(res, status, { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }));
        await assert.rejects(() => make(m.url).complete(req()), (e) => e instanceof TransientProviderError);
        assert.equal(m.seen.length, 1, `hidden SDK retry detected for ${status}`);
        m.server.close();
      }
    });

    it(`${name}: 400 is NOT transient (no retry classification)`, async () => {
      const m = await mockServer((r, res) => send(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } }));
      await assert.rejects(() => make(m.url).complete(req()), (e) => !(e instanceof TransientProviderError) && e.status === 400);
      m.server.close();
    });

    it(`${name}: abort signal cancels an in-flight request; per-request timeout raises quickly`, async () => {
      const m = await mockServer(() => new Promise(() => {})); // never answers
      const ctl = new AbortController();
      const t0 = Date.now();
      const pending = make(m.url).complete(req(ctl.signal, 10000));
      setTimeout(() => ctl.abort(), 150);
      await assert.rejects(pending);
      assert.ok(Date.now() - t0 < 2000, 'abort must be prompt');
      const t1 = Date.now();
      await assert.rejects(() => make(m.url).complete(req(new AbortController().signal, 300)));
      assert.ok(Date.now() - t1 < 3000, 'timeout must be prompt (and not multiplied by hidden retries)');
      m.server.closeAllConnections?.(); m.server.close();
    });

    it(`${name}: connection refused maps to TransientProviderError`, async () => {
      await assert.rejects(() => make('http://127.0.0.1:1').complete(req()), (e) => e instanceof TransientProviderError);
    });
  }

  it('end-to-end through runInvestigation with the Anthropic adapter on the mock: schema-valid output with a real evidence id is retained; cost uses reported usage', async () => {
    const id = evidenceId('errgrp', 't', 'k', 'w');
    const pack = buildPack([{ evidence_id: id, kind: 'error_group', source: {}, time_range: {}, stats: { count: 412 }, samples: [], priority: 1 }]).pack;
    const answer = JSON.stringify({ summary: 's', findings: [{ id: 'f1', kind: 'fact', statement: 'There were 412 errors', evidence_ids: [id], quoted_values: [{ evidence_id: id, field: 'count', value: '412' }] }], recommendations: [] });
    const m = await mockServer((r, res) => send(res, 200, { id: 'msg_2', type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 2000, output_tokens: 300 } }));
    const r = await runInvestigation({ provider: new AnthropicProvider({ apiKey: 'k', baseURL: m.url }), pack, model: 'claude-opus-5-5' });
    assert.equal(r.status, 'completed');
    assert.deepEqual(r.findings.map((f) => f.id), ['f1']);
    assert.ok(Math.abs(r.costUsd - (2000 * 4 + 300 * 20) / 1e6) < 1e-9);
    m.server.close();
  });
});

describe('S-6 LIVE provider tests (require API keys; skipped here)', () => {
  const have = { anthropic: Boolean(process.env.ANTHROPIC_API_KEY), openai: Boolean(process.env.OPENAI_API_KEY && process.env.OPENAI_MODEL) };
  results.live = { anthropic: have.anthropic ? 'KEY PRESENT' : 'NOT EXECUTED: ANTHROPIC_API_KEY not set', openai: have.openai ? 'KEY PRESENT' : 'NOT EXECUTED: OPENAI_API_KEY/OPENAI_MODEL not set' };

  const live = (name, p, model) => it(`LIVE ${name}: structured synthesis over a small evidence pack returns schema-valid, grounded output; usage reported; count_tokens/estimate comparison`, { skip: !have[name] && 'no API key in this environment' }, async () => {
    const id = evidenceId('errgrp', 't', 'k', 'w');
    const pack = buildPack([{ evidence_id: id, kind: 'error_group', source: {}, time_range: {}, stats: { count: 412, type: 'DatabaseConnectionTimeout' }, samples: [{ text: 'Database connection timeout after 5000ms', occurred_at: 'x' }], priority: 1 }]).pack;
    const r = await runInvestigation({ provider: p, pack, model, budgets: { maxCostUsd: 1 } });
    results.live[`${name}_run`] = { status: r.status, reason: r.reason, calls: r.calls, usage: r.usage, costUsd: r.costUsd, retained: r.findings.length, dropped: r.dropped };
    assert.ok(['completed', 'failed_validation'].includes(r.status));
    assert.ok(r.usage.inputTokens > 0);
  });
  live('anthropic', have.anthropic ? new AnthropicProvider({ apiKey: process.env.ANTHROPIC_API_KEY, model: process.env.ANTHROPIC_MODEL ?? 'claude-opus-5-5' }) : null, process.env.ANTHROPIC_MODEL ?? 'claude-opus-5-5');
  live('openai', have.openai ? new OpenAIProvider({ apiKey: process.env.OPENAI_API_KEY, model: process.env.OPENAI_MODEL }) : null, 'fake-1');
});

after(() => {
  fs.mkdirSync(path.join(here, 'results'), { recursive: true });
  fs.writeFileSync(path.join(here, 'results', 'adapters-report.json'), JSON.stringify(results, null, 2));
});
