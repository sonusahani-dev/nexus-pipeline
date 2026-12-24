// A real Node.js application instrumented with the NEXUS SDK. It logs a handled failure and then crashes with an uncaught
// error (exit code 1 must be preserved). Used by the end-to-end walking-skeleton proof (tools/e2e/run.mjs).
import { init, captureException } from '../../packages/sdk-node/dist/index.js';

const [key, endpoint, label] = process.argv.slice(2);
init({ key, endpoint, service: 'demo-checkout', release: 'v1.0.0', captureUncaught: true, flushIntervalMs: 200 });

function chargeCard(orderId) {
  const err = new Error(`Payment gateway timeout for order ${orderId} (${label})`);
  err.name = 'GatewayTimeoutError';
  throw err;
}

for (const orderId of ['ord_1001', 'ord_1002', 'ord_1003']) {
  try { chargeCard(orderId); } catch (e) { captureException(e, { attributes: { route: '/checkout', order: orderId } }); }
}

setTimeout(() => { throw new TypeError(`Cannot read properties of undefined (reading 'total') [${label}]`); }, 300);
