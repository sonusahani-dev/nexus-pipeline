// Background job code paths whose errors never reach a try/catch: unhandled rejections, timer callbacks, emitter 'error' events.
import { EventEmitter } from 'node:events';
import { logger } from '../_log.mjs';

const log = logger('jobs-runner');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function scheduleEmail(job) {
  log.info(`email job ${job.id} started`);
  await sleep(5);
  throw new Error(`smtp relay refused job ${job.id} (attempt ${job.attempt})`);
}

export async function syncCrm(job) {
  log.info(`crm sync ${job.id} started`);
  await sleep(5);
  const record = await Promise.resolve(null);
  return record.contacts.length;
}

export function startRetryTimer(id, attempts) {
  log.warn(`retry timer armed for ${id}`);
  setTimeout(() => {
    throw new Error(`retries exhausted for ${id} after ${attempts} attempts`);
  }, 5);
}

export function startHeartbeat(id) {
  log.warn(`heartbeat armed for ${id}`);
  setTimeout(() => {
    throw new Error(`heartbeat lost for worker ${id}`);
  }, 5);
}

const queue = new EventEmitter();
export function failQueueItem(id) {
  log.warn(`queue item ${id} will fail`);
  setImmediate(() => {
    queue.emit('error', new Error(`queue item ${id} failed with no error listener`));
  });
}

export async function fetchFromMirrors(names) {
  log.info(`fetching from mirrors ${names.join(',')}`);
  return Promise.any(names.map(async (n) => { throw new Error(`mirror ${n} unreachable`); }));
}
