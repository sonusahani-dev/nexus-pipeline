import { fatal } from '../lib/harness.mjs';
import * as j from '../services/jobs-runner/jobs.mjs';

export default {
  id: 'async-failures',
  family: 'async',
  service: 'jobs-runner',
  root_cause: 'Asynchronous failures with no surrounding catch in the jobs-runner: unhandled promise rejections, errors thrown inside timer callbacks and unhandled emitter error events.',
  groups: {
    'async.email-rejection': 'scheduleEmail rejects after an await and nobody handles the promise (unhandledRejection)',
    'async.crm-rejection': 'syncCrm dereferences a null record after an await and nobody handles the promise: another function',
    'async.retry-timer': 'startRetryTimer throws inside its setTimeout callback (uncaughtException)',
    'async.heartbeat-timer': 'startHeartbeat throws inside ITS OWN setTimeout callback (another bug in the same file, the callback has the same inferred name)',
    'async.queue-emitter': 'failQueueItem emits an error event on an EventEmitter that has no listener (uncaughtException)',
    'async.mirrors-aggregate': 'fetchFromMirrors: Promise.any rejects with AggregateError because every mirror failed',
  },
  notes: 'Captured with handled=false and severity fatal, as the SDK reports uncaughtException / unhandledRejection. The harness replaces the process handlers only while a case runs.',
  async setup() { return {}; },
  async teardown() {},
  cases: [
    ...[[1, 1], [2, 3], [3, 2]].map(([id, attempt]) => ({ key: `email-${id}`, group: 'async.email-rejection', handled: false, severity: 'fatal', run: () => fatal.unhandledRejection(() => { j.scheduleEmail({ id: `e-${id}`, attempt }); }) })),
    ...[1, 2].map((id) => ({ key: `crm-${id}`, group: 'async.crm-rejection', handled: false, severity: 'fatal', run: () => fatal.unhandledRejection(() => { j.syncCrm({ id: `c-${id}` }); }) })),
    ...[[1, 3], [2, 5], [3, 4]].map(([id, n]) => ({ key: `retry-${id}`, group: 'async.retry-timer', handled: false, severity: 'fatal', run: () => fatal.uncaught(() => j.startRetryTimer(`t-${id}`, n)) })),
    ...[1, 2].map((id) => ({
      key: `heartbeat-${id}`, group: 'async.heartbeat-timer', handled: false, severity: 'fatal', run: () => fatal.uncaught(() => j.startHeartbeat(`w-${id}`)),
      limitation: { kind: 'over_merge', with_group: 'async.retry-timer', note: 'two different timer callbacks in the same file have the same inferred function name (Timeout._onTimeout), same file, same type: v1 cannot tell them apart (S-7 L2)' },
    })),
    ...[1, 2, 3].map((id) => ({ key: `emitter-${id}`, group: 'async.queue-emitter', handled: false, severity: 'fatal', run: () => fatal.uncaught(() => j.failQueueItem(`q-${id}`)) })),
    ...[['a', 'b'], ['x', 'y', 'z']].map((names, i) => ({ key: `mirrors-${i}`, group: 'async.mirrors-aggregate', run: () => j.fetchFromMirrors(names) })),
  ],
};
