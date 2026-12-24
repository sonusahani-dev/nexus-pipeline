// Process-level behavior (uncaught exceptions, timers) is tested in CHILD processes against the BUILT package.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { accept, startServer } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '..', 'dist', 'index.js');
const servers: Array<() => Promise<void>> = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((c) => c())); });

function run(script: string, env: Record<string, string>): Promise<{ code: number | null; stdout: string; stderr: string; ms: number }> {
  return new Promise((resolve) => {
    const t = Date.now();
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, ...env, DIST: new URL(`file:///${dist.replace(/\\/g, '/')}`).href }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
    const killer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.on('exit', (code) => { clearTimeout(killer); resolve({ code, stdout, stderr, ms: Date.now() - t }); });
  });
}

const INIT = `const sdk = await import(process.env.DIST); sdk.init({ key: 'nxs_production_abc12345_secret', endpoint: process.env.ENDPOINT, service: 'crash-svc', captureUncaught: true, maxAttempts: 1 });`;

describe('opt-in fatal handlers preserve Node semantics', () => {
  it('uncaught exception: event captured and flushed (fatal, handled=false), the process still exits with code 1 and prints the error', async () => {
    const s = await startServer(accept); servers.push(s.close);
    const r = await run(`${INIT}\nsetTimeout(() => { null.boom; }, 20);`, { ENDPOINT: s.url });
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/TypeError/);
    const e = s.received.flatMap((x) => x.json.events);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ severity: 'fatal', service: { name: 'crash-svc' } });
    expect(e[0]!.payload).toMatchObject({ type: 'TypeError', handled: false });
  });

  it('unhandled rejection: captured ONCE (not twice), re-raised so Node still terminates with code 1', async () => {
    const s = await startServer(accept); servers.push(s.close);
    const r = await run(`${INIT}\nPromise.reject(new Error('rejected for real'));`, { ENDPOINT: s.url });
    expect(r.code).toBe(1);
    const e = s.received.flatMap((x) => x.json.events);
    expect(e).toHaveLength(1);
    expect(e[0]!.payload.message).toBe('rejected for real');
    expect(e[0]!.severity).toBe('fatal');
  });

  it('when the application has its OWN uncaughtException handler the SDK captures but does not exit the process', async () => {
    const s = await startServer(accept); servers.push(s.close);
    const r = await run(`process.on('uncaughtException', () => { console.log('app handler ran'); });\n${INIT}\nsetTimeout(() => { throw new Error('handled by app'); }, 20);\nsetTimeout(() => { console.log('still alive'); process.exit(0); }, 700);`, { ENDPOINT: s.url });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('app handler ran');
    expect(r.stdout).toContain('still alive');
    expect(s.received.flatMap((x) => x.json.events)).toHaveLength(1);
  });

  it('timers never keep the process alive: capturing an error without flushing still lets the process exit promptly', async () => {
    const r = await run(`const sdk = await import(process.env.DIST); sdk.init({ key: 'k', endpoint: 'http://127.0.0.1:9' }); sdk.captureException(new Error('x'));`, {});
    expect(r.code).toBe(0);
    expect(r.ms).toBeLessThan(5000);
  });

  it('without captureUncaught the SDK installs no process handlers', async () => {
    const r = await run(`const sdk = await import(process.env.DIST); sdk.init({ key: 'k', endpoint: 'http://127.0.0.1:9' }); console.log(process.listenerCount('uncaughtException'), process.listenerCount('unhandledRejection'));`, {});
    expect(r.stdout.trim()).toBe('0 0');
  });
});
