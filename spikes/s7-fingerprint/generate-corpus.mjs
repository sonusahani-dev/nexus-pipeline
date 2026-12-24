// Generates the S-7 corpus from REAL Node errors: real source files are written to temp "deployments" and
// executed, so stacks carry real V8 formats (ESM file:// URLs, CJS paths, async frames, node internals, causes...).
// Output: corpus/corpus.json (sanitized: temp roots rewritten to C:\srv\app-a / app-b). Run: node generate-corpus.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-s7-'));

const poolSrc = `export class DatabaseConnectionTimeout extends Error { constructor(m) { super(m); this.name = 'DatabaseConnectionTimeout'; } }
export class ValidationError extends Error { constructor(m) { super(m); this.name = 'ValidationError'; } }
export function acquireConnection(ms) { throw new DatabaseConnectionTimeout(\`Database connection timeout after \${ms}ms\`); }
export function handlePayment(ms) { return acquireConnection(ms); }
export function handleRefund(ms) { return acquireConnection(ms); }
export function parseConfig(cfg) { return cfg.pool.size; }
export function validate(x) { if (typeof x === 'string') { throw new ValidationError('Invalid input: ' + x); } return x.foo; }
export function recurse(n) { return recurse(n + 1) + 1; }
export function recurseB(n) { return recurseB(n + 1) + 2; }
export function runAnon(items) { return items.map(() => { throw new RangeError('bad index 7'); }); }
export function runAnon2(items) { return items.map(() => { throw new RangeError('bad index 9'); }); }
export function twoAnon(flag, items) { if (flag) { return items.map(() => { throw new RangeError('bad index 1'); }); } return items.forEach(function () { throw new RangeError('bad index 2'); }); }
`;
const ordersSrc = `const fs = require('node:fs');
function findOrder(id, at) { throw new Error('Order ' + id + ' not found at ' + at); }
function findOrderItem() { const o = undefined; return o.id; }
function readConfigFile(p) { return fs.readFileSync(p, 'utf8'); }
function parseBody(s) { return JSON.parse(s); }
async function chargeCard() { await Promise.resolve(); throw new Error('Card declined'); }
async function checkout() { await chargeCard(); }
async function retryCheckout() { await chargeCard(); }
function chargeWrap(msg) { try { throw new Error(msg); } catch (cause) { throw new Error('Failed to charge', { cause }); } }
function aggregate() { return Promise.any([Promise.reject(new Error('a')), Promise.reject(new Error('b'))]); }
function useLib(m) { return require('libx').doIt(m); }
function useLibAlt(m) { return require('libx').doIt(m); }
module.exports = { findOrder, findOrderItem, readConfigFile, parseBody, checkout, retryCheckout, chargeWrap, aggregate, useLib, useLibAlt };
`;
const usersSrc = `function findUser() { const u = undefined; return u.id; }
module.exports = { findUser };
`;
const netSrc = `const net = require('node:net');
function callPaymentsApi(port) { return new Promise((_, reject) => { net.connect(port, '127.0.0.1').on('error', reject); }); }
function callInventoryApi(port) { return new Promise((_, reject) => { net.connect(port, '127.0.0.1').on('error', reject); }); }
module.exports = { callPaymentsApi, callInventoryApi };
`;
const libSrc = `class LibError extends Error { constructor(m) { super(m); this.name = 'LibError'; } }
exports.doIt = (m) => { throw new LibError(m); };
`;

function deploy(name, { pad = 0 } = {}) {
  const root = path.join(base, name);
  const w = (rel, body) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); };
  const padding = '// padding line to shift line numbers (simulates a later release)\n'.repeat(pad);
  w('src/db/pool.mjs', padding + poolSrc);
  w('src/orders.cjs', padding + ordersSrc);
  w('src/users.cjs', padding + usersSrc);
  w('src/net.cjs', padding + netSrc);
  w('node_modules/libx/index.js', libSrc);
  return root;
}

const rootA = deploy('app-a');
const rootB = deploy('app-b', { pad: 15 });
const requireA = createRequire(path.join(rootA, 'x.cjs'));
const requireB = createRequire(path.join(rootB, 'x.cjs'));
const poolA = await import(pathToFileURL(path.join(rootA, 'src/db/pool.mjs')).href);
const poolB = await import(pathToFileURL(path.join(rootB, 'src/db/pool.mjs')).href);
const ordersA = requireA('./src/orders.cjs');
const ordersB = requireB('./src/orders.cjs');
const usersA = requireA('./src/users.cjs');
const netA = requireA('./src/net.cjs');

