import { NexusClient, type CaptureContext, type DeploymentOptions, type InitOptions, type LogOptions, type MetricOptions, type Severity } from './client.js';

export {
  NexusClient, SDK_NAME, SDK_VERSION,
  type CaptureContext, type ExceptionEnvelope, type LogEnvelope, type MetricEnvelope, type DeploymentEnvelope, type SdkEnvelope,
  type LogOptions, type MetricOptions, type DeploymentOptions, type DeploymentStatus, type InitOptions, type SdkStats, type Severity,
} from './client.js';
export { postDeployment, type PostDeploymentOptions, type PostDeploymentResult } from './deploy.js';
export { parseV8Stack, normalizePath, isInApp, type Frame } from './stack.js';
export { Redactor, DEFAULT_KEY_DENYLIST, REDACTED, luhnValid, type RedactOptions } from './redact.js';
export { uuidv7 } from './uuid.js';

let current: NexusClient | undefined;

/** Initializes the process-wide client. Safe to call more than once: the previous client is closed in the background. */
export function init(options: InitOptions): NexusClient {
  const previous = current;
  current = new NexusClient(options);
  if (previous) void previous.close(1000);
  return current;
}

/** O(1), never throws, never blocks. No-op before init(). */
export function captureException(error: unknown, ctx?: CaptureContext): void {
  try { current?.captureException(error, ctx); } catch { /* never throw into the host application */ }
}

/** Structured log event. O(1), never throws. No-op before init(). */
export function captureLog(level: Severity, message: string, opts?: LogOptions): void {
  try { current?.captureLog(level, message, opts); } catch { /* never throw into the host application */ }
}

/** Gauge metric. O(1), never throws. No-op before init(). */
export function gauge(name: string, value: number, opts?: MetricOptions): void {
  try { current?.gauge(name, value, opts); } catch { /* never throw into the host application */ }
}

/** Delta counter metric (sum_delta). O(1), never throws. No-op before init(). */
export function count(name: string, delta: number, opts?: MetricOptions): void {
  try { current?.count(name, delta, opts); } catch { /* never throw into the host application */ }
}

/** Deployment marker. Returns true when queued. Never throws. `await flush()` before a CI script exits. No-op (false) before init(). */
export function recordDeployment(opts: DeploymentOptions): boolean {
  try { return current?.recordDeployment(opts) ?? false; } catch { return false; }
}

export const flush = (timeoutMs?: number): Promise<boolean> => current?.flush(timeoutMs) ?? Promise.resolve(true);
export const close = (timeoutMs?: number): Promise<boolean> => current?.close(timeoutMs) ?? Promise.resolve(true);
