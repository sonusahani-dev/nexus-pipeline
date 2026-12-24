// Dependency-injection tokens (explicit @Inject keeps wiring visible and independent of decorator-metadata tooling).
export const CONFIG = Symbol('CONFIG');
export const DB_APP = Symbol('DB_APP');
export const DB_WORKER = Symbol('DB_WORKER');
export const CLOCK = Symbol('CLOCK');
export const BOSS = Symbol('BOSS');
export const INGEST_QUEUE = Symbol('INGEST_QUEUE');

export interface Clock { now(): number }
export const systemClock: Clock = { now: () => Date.now() };