const events = [];
let seq = 0;
function add({ group, tier, note, err, rootDir, kind = 'real', fingerprint }) {
  const isErr = err instanceof Error;
  events.push({
    id: `e${String(++seq).padStart(3, '0')}`, group, tier, note, kind,
    type: isErr ? err.name : 'NonErrorThrown',
    message: isErr ? err.message : String(err),
    stack: isErr ? err.stack : undefined,
    rootDir, ...(fingerprint ? { fingerprint } : {}),
  });
}
const catchSync = (fn) => { try { fn(); } catch (e) { return e; } throw new Error('expected throw'); };
const catchAsync = async (fn) => { try { await fn(); } catch (e) { return e; } throw new Error('expected rejection'); };
const G = 'gated'; // must group exactly as labeled
const J = 'judgment'; // product judgment; reported, not gated
const L = 'limitation'; // known failing ideal; documented

// ---- GATED -------------------------------------------------------------------------------------------------
for (const ms of [5000, 3000, 7500]) add({ group: 'DB_TIMEOUT_PAYMENT', tier: G, note: 'same error, different request values', err: catchSync(() => poolA.handlePayment(ms)), rootDir: rootA });
for (const ms of [4000, 6000]) add({ group: 'DB_TIMEOUT_PAYMENT', tier: G, note: 'same error after redeploy: different line numbers AND different root dir', err: catchSync(() => poolB.handlePayment(ms)), rootDir: rootB });
for (const cfg of [undefined, {}, { pool: null }]) add({ group: 'PARSECONFIG_TYPEERROR', tier: G, note: 'same source line, different TypeError messages', err: catchSync(() => poolA.parseConfig(cfg)), rootDir: rootA });
for (let i = 0; i < 3; i++) add({ group: 'ORDER_NOT_FOUND', tier: G, note: 'dynamic uuid + ISO timestamp in message', err: catchSync(() => ordersA.findOrder(crypto.randomUUID(), new Date(Date.now() + i * 86400000).toISOString())), rootDir: rootA });
for (let i = 0; i < 2; i++) add({ group: 'TYPEERROR_ORDERITEM', tier: G, note: 'same type+message as TYPEERROR_USER but different stack', err: catchSync(() => ordersA.findOrderItem()), rootDir: rootA });
for (let i = 0; i < 2; i++) add({ group: 'TYPEERROR_USER', tier: G, note: 'same type+message as TYPEERROR_ORDERITEM but different stack', err: catchSync(() => usersA.findUser()), rootDir: rootA });
for (const x of ['abc', 'xyz']) add({ group: 'VALIDATE_VALIDATIONERROR', tier: G, note: 'same function, ValidationError', err: catchSync(() => poolA.validate(x)), rootDir: rootA });
for (let i = 0; i < 2; i++) add({ group: 'VALIDATE_TYPEERROR', tier: G, note: 'same function, different error type', err: catchSync(() => poolA.validate(null)), rootDir: rootA });
for (let i = 0; i < 3; i++) add({ group: 'ENOENT_READCONFIG', tier: G, note: 'node:fs internals first, different paths in message', err: catchSync(() => ordersA.readConfigFile(path.join(base, `missing-${crypto.randomBytes(4).toString('hex')}.json`))), rootDir: rootA });
for (const s of ['{bad', '', '[1,2']) add({ group: 'JSONPARSE', tier: G, note: 'native JSON.parse, message varies with input', err: catchSync(() => ordersA.parseBody(s)), rootDir: rootA });
for (const m of ['user 5 rejected', 'user 91 rejected']) add({ group: 'NONERROR_USER_REJECTED', tier: G, note: 'thrown string, no stack, template fallback', err: m, rootDir: rootA });
add({ group: 'NONERROR_TIMEOUT', tier: G, note: 'thrown string with a different template', err: 'Timeout after 5000ms', rootDir: rootA });
for (const m of ['Gateway 502 from upstream-7', 'Gateway 503 from upstream-9']) { const e = new Error(m); delete e.stack; Object.defineProperty(e, 'stack', { value: undefined }); add({ group: 'GATEWAY_NO_STACK', tier: G, note: 'Error with missing stack, template fallback', err: e, rootDir: rootA }); }
for (let i = 0; i < 3; i++) add({ group: 'RECURSE_A', tier: G, note: 'RangeError, truncated 10-frame stack of one function', err: catchSync(() => poolA.recurse(i)), rootDir: rootA });
for (let i = 0; i < 2; i++) add({ group: 'RECURSE_B', tier: G, note: 'RangeError from a different recursive function', err: catchSync(() => poolA.recurseB(i)), rootDir: rootA });
for (const m of ['bad A', 'bad B', 'bad C']) add({ group: 'LIB_VIA_USELIB', tier: G, note: 'throw inside node_modules, called from useLib', err: catchSync(() => ordersA.useLib(m)), rootDir: rootA });
for (const m of ['bad D', 'bad E']) add({ group: 'LIB_VIA_USELIBALT', tier: G, note: 'same library error, different app caller', err: catchSync(() => ordersA.useLibAlt(m)), rootDir: rootA });
for (const m of ['socket hang up', 'ETIMEDOUT 10.0.0.5:443', 'read ECONNRESET']) add({ group: 'CHARGE_WRAP', tier: G, note: 'error with cause chain; cause message varies', err: catchSync(() => ordersA.chargeWrap(m)), rootDir: rootA });
for (let i = 0; i < 2; i++) add({ group: 'AGGREGATE', tier: G, note: 'AggregateError from Promise.any', err: await catchAsync(() => ordersA.aggregate()), rootDir: rootA });
for (const ms of [1, 2]) add({ group: 'RUNANON_A', tier: G, note: 'anonymous callback in runAnon', err: catchSync(() => poolA.runAnon([ms])), rootDir: rootA });
for (const ms of [1, 2]) add({ group: 'RUNANON_B', tier: G, note: 'anonymous callback in runAnon2 (different enclosing function)', err: catchSync(() => poolA.runAnon2([ms])), rootDir: rootA });
for (let i = 0; i < 2; i++) add({ group: 'CARD_DECLINED_CUSTOM_FP', tier: G, note: 'explicit fingerprint override from different sites', err: catchSync(() => ordersA.findOrder('x', 'y')), rootDir: rootA, fingerprint: ['payment', 'card-declined'] });
add({ group: 'CARD_DECLINED_CUSTOM_FP', tier: G, note: 'explicit fingerprint override from another site', err: catchSync(() => poolA.parseConfig(undefined)), rootDir: rootA, fingerprint: ['payment', 'card-declined'] });

