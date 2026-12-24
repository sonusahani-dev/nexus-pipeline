// S-6 spike: real provider adapters behind the LlmProvider contract. Official SDKs only.
// STATUS: executed ONLY against a local mock transport (request-shape smoke). NOT executed against the real services
// (no API keys in this environment). Provider acceptance of the schemas/parameters below is therefore UNVERIFIED.
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import { TransientProviderError } from './pipeline.mjs';

const isTransientStatus = (s) => s === 408 || s === 409 || s === 429 || (typeof s === 'number' && s >= 500);

export class AnthropicProvider {
  /** effort: thinking depth control on current models (thinking itself is always on for the newest models). */
  constructor({ apiKey, baseURL, model = 'claude-opus-5-5', effort = 'medium' }) {
    this.name = 'anthropic'; this.model = model; this.effort = effort;
    // maxRetries: 0 -> the SDK must NOT retry on its own: hidden retries would break the per-investigation call/cost cap.
    this.client = new Anthropic({ apiKey, ...(baseURL && { baseURL }), maxRetries: 0 });
  }
  async complete({ system, input, responseSchema, maxOutputTokens, timeoutMs, signal }) {
    try {
      const res = await this.client.messages.create({
        model: this.model,
        max_tokens: maxOutputTokens, // on thinking-always-on models this budget must cover thinking AND the answer
        system,
        messages: [{ role: 'user', content: input }],
        output_config: { effort: this.effort, format: { type: 'json_schema', schema: responseSchema } },
        // deliberately NO tools and NO tool_choice (forced tool_choice is rejected on current models anyway)
      }, { signal, timeout: timeoutMs });
      const outputText = res.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
      return { outputText, usage: { inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens }, model: res.model, providerRequestId: res.id, finishReason: res.stop_reason };
    } catch (e) {
      if (e?.name === 'AbortError' || signal?.aborted) throw e;
      if (e instanceof Anthropic.APIConnectionError || e instanceof Anthropic.APIConnectionTimeoutError || isTransientStatus(e?.status)) throw new TransientProviderError(`${e.status ?? e.name}: ${e.message}`);
      throw e;
    }
  }
  /** Pre-call estimate that matches the real tokenizer (needs network + key; free endpoint). */
  async countInputTokens({ system, input }) {
    const r = await this.client.messages.countTokens({ model: this.model, system, messages: [{ role: 'user', content: input }] });
    return r.input_tokens;
  }
}

export class OpenAIProvider {
  constructor({ apiKey, baseURL, model }) {
    this.name = 'openai'; this.model = model;
    this.client = new OpenAI({ apiKey, ...(baseURL && { baseURL }), maxRetries: 0 });
  }
  async complete({ system, input, responseSchema, maxOutputTokens, timeoutMs, signal }) {
    try {
      const res = await this.client.chat.completions.create({
        model: this.model,
        messages: [{ role: 'system', content: system }, { role: 'user', content: input }],
        max_completion_tokens: maxOutputTokens,
        // strict mode imposes extra schema rules (every property required, no optionals): left off until verified live
        response_format: { type: 'json_schema', json_schema: { name: 'investigation', schema: responseSchema } },
        // deliberately NO tools
      }, { signal, timeout: timeoutMs });
      const choice = res.choices[0];
      return { outputText: choice.message.content ?? '', usage: { inputTokens: res.usage.prompt_tokens, outputTokens: res.usage.completion_tokens }, model: res.model, providerRequestId: res.id, finishReason: choice.finish_reason };
    } catch (e) {
      if (e?.name === 'AbortError' || signal?.aborted) throw e;
      if (e instanceof OpenAI.APIConnectionError || e instanceof OpenAI.APIConnectionTimeoutError || isTransientStatus(e?.status)) throw new TransientProviderError(`${e.status ?? e.name}: ${e.message}`);
      throw e;
    }
  }
}
