// Deterministic replay timeline and timestamp calculations (Milestone 2.1 - Offline Runner Foundation).
// Pure mathematical functions; no network calls or wall-clock dependencies.

export const SCENARIO_3_CONSTANTS = Object.freeze({
  scenarioId: 'elevated-500s',
  defaultSeed: 42,
  counts: Object.freeze({
    exception: 540,
    metric: 30,
    metricBaseline: 12,
    metricFault: 18,
    log: 0,
    deployment: 0,
    total: 570,
  }),
  offsets: Object.freeze({
    earliestMs: -120_000,
    logicalOnsetMs: 0,
    finalSignalMs: 179_700,
    baselineStepMs: 10_000,
    faultMetricStepMs: 10_000,
    exceptionDurationMs: 180_000,
    pacingDurationMs: 300_000,
  }),
});

/**
 * Calculates logical onset T0 given Tstart (the wall-clock moment the earliest baseline signal is replayed).
 * By definition, earliest signal offset is -120s, so T0 = Tstart + 120s.
 */
export function calculateOnsetT0(startTimeMs) {
  if (typeof startTimeMs !== 'number' || !Number.isFinite(startTimeMs)) {
    throw new Error(`Invalid startTimeMs: ${startTimeMs}`);
  }
  return startTimeMs + Math.abs(SCENARIO_3_CONSTANTS.offsets.earliestMs);
}

/**
 * Calculates the wire occurred_at ISO timestamp for a signal offset relative to logical onset T0.
 */
export function offsetToOccurredAt(tOffsetMs, onsetMs) {
  if (typeof tOffsetMs !== 'number' || !Number.isFinite(tOffsetMs)) {
    throw new Error(`Invalid tOffsetMs: ${tOffsetMs}`);
  }
  return new Date(onsetMs + tOffsetMs).toISOString();
}

/**
 * Computes scheduled delivery times and re-timed envelopes for all signals.
 * @param {Array<{ t_offset_ms: number, envelope: object, label_tags?: string[] }>} signals
 * @param {{ startTimeMs: number }} opts
 */
export function computeReplaySchedule(signals, { startTimeMs }) {
  if (!Array.isArray(signals)) {
    throw new Error('signals must be an array');
  }
  const onsetMs = calculateOnsetT0(startTimeMs);
  const scheduled = [];

  for (let i = 0; i < signals.length; i++) {
    const s = signals[i];
    if (typeof s.t_offset_ms !== 'number' || !Number.isFinite(s.t_offset_ms)) {
      throw new Error(`Signal at index ${i} has invalid t_offset_ms: ${s.t_offset_ms}`);
    }
    const wireOccurredAt = offsetToOccurredAt(s.t_offset_ms, onsetMs);
    // Scheduled execution offset relative to Tstart: offset + 120,000 ms
    const scheduledOffsetMs = s.t_offset_ms - SCENARIO_3_CONSTANTS.offsets.earliestMs;
    const scheduledAtMs = startTimeMs + scheduledOffsetMs;

    scheduled.push({
      index: i,
      t_offset_ms: s.t_offset_ms,
      scheduledOffsetMs,
      scheduledAtMs,
      envelope: {
        ...s.envelope,
        occurred_at: wireOccurredAt,
      },
      label_tags: s.label_tags ?? [],
    });
  }

  // Ensure chronological order
  scheduled.sort((a, b) => a.scheduledOffsetMs - b.scheduledOffsetMs || a.index - b.index);
  return scheduled;
}

/**
 * Groups scheduled signals into 1-second logical replay batches for deterministic HTTP transmission.
 * @param {Array<object>} scheduledSignals - output from computeReplaySchedule
 * @param {{ runId: string, batchIntervalMs?: number }} opts
 */
export function buildBatchedSchedule(scheduledSignals, { runId, batchIntervalMs = 1_000 }) {
  if (!Array.isArray(scheduledSignals)) {
    throw new Error('scheduledSignals must be an array');
  }
  if (typeof runId !== 'string' || !runId.trim()) {
    throw new Error('runId is required for batch key generation');
  }

  const batches = new Map();
  for (const item of scheduledSignals) {
    const batchIndex = Math.floor(item.scheduledOffsetMs / batchIntervalMs);
    let b = batches.get(batchIndex);
    if (!b) {
      b = {
        batchIndex,
        scheduledOffsetMs: batchIndex * batchIntervalMs,
        scheduledAtMs: item.scheduledAtMs,
        idempotencyKey: `lab-s3-${runId}-b${batchIndex}`,
        signals: [],
      };
      batches.set(batchIndex, b);
    }
    b.signals.push(item);
  }

  return Array.from(batches.values()).sort((a, b) => a.batchIndex - b.batchIndex);
}

/**
 * Calculates the processing settle window following replay completion.
 * Replay completion is defined as the wall-clock moment when the HTTP 202 response
 * for the final batch is received.
 */
