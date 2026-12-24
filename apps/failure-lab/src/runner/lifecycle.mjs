// Runner lifecycle state machine (Milestone 2.1 - Offline Runner Foundation).
// Pure state transition manager; enforces legal progression.

export const RUNNER_STATES = Object.freeze({
  IDLE: 'IDLE',
  CONFIGURED: 'CONFIGURED',
  PREFLIGHT: 'PREFLIGHT',
  REPLAYING: 'REPLAYING',
  REPLAY_COMPLETED: 'REPLAY_COMPLETED',
  SETTLING: 'SETTLING',
  EVALUATING: 'EVALUATING',
  COMPLETED: 'COMPLETED',
  ABORTED: 'ABORTED',
});

const ALLOWED_TRANSITIONS = new Map([
  [RUNNER_STATES.IDLE, new Set([RUNNER_STATES.CONFIGURED, RUNNER_STATES.ABORTED])],
  [RUNNER_STATES.CONFIGURED, new Set([RUNNER_STATES.PREFLIGHT, RUNNER_STATES.ABORTED])],
  [RUNNER_STATES.PREFLIGHT, new Set([RUNNER_STATES.REPLAYING, RUNNER_STATES.ABORTED])],
  [RUNNER_STATES.REPLAYING, new Set([RUNNER_STATES.REPLAY_COMPLETED, RUNNER_STATES.ABORTED])],
  [RUNNER_STATES.REPLAY_COMPLETED, new Set([RUNNER_STATES.SETTLING, RUNNER_STATES.ABORTED])],
  [RUNNER_STATES.SETTLING, new Set([RUNNER_STATES.EVALUATING, RUNNER_STATES.ABORTED])],
  [RUNNER_STATES.EVALUATING, new Set([RUNNER_STATES.COMPLETED, RUNNER_STATES.ABORTED])],
  [RUNNER_STATES.COMPLETED, new Set()],
  [RUNNER_STATES.ABORTED, new Set()],
]);

export class RunnerLifecycle {
  constructor(initialState = RUNNER_STATES.IDLE) {
    if (!Object.values(RUNNER_STATES).includes(initialState)) {
      throw new Error(`Invalid initial runner state: ${initialState}`);
    }
    this._state = initialState;
    this._history = [{ state: initialState, timestampMs: Date.now() }];
  }

  get state() {
    return this._state;
  }

  get history() {
    return [...this._history];
  }

  isTerminal() {
    return this._state === RUNNER_STATES.COMPLETED || this._state === RUNNER_STATES.ABORTED;
  }

  transition(nextState, metadata = {}) {
    if (!Object.values(RUNNER_STATES).includes(nextState)) {
      throw new Error(`Invalid runner state target: ${nextState}`);
    }
    const allowed = ALLOWED_TRANSITIONS.get(this._state);
    if (!allowed || !allowed.has(nextState)) {
      throw new Error(`Illegal runner state transition from ${this._state} to ${nextState}`);
    }

    this._state = nextState;
    this._history.push({
      state: nextState,
      timestampMs: Date.now(),
      ...metadata,
    });
    return this._state;
  }

  abort(reason, error = null) {
    return this.transition(RUNNER_STATES.ABORTED, {
      reason,
      errorMessage: error?.message ?? null,
    });
  }
}