// ---- JUDGMENT (caller-sensitivity; ideal = same root cause) ------------------------------------------------
for (const ms of [5000, 3000]) add({ group: 'DB_TIMEOUT_PAYMENT', tier: J, note: 'same throw site reached from a different caller (handleRefund)', err: catchSync(() => poolA.handleRefund(ms)), rootDir: rootA });
add({ group: 'CARD_DECLINED_ASYNC', tier: G, note: 'async stack via checkout', err: await catchAsync(() => ordersA.checkout()), rootDir: rootA });
add({ group: 'CARD_DECLINED_ASYNC', tier: G, note: 'async stack via checkout (repeat)', err: await catchAsync(() => ordersA.checkout()), rootDir: rootA });
add({ group: 'CARD_DECLINED_ASYNC', tier: J, note: 'same throw site via retryCheckout caller', err: await catchAsync(() => ordersA.retryCheckout()), rootDir: rootA });

// ---- KNOWN LIMITATIONS (ideal grouping v1 cannot achieve) ---------------------------------------------------
for (const port of [1, 2]) add({ group: 'ECONNREFUSED_PAYMENTS', tier: L, note: 'only node:net frames, no app frames', err: await catchAsync(() => netA.callPaymentsApi(port)), rootDir: rootA });
for (const port of [1, 2]) add({ group: 'ECONNREFUSED_INVENTORY', tier: L, note: 'different caller, identical internals-only stack as payments', err: await catchAsync(() => netA.callInventoryApi(port)), rootDir: rootA });
add({ group: 'TWOANON_1', tier: L, note: 'anonymous arrow inside twoAnon', err: catchSync(() => poolA.twoAnon(true, [1])), rootDir: rootA });
add({ group: 'TWOANON_2', tier: L, note: 'anonymous function inside the SAME enclosing function', err: catchSync(() => poolA.twoAnon(false, [1])), rootDir: rootA });
add({ group: 'DB_TIMEOUT_PAYMENT', tier: L, note: 'same error as DB_TIMEOUT_PAYMENT but SDK rootDir NOT configured (absolute paths differ per deployment)', err: catchSync(() => poolB.handlePayment(1234)), rootDir: null });
add({ group: 'DB_TIMEOUT_PAYMENT', tier: L, note: 'same error as DB_TIMEOUT_PAYMENT, rootDir NOT configured, other deployment root', err: catchSync(() => poolA.handlePayment(4321)), rootDir: null });

