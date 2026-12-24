// Unit tests for runner lifecycle state machine (Milestone 2.1).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RunnerLifecycle, RUNNER_STATES } from '../src/runner/lifecycle.mjs';

test('runner-lifecycle: initializes in IDLE state by default', () => {
  const runner = new RunnerLifecycle();
  assert.equal(runner.state, RUNNER_STATES.IDLE);
  assert.equal(runner.isTerminal(), false);
  assert.equal(runner.history.length, 1);
  assert.equal(runner.history[0].state, RUNNER_STATES.IDLE);
});

test('runner-lifecycle: supports custom valid initial state and rejects invalid', () => {
  const configured = new RunnerLifecycle(RUNNER_STATES.CONFIGURED);
  assert.equal(configured.state, RUNNER_STATES.CONFIGURED);

  assert.throws(() => new RunnerLifecycle('UNKNOWN_STATE'), /Invalid initial runner state/);
});

test('runner-lifecycle: follows happy path transitions through COMPLETED', () => {
  const lifecycle = new RunnerLifecycle();

  assert.equal(lifecycle.transition(RUNNER_STATES.CONFIGURED), RUNNER_STATES.CONFIGURED);
  assert.equal(lifecycle.transition(RUNNER_STATES.PREFLIGHT), RUNNER_STATES.PREFLIGHT);
  assert.equal(lifecycle.transition(RUNNER_STATES.REPLAYING), RUNNER_STATES.REPLAYING);
  assert.equal(lifecycle.transition(RUNNER_STATES.REPLAY_COMPLETED), RUNNER_STATES.REPLAY_COMPLETED);
  assert.equal(lifecycle.transition(RUNNER_STATES.SETTLING), RUNNER_STATES.SETTLING);
  assert.equal(lifecycle.transition(RUNNER_STATES.EVALUATING), RUNNER_STATES.EVALUATING);
  assert.equal(lifecycle.transition(RUNNER_STATES.COMPLETED), RUNNER_STATES.COMPLETED);

  assert.equal(lifecycle.isTerminal(), true);
  assert.equal(lifecycle.history.length, 8);
});

test('runner-lifecycle: strictly rejects illegal transitions', () => {
  const lifecycle = new RunnerLifecycle();

  // Cannot jump from IDLE to REPLAYING
  assert.throws(
    () => lifecycle.transition(RUNNER_STATES.REPLAYING),
    /Illegal runner state transition from IDLE to REPLAYING/
  );

  // Advance to CONFIGURED
  lifecycle.transition(RUNNER_STATES.CONFIGURED);

  // Cannot jump backwards from CONFIGURED to IDLE
  assert.throws(
    () => lifecycle.transition(RUNNER_STATES.IDLE),
    /Illegal runner state transition from CONFIGURED to IDLE/
  );

  // Advance to terminal COMPLETED
  lifecycle.transition(RUNNER_STATES.PREFLIGHT);
  lifecycle.transition(RUNNER_STATES.REPLAYING);
  lifecycle.transition(RUNNER_STATES.REPLAY_COMPLETED);
  lifecycle.transition(RUNNER_STATES.SETTLING);
  lifecycle.transition(RUNNER_STATES.EVALUATING);
  lifecycle.transition(RUNNER_STATES.COMPLETED);

  // Cannot transition out of COMPLETED
  assert.throws(
    () => lifecycle.transition(RUNNER_STATES.IDLE),
    /Illegal runner state transition from COMPLETED to IDLE/
  );
  assert.throws(
    () => lifecycle.transition(RUNNER_STATES.ABORTED),
    /Illegal runner state transition from COMPLETED to ABORTED/
  );
});

test('runner-lifecycle: allows aborting from non-terminal states with reason and error', () => {
  const statesToTest = [
    RUNNER_STATES.IDLE,
    RUNNER_STATES.CONFIGURED,
    RUNNER_STATES.PREFLIGHT,
    RUNNER_STATES.REPLAYING,
    RUNNER_STATES.REPLAY_COMPLETED,
    RUNNER_STATES.SETTLING,
    RUNNER_STATES.EVALUATING,
  ];

  for (const st of statesToTest) {
    const lifecycle = new RunnerLifecycle(st);
    lifecycle.abort('Manual cancellation test', new Error('Test error'));
    assert.equal(lifecycle.state, RUNNER_STATES.ABORTED);
    assert.equal(lifecycle.isTerminal(), true);

    const lastEntry = lifecycle.history[lifecycle.history.length - 1];
    assert.equal(lastEntry.state, RUNNER_STATES.ABORTED);
    assert.equal(lastEntry.reason, 'Manual cancellation test');
    assert.equal(lastEntry.errorMessage, 'Test error');

    // Cannot transition out of ABORTED
    assert.throws(
      () => lifecycle.transition(RUNNER_STATES.IDLE),
      /Illegal runner state transition from ABORTED/
    );
  }
});
