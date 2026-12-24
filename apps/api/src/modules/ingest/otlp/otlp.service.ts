import { Inject, Injectable } from '@nestjs/common';
import type { Credential } from '../../catalog/index.js';
import { IngestService } from '../ingest.service.js';
import { decodeLogsRequest, decodeMetricsRequest } from './decode.js';
import { OtlpDecodeError } from './errors.js';
import { jsonLogsRequest, jsonMetricsRequest } from './json.js';
import type { MapRejection } from './map.js';
import type { PartialSuccess, Signal } from './response.js';
import type { DecodedLogs, DecodedMetrics } from './types.js';

export type Encoding = 'protobuf' | 'json';

/**
 * The decoding boundary as an injectable object: the controller only calls it AFTER authentication and admission, and tests spy on it
 * to prove an unauthenticated request never reaches a decoder. Throws OtlpDecodeError / OtlpLimitError only for bad input.
 */
@Injectable()
export class OtlpDecoder {
  decodeLogs(body: Buffer, encoding: Encoding): DecodedLogs {
    return encoding === 'protobuf' ? decodeLogsRequest(body) : jsonLogsRequest(parseJson(body));
  }
  decodeMetrics(body: Buffer, encoding: Encoding): DecodedMetrics {
    return encoding === 'protobuf' ? decodeMetricsRequest(body) : jsonMetricsRequest(parseJson(body));
  }
}

function parseJson(body: Buffer): unknown {
  try { return JSON.parse(body.toString('utf8')); } catch { throw new OtlpDecodeError('request body is not valid JSON'); }
}

/** LIMITS.maxEventsPerRequest: each chunk of mapped events is one accept() call (one inbox row and one job). */
export const OTLP_CHUNK = 100;
const NOT_ENABLED = /not enabled on this server yet/;

/** Per-request tally of what was accepted and rejected (mapping rejections plus the per-event rejections of accept()). */
export class OtlpTally {
  accepted = 0;
  duplicate = false;
  rejected = 0;
  readonly messages: MapRejection[] = [];
  constructor(initial: MapRejection[]) { for (const r of initial) this.reject(r.message, r.count); }
  reject(message: string, count = 1): void {
    this.rejected += count;
    const hit = this.messages.find((m) => m.message === message);
    if (hit) hit.count += count; else this.messages.push({ count, message });
  }
  get partial(): PartialSuccess | undefined { return this.rejected > 0 ? { rejected: this.rejected, messages: this.messages } : undefined; }
}

@Injectable()
export class OtlpService {
  constructor(@Inject(IngestService) private readonly ingest: IngestService) {}

  /**
   * Hands one chunk (at most 100) of mapped events to the EXISTING accept() path. The chunk has its own deterministic idempotency key
   * derived from the request key, so a retry of the same body is a duplicate chunk by chunk. Per-event rejections from accept() are
   * merged into the tally; "not enabled" gets a message naming the signal.
   */
  async acceptChunk(cred: Credential, signal: Signal, events: unknown[], requestKey: string, chunkIndex: number, tally: OtlpTally): Promise<number> {
    const type = signal === 'logs' ? 'log' : 'metric';
    const r = await this.ingest.accept(cred, events, Buffer.alloc(0), `otlp:${requestKey}:${chunkIndex}`, { source: 'otlp' });
    const stored = r.duplicate ? 0 : r.accepted;
    if (r.duplicate) tally.duplicate = true; else tally.accepted += r.accepted;
    for (const rej of r.rejected) tally.reject(NOT_ENABLED.test(rej.message) ? `${type} events are not enabled on this server yet` : rej.message);
    return stored;
  }
}