export function calculateSettleWindow(replayCompletedAtMs, settleTimeoutMs = 90_000) {
  if (typeof replayCompletedAtMs !== 'number' || !Number.isFinite(replayCompletedAtMs)) {
    throw new Error(`Invalid replayCompletedAtMs: ${replayCompletedAtMs}`);
  }
  if (typeof settleTimeoutMs !== 'number' || settleTimeoutMs <= 0) {
    throw new Error(`Invalid settleTimeoutMs: ${settleTimeoutMs}`);
  }
  return {
    settleStartMs: replayCompletedAtMs,
    settleDeadlineMs: replayCompletedAtMs + settleTimeoutMs,
    durationMs: settleTimeoutMs,
  };
}

/**
 * Verifies that a set of raw signals matches exact Scenario 3 (Elevated 500s) specification.
 * Throws an Error with detailed discrepancy if anything does not match.
 */
export function verifyScenario3Signals(signals) {
  if (!Array.isArray(signals)) {
    throw new Error('Signals must be an array');
  }
  const expected = SCENARIO_3_CONSTANTS.counts;
  const counts = { exception: 0, metric: 0, metricBaseline: 0, metricFault: 0, log: 0, deployment: 0 };
  const baselineOffsets = [];
  const faultOffsets = [];

  for (const s of signals) {
    const type = s.envelope?.event_type;
    if (type === 'exception') {
      counts.exception++;
    } else if (type === 'metric') {
      counts.metric++;
      if (s.t_offset_ms < 0) {
        counts.metricBaseline++;
        baselineOffsets.push(s.t_offset_ms);
      } else {
        counts.metricFault++;
        faultOffsets.push(s.t_offset_ms);
      }
    } else if (type === 'log') {
      counts.log++;
    } else if (type === 'deployment') {
      counts.deployment++;
    }
  }

  if (counts.exception !== expected.exception) {
    throw new Error(`Scenario 3 count mismatch: expected ${expected.exception} exceptions, got ${counts.exception}`);
  }
  if (counts.metric !== expected.metric) {
    throw new Error(`Scenario 3 count mismatch: expected ${expected.metric} metrics, got ${counts.metric}`);
  }
  if (counts.metricBaseline !== expected.metricBaseline) {
    throw new Error(`Scenario 3 baseline metric mismatch: expected ${expected.metricBaseline}, got ${counts.metricBaseline}`);
  }
  if (counts.metricFault !== expected.metricFault) {
    throw new Error(`Scenario 3 fault metric mismatch: expected ${expected.metricFault}, got ${counts.metricFault}`);
  }
  if (counts.log !== expected.log) {
    throw new Error(`Scenario 3 log mismatch: expected ${expected.log}, got ${counts.log}`);
  }
  if (counts.deployment !== expected.deployment) {
    throw new Error(`Scenario 3 deployment mismatch: expected ${expected.deployment}, got ${counts.deployment}`);
  }
  if (signals.length !== expected.total) {
    throw new Error(`Scenario 3 total mismatch: expected ${expected.total}, got ${signals.length}`);
  }

  // Verify baseline offsets
  const expectedBaselineOffsets = [-120000, -110000, -100000, -90000, -80000, -70000, -60000, -50000, -40000, -30000, -20000, -10000];
  for (let i = 0; i < expectedBaselineOffsets.length; i++) {
    if (baselineOffsets[i] !== expectedBaselineOffsets[i]) {
      throw new Error(`Baseline offset mismatch at index ${i}: expected ${expectedBaselineOffsets[i]}, got ${baselineOffsets[i]}`);
    }
  }

  // Verify fault offsets
  const expectedFaultOffsets = [0, 10000, 20000, 30000, 40000, 50000, 60000, 70000, 80000, 90000, 100000, 110000, 120000, 130000, 140000, 150000, 160000, 170000];
  for (let i = 0; i < expectedFaultOffsets.length; i++) {
    if (faultOffsets[i] !== expectedFaultOffsets[i]) {
      throw new Error(`Fault metric offset mismatch at index ${i}: expected ${expectedFaultOffsets[i]}, got ${faultOffsets[i]}`);
    }
  }

  // Verify earliest and latest signal offsets
  const earliest = signals[0]?.t_offset_ms;
  const latest = signals[signals.length - 1]?.t_offset_ms;
  if (earliest !== SCENARIO_3_CONSTANTS.offsets.earliestMs) {
    throw new Error(`Earliest offset mismatch: expected ${SCENARIO_3_CONSTANTS.offsets.earliestMs}, got ${earliest}`);
  }
  if (latest !== SCENARIO_3_CONSTANTS.offsets.finalSignalMs) {
    throw new Error(`Latest offset mismatch: expected ${SCENARIO_3_CONSTANTS.offsets.finalSignalMs}, got ${latest}`);
  }

  return true;
}