// ---- SYNTHETIC (formats not producible on this machine; hand-written, labeled kind=synthetic) -----------------
const synBase = 'Error: boom\n    at handle (%A%/src/a.js:10:5)\n    at run (%A%/src/b.js:3:1)\n    at Module._compile (node:internal/modules/cjs/loader:1554:14)';
events.push({ id: `e${String(++seq).padStart(3, '0')}`, group: 'SYN_PATH_STYLES', tier: G, kind: 'synthetic', note: 'POSIX absolute path', type: 'Error', message: 'boom', stack: synBase.replaceAll('%A%', '/srv/app'), rootDir: '/srv/app' });
events.push({ id: `e${String(++seq).padStart(3, '0')}`, group: 'SYN_PATH_STYLES', tier: G, kind: 'synthetic', note: 'Windows backslash path', type: 'Error', message: 'boom', stack: synBase.replaceAll('%A%/', 'C:\\srv\\app\\').replaceAll('/src/', 'src\\').replace('src\\a.js', 'src\\a.js').replace('src\\b.js', 'src\\b.js'), rootDir: 'C:\\srv\\app' });
events.push({ id: `e${String(++seq).padStart(3, '0')}`, group: 'SYN_PATH_STYLES', tier: G, kind: 'synthetic', note: 'ESM file:// URL', type: 'Error', message: 'boom', stack: synBase.replaceAll('%A%', 'file:///C:/srv/app'), rootDir: 'C:/srv/app' });
for (const [fn, n] of [['e', 1234], ['e', 9876]]) events.push({ id: `e${String(++seq).padStart(3, '0')}`, group: 'MINIFIED_BUG_1', tier: L, kind: 'synthetic', note: 'minified bundle frame names (non-Node, unsupported)', type: 'TypeError', message: `x is not a function (${n})`, stack: `TypeError: x\n    at ${fn} (https://cdn.example.com/app.min.js:1:${n})\n    at t (https://cdn.example.com/app.min.js:1:555)`, rootDir: null });
events.push({ id: `e${String(++seq).padStart(3, '0')}`, group: 'MINIFIED_BUG_2', tier: L, kind: 'synthetic', note: 'a DIFFERENT bug with the same minified names', type: 'TypeError', message: 'y is not a function', stack: 'TypeError: y\n    at e (https://cdn.example.com/app.min.js:1:7777)\n    at t (https://cdn.example.com/app.min.js:1:555)', rootDir: null });

// ---- sanitize temp roots ----------------------------------------------------------------------------------
function sanitize(text) {
  if (typeof text !== 'string') return text;
  let out = text;
  for (const [root, fake] of [[rootA, 'C:\\srv\\app-a'], [rootB, 'C:\\srv\\app-b'], [base, 'C:\\srv']]) {
    const fwd = root.replaceAll('\\', '/');
    out = out.replaceAll(root, fake).replaceAll(`file:///${fwd}`, `file:///${fake.replaceAll('\\', '/')}`).replaceAll(fwd, fake.replaceAll('\\', '/'));
  }
  return out;
}
const fakeRoot = (r) => (r === rootA ? 'C:\\srv\\app-a' : r === rootB ? 'C:\\srv\\app-b' : r);
for (const e of events) { e.stack = sanitize(e.stack); e.message = sanitize(e.message); e.rootDir = fakeRoot(e.rootDir); }

fs.mkdirSync(path.join(here, 'corpus'), { recursive: true });
fs.writeFileSync(path.join(here, 'corpus', 'corpus.json'), JSON.stringify({ node: process.version, platform: process.platform, generated_by: 'generate-corpus.mjs (real errors thrown from real temp source files)', events }, null, 2));
fs.rmSync(base, { recursive: true, force: true });
console.log(`wrote ${events.length} events (${events.filter((e) => e.kind === 'real').length} real, ${events.filter((e) => e.kind === 'synthetic').length} synthetic)`);
