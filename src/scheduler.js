import { normalizeScenario, PHASE } from './model.js';
import { buildReport } from './report.js';

class MinHeap {
  #items = [];
  #seq = 0;

  push(event) {
    const node = { seq: this.#seq++, ...event };
    const items = this.#items;
    items.push(node);
    let index = items.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (eventLess(items[index], items[parent])) {
        [items[index], items[parent]] = [items[parent], items[index]];
        index = parent;
      } else {
        break;
      }
    }
    return node;
  }

  pop() {
    const items = this.#items;
    if (items.length === 0) return undefined;
    const top = items[0];
    const last = items.pop();
    if (items.length > 0) {
      items[0] = last;
      let index = 0;
      for (;;) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < items.length && eventLess(items[left], items[smallest])) smallest = left;
        if (right < items.length && eventLess(items[right], items[smallest])) smallest = right;
        if (smallest === index) break;
        [items[index], items[smallest]] = [items[smallest], items[index]];
        index = smallest;
      }
    }
    return top;
  }

  get size() {
    return this.#items.length;
  }
}

function eventLess(a, b) {
  if (a.time !== b.time) return a.time < b.time;
  if (a.phase !== b.phase) return a.phase < b.phase;
  return a.seq < b.seq;
}

function compareAttempts(a, b, ordering) {
  if (ordering === 'fifo') {
    return a.arrivedAt - b.arrivedAt || a.seq - b.seq || a.chunkId.localeCompare(b.chunkId);
  }
  if (ordering === 'priority') {
    return b.priority - a.priority
      || a.deadlineMs - b.deadlineMs
      || a.arrivedAt - b.arrivedAt
      || a.seq - b.seq;
  }
  return a.deadlineMs - b.deadlineMs
    || a.arrivedAt - b.arrivedAt
    || a.seq - b.seq
    || a.chunkId.localeCompare(b.chunkId);
}

function createState(scenario) {
  const queues = new Map(scenario.queues.map((queue) => [queue.id, { ...queue, waiting: [] }]));
  const gpus = new Map(scenario.gpus.map((gpu) => [gpu.id, { ...gpu, used: 0, peakUsed: 0 }]));
  const workers = new Map();
  const slots = new Map();

  for (const worker of scenario.workers) {
    workers.set(worker.id, {
      id: worker.id,
      state: 'up',
      downAt: null,
      recoverAt: null,
      slotIds: worker.slots.map((slot) => slot.id),
    });
    for (const slot of worker.slots) {
      slots.set(slot.id, {
        ...slot,
        workerId: worker.id,
        state: 'free',
        currentAttemptId: null,
        intervals: [],
      });
    }
  }

  const chunks = new Map(scenario.chunks.map((spec) => [spec.id, {
    spec,
    admitted: false,
    admissionReason: null,
    admissionAt: null,
    attempts: [],
    retryCount: 0,
    coalescedRetries: [],
    cancelLog: [],
  }]));

  return {
    scenario,
    time: 0,
    heap: new MinHeap(),
    queues,
    gpus,
    workers,
    slots,
    chunks,
    attempts: new Map(),
    trace: [],
    queueTimeouts: [],
    cancelLog: [],
    restartBatches: [],
    coalescedRetries: [],
  };
}

function seedEvents(state) {
  const { scenario, heap } = state;
  for (const chunk of scenario.chunks) {
    heap.push({ time: chunk.arrivalAt, phase: PHASE.ARRIVE, type: 'arrive', chunkId: chunk.id });
  }
  for (const event of scenario.events) {
    if (event.type === 'retry') {
      heap.push({
        time: event.at,
        phase: PHASE.RETRY,
        type: 'retry',
        chunkId: event.chunkId,
        reason: event.reason ?? null,
      });
    } else if (event.type === 'cancel') {
      heap.push({
        time: event.at,
        phase: PHASE.CANCEL,
        type: 'cancel',
        chunkId: event.chunkId,
        attemptId: event.attemptId ?? null,
        reason: event.reason ?? 'client-cancel',
      });
    } else if (event.type === 'restart') {
      const recoverAt = event.recoverAt ?? event.at + (event.durationMs ?? 1000);
      const batchId = `restart:${event.workerId}:${event.at}`;
      heap.push({
        time: event.at,
        phase: PHASE.WORKER_DOWN,
        type: 'worker_down',
        workerId: event.workerId,
        batchId,
        recoverAt,
      });
      heap.push({
        time: recoverAt,
        phase: PHASE.WORKER_UP,
        type: 'worker_up',
        workerId: event.workerId,
        batchId,
      });
    } else if (event.type === 'worker_down') {
      heap.push({
        time: event.at,
        phase: PHASE.WORKER_DOWN,
        type: 'worker_down',
        workerId: event.workerId,
        batchId: event.batchId ?? null,
        recoverAt: event.recoverAt ?? null,
      });
    } else if (event.type === 'worker_up') {
      heap.push({
        time: event.at,
        phase: PHASE.WORKER_UP,
        type: 'worker_up',
        workerId: event.workerId,
        batchId: event.batchId ?? null,
      });
    }
  }
}

function trace(state, entry) {
  state.trace.push({ time: state.time, ...entry });
}

function createAttemptRecord(state, chunk, { kind, arrivedAt, queueId }) {
  const spec = chunk.spec;
  const seq = chunk.attempts.length + 1;
  const attempt = {
    attemptId: `${spec.id}#${seq}`,
    seq,
    chunkId: spec.id,
    kind,
    arrivedAt,
    status: 'queued',
    queueId,
    deadlineMs: spec.deadlineMs,
    priority: spec.priority,
    sampleRate: spec.sampleRate,
    durationMs: spec.durationMs,
    gpuCost: spec.gpuCost,
    estimateMs: spec.estimateMs,
    workerId: null,
    slotId: null,
    gpuId: null,
    startedAt: null,
    finishedAt: null,
    computeMs: null,
    queueWaitMs: null,
    cancelledAt: null,
    cancelReason: null,
    interruptedAt: null,
    interruptedBy: null,
    usedComputeMs: 0,
    duplicate: false,
    duplicateOfAttemptId: null,
    blockedReason: null,
    lastBlockedReason: null,
    restartBatchId: null,
    recoveryOfAttemptId: null,
  };
  chunk.attempts.push(attempt);
  state.attempts.set(attempt.attemptId, attempt);
  return attempt;
}

function staticSlotMatches(state, spec, slot) {
  const queue = state.queues.get(spec.queueId);
  if (!tierCompatible(queue?.tier ?? 'general', slot.tier ?? 'general')) return false;
  if (spec.gpuId && slot.gpuId !== spec.gpuId) return false;
  const gpu = state.gpus.get(slot.gpuId);
  if (!gpu || spec.gpuCost > gpu.capacity) return false;
  if (slot.maxSampleRate !== null && spec.sampleRate > slot.maxSampleRate) return false;
  if (slot.maxDurationMs !== null && spec.durationMs > slot.maxDurationMs) return false;
  if (slot.maxGpuCost !== null && spec.gpuCost > slot.maxGpuCost) return false;
  return true;
}

function tierCompatible(queueTier, slotTier) {
  return slotTier === queueTier || slotTier === 'general' || queueTier === 'general';
}

function findStaticSlots(state, spec) {
  return [...state.slots.values()].filter((slot) => staticSlotMatches(state, spec, slot));
}

function staticInfeasibilityReason(state, spec) {
  const slots = [...state.slots.values()];
  const queueTier = state.queues.get(spec.queueId)?.tier ?? 'general';
  const tierBound = slots.filter((slot) => tierCompatible(queueTier, slot.tier ?? 'general'));
  if (tierBound.length === 0) return 'infeasible:tier';
  const bound = slots.filter((slot) => !spec.gpuId || slot.gpuId === spec.gpuId);
  if (bound.length === 0) return 'infeasible:gpu-binding';
  const gpuFits = bound.some((slot) => spec.gpuCost <= state.gpus.get(slot.gpuId).capacity);
  if (!gpuFits) return 'infeasible:gpu-capacity';
  const sampleRateFits = bound.some((slot) => slot.maxSampleRate === null || spec.sampleRate <= slot.maxSampleRate);
  if (!sampleRateFits) return 'infeasible:sample-rate';
  const durationFits = bound.some((slot) => slot.maxDurationMs === null || spec.durationMs <= slot.maxDurationMs);
  if (!durationFits) return 'infeasible:duration';
  const gpuBudgetFits = bound.some((slot) => slot.maxGpuCost === null || spec.gpuCost <= slot.maxGpuCost);
  if (!gpuBudgetFits) return 'infeasible:slot-gpu-budget';
  return 'infeasible:no-compatible-slot';
}

function enqueueAttempt(state, attempt, at) {
  const queue = state.queues.get(attempt.queueId);
  queue.waiting.push(attempt.attemptId);
  const timeoutMs = queue.timeoutMs ?? state.scenario.meta.queueTimeoutMs;
  if (timeoutMs !== null) {
    state.heap.push({
      time: at + timeoutMs,
      phase: PHASE.QUEUE_TIMEOUT,
      type: 'queue_timeout',
      attemptId: attempt.attemptId,
    });
  }
  trace(state, {
    kind: 'enqueue',
    attemptId: attempt.attemptId,
    chunkId: attempt.chunkId,
    queueId: queue.id,
    timeoutAtMs: timeoutMs === null ? null : at + timeoutMs,
  });
}

function spawnQueuedAttempt(state, chunk, kind, at, options = {}) {
  const spec = chunk.spec;
  const queueId = options.queueId ?? spec.queueId;
  const staticSlots = findStaticSlots(state, spec);

  if (staticSlots.length === 0) {
    const attempt = createAttemptRecord(state, chunk, { kind, arrivedAt: at, queueId });
    attempt.status = 'rejected';
    attempt.blockedReason = staticInfeasibilityReason(state, spec);
    attempt.finishedAt = at;
    trace(state, {
      kind: 'admission-reject',
      attemptId: attempt.attemptId,
      chunkId: spec.id,
      reason: attempt.blockedReason,
    });
    return attempt;
  }

  const queue = state.queues.get(queueId);
  if (!options.bypassCapacity && queue.capacity !== null && queue.waiting.length >= queue.capacity) {
    const attempt = createAttemptRecord(state, chunk, { kind, arrivedAt: at, queueId });
    attempt.status = 'rejected';
    attempt.blockedReason = 'queue-full';
    attempt.finishedAt = at;
    trace(state, {
      kind: 'admission-reject',
      attemptId: attempt.attemptId,
      chunkId: spec.id,
      reason: 'queue-full',
      queueId,
    });
    return attempt;
  }

  const attempt = createAttemptRecord(state, chunk, { kind, arrivedAt: at, queueId });
  if (options.restartBatchId) attempt.restartBatchId = options.restartBatchId;
  if (options.recoveryOfAttemptId) attempt.recoveryOfAttemptId = options.recoveryOfAttemptId;
  enqueueAttempt(state, attempt, at);
  return attempt;
}

function slotCandidateScore(state, attempt, slot) {
  const queue = state.queues.get(attempt.queueId);
  const preferredRank = attempt.chunkId
    && state.chunks.get(attempt.chunkId).spec.preferredSlotId === slot.id ? 0 : 1;
  const queueTier = queue?.tier ?? 'general';
  const slotTier = slot.tier ?? 'general';
  const tierRank = slotTier === queueTier
    ? 0
    : (slotTier === 'general' || queueTier === 'general' ? 1 : 2);
  const gpu = state.gpus.get(slot.gpuId);
  const leftoverAfter = gpu.capacity - gpu.used - attempt.gpuCost;
  return { preferredRank, tierRank, leftoverAfter, slotId: slot.id };
}

function findRuntimeSlots(state, attempt) {
  const spec = state.chunks.get(attempt.chunkId).spec;
  return findStaticSlots(state, spec)
    .filter((slot) => {
      if (slot.state !== 'free') return false;
      const worker = state.workers.get(slot.workerId);
      if (!worker || worker.state !== 'up') return false;
      const gpu = state.gpus.get(slot.gpuId);
      return gpu.used + attempt.gpuCost <= gpu.capacity;
    })
    .sort((a, b) => {
      const sa = slotCandidateScore(state, attempt, a);
      const sb = slotCandidateScore(state, attempt, b);
      return sa.preferredRank - sb.preferredRank
        || sa.tierRank - sb.tierRank
        || sa.leftoverAfter - sb.leftoverAfter
        || sa.slotId.localeCompare(sb.slotId);
    });
}

function computeBlockReason(state, attempt) {
  const spec = state.chunks.get(attempt.chunkId).spec;
  const staticSlots = findStaticSlots(state, spec);
  if (staticSlots.length === 0) return staticInfeasibilityReason(state, spec);
  const available = staticSlots.filter((slot) => slot.state === 'free' && state.workers.get(slot.workerId)?.state === 'up');
  if (available.length === 0) return 'no-free-slot';
  const hasGpuRoom = available.some((slot) => {
    const gpu = state.gpus.get(slot.gpuId);
    return gpu.used + attempt.gpuCost <= gpu.capacity;
  });
  return hasGpuRoom ? 'waiting-scheduling' : 'gpu-capacity';
}

function startAttempt(state, attempt, slot, at) {
  const gpu = state.gpus.get(slot.gpuId);
  const chunk = state.chunks.get(attempt.chunkId);
  const queue = state.queues.get(attempt.queueId);
  const queuedIndex = queue.waiting.indexOf(attempt.attemptId);
  if (queuedIndex >= 0) queue.waiting.splice(queuedIndex, 1);

  slot.state = 'busy';
  slot.currentAttemptId = attempt.attemptId;
  slot.intervals.push({
    attemptId: attempt.attemptId,
    chunkId: attempt.chunkId,
    kind: attempt.kind,
    start: at,
    end: null,
    endReason: null,
  });

  gpu.used += attempt.gpuCost;
  gpu.peakUsed = Math.max(gpu.peakUsed, gpu.used);

  attempt.status = 'running';
  attempt.startedAt = at;
  attempt.workerId = slot.workerId;
  attempt.slotId = slot.id;
  attempt.gpuId = slot.gpuId;
  attempt.computeMs = attempt.estimateMs;
  attempt.blockedReason = null;

  const earlierExecuted = chunk.attempts
    .filter((other) => other !== attempt && other.startedAt !== null && (other.status === 'running' || other.status === 'completed'))
    .sort((a, b) => a.startedAt - b.startedAt || a.seq - b.seq)[0];
  if (earlierExecuted) {
    attempt.duplicate = true;
    attempt.duplicateOfAttemptId = earlierExecuted.attemptId;
  }

  state.heap.push({
    time: at + attempt.estimateMs,
    phase: PHASE.COMPLETE,
    type: 'complete',
    attemptId: attempt.attemptId,
  });

  trace(state, {
    kind: 'start',
    attemptId: attempt.attemptId,
    chunkId: attempt.chunkId,
    workerId: slot.workerId,
    slotId: slot.id,
    gpuId: slot.gpuId,
    startedAtMs: at,
    computeMs: attempt.estimateMs,
    duplicate: attempt.duplicate,
    duplicateOfAttemptId: attempt.duplicateOfAttemptId,
  });
}

function queueProcessingOrder(state) {
  const queues = [...state.queues.values()]
    .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
  const orderedIds = [];
  for (const queue of queues) {
    const waiting = queue.waiting
      .map((id) => state.attempts.get(id))
      .filter((attempt) => attempt && attempt.status === 'queued');
    const ordering = queue.ordering ?? state.scenario.meta.ordering;
    waiting.sort((a, b) => compareAttempts(a, b, ordering));
    for (const attempt of waiting) orderedIds.push(attempt.attemptId);
  }
  return orderedIds;
}

function scheduleTick(state, at) {
  for (const attemptId of queueProcessingOrder(state)) {
    const attempt = state.attempts.get(attemptId);
    if (!attempt || attempt.status !== 'queued') continue;

    const candidates = findRuntimeSlots(state, attempt);
    if (candidates.length === 0) {
      const reason = computeBlockReason(state, attempt);
      attempt.lastBlockedReason = reason;
      attempt.blockedReason = reason;
      continue;
    }

    const slot = candidates[0];
    startAttempt(state, attempt, slot, at);

    if (attempt.restartBatchId) {
      const batch = state.restartBatches.find((item) => item.batchId === attempt.restartBatchId);
      batch?.recoveryStartOrder.push({
        attemptId: attempt.attemptId,
        chunkId: attempt.chunkId,
        startedAtMs: at,
        workerId: slot.workerId,
        slotId: slot.id,
        gpuId: slot.gpuId,
      });
    }
  }
}

function closeInterval(slot, attemptId, at, reason) {
  const interval = [...slot.intervals].reverse().find((item) => item.attemptId === attemptId && item.end === null);
  if (interval) {
    interval.end = at;
    interval.endReason = reason;
  }
}

function releaseSlotAndGpu(state, attempt, at, reason) {
  const slot = state.slots.get(attempt.slotId);
  if (slot) {
    closeInterval(slot, attempt.attemptId, at, reason);
    slot.currentAttemptId = null;
  }
  if (attempt.gpuId) {
    const gpu = state.gpus.get(attempt.gpuId);
    if (gpu) gpu.used = Math.max(0, gpu.used - attempt.gpuCost);
  }
}

function terminateAttempt(state, attempt, at, { status, reason }) {
  if (attempt.status === 'queued') {
    const queue = state.queues.get(attempt.queueId);
    const index = queue.waiting.indexOf(attempt.attemptId);
    if (index >= 0) queue.waiting.splice(index, 1);
    attempt.status = status;
    attempt.finishedAt = at;
    attempt.cancelledAt = at;
    attempt.cancelReason = reason;
    attempt.queueWaitMs = at - attempt.arrivedAt;
    return;
  }

  if (attempt.status !== 'running') return;
  releaseSlotAndGpu(state, attempt, at, reason);
  attempt.status = status;
  attempt.finishedAt = at;
  attempt.usedComputeMs = at - attempt.startedAt;
  attempt.queueWaitMs = attempt.startedAt - attempt.arrivedAt;
  if (status === 'cancelled') {
    attempt.cancelledAt = at;
    attempt.cancelReason = reason;
  }
  if (status === 'interrupted') {
    attempt.interruptedAt = at;
    attempt.interruptedBy = reason;
  }
}

function handleArrive(state, event) {
  const chunk = state.chunks.get(event.chunkId);
  const attempt = spawnQueuedAttempt(state, chunk, 'initial', event.time);
  chunk.admissionAt = event.time;
  if (attempt.status === 'rejected') {
    chunk.admitted = false;
    chunk.admissionReason = attempt.blockedReason;
  } else {
    chunk.admitted = true;
    chunk.admissionReason = 'admitted';
  }
}

function handleRetry(state, event) {
  const chunk = state.chunks.get(event.chunkId);
  chunk.retryCount += 1;
  const active = chunk.attempts.filter((attempt) => attempt.status === 'queued' || attempt.status === 'running');
  const policy = state.scenario.meta.dedupe;

  if (policy === 'coalesce' && active.length > 0) {
    const into = active[0];
    const entry = {
      chunkId: chunk.id,
      atMs: event.time,
      attemptId: into.attemptId,
      reason: event.reason,
    };
    state.coalescedRetries.push(entry);
    chunk.coalescedRetries.push(entry);
    trace(state, { kind: 'retry-coalesced', ...entry });
    return;
  }

  if (policy === 'supersede') {
    for (const attempt of active) {
      const wasRunning = attempt.status === 'running';
      terminateAttempt(state, attempt, event.time, { status: 'cancelled', reason: 'superseded-by-retry' });
      if (wasRunning) {
        const slot = state.slots.get(attempt.slotId);
        if (slot) slot.state = 'free';
      }
      state.cancelLog.push({
        atMs: event.time,
        chunkId: chunk.id,
        attemptId: attempt.attemptId,
        outcome: wasRunning ? 'superseded-running' : 'superseded-queued',
        reason: 'superseded-by-retry',
      });
      trace(state, { kind: 'retry-supersede', attemptId: attempt.attemptId, atMs: event.time });
    }
  }

  const queueId = active[0]?.queueId ?? chunk.spec.queueId;
  spawnQueuedAttempt(state, chunk, 'retry', event.time, { queueId, reason: event.reason });
}

function handleCancel(state, event) {
  const chunk = state.chunks.get(event.chunkId);
  chunk.cancelRequestedAt = event.time;

  let targets;
  if (event.attemptId) {
    const target = state.attempts.get(event.attemptId);
    targets = target && target.chunkId === chunk.id
      ? [target]
      : chunk.attempts.filter((attempt) => attempt.status === 'queued' || attempt.status === 'running');
  } else {
    targets = chunk.attempts.filter((attempt) => attempt.status === 'queued' || attempt.status === 'running');
  }

  for (const attempt of targets) {
    const wasRunning = attempt.status === 'running';
    terminateAttempt(state, attempt, event.time, { status: 'cancelled', reason: event.reason });
    if (wasRunning) {
      const slot = state.slots.get(attempt.slotId);
      if (slot) slot.state = 'free';
    }
    const entry = {
      atMs: event.time,
      chunkId: chunk.id,
      attemptId: attempt.attemptId,
      outcome: wasRunning ? 'cancelled-running' : 'cancelled-queued',
      reason: event.reason,
    };
    state.cancelLog.push(entry);
    chunk.cancelLog.push(entry);
    trace(state, { kind: 'cancel', ...entry });
  }

  if (targets.length === 0) {
    const hadCompleted = chunk.attempts.some((attempt) => attempt.status === 'completed');
    const entry = {
      atMs: event.time,
      chunkId: chunk.id,
      attemptId: event.attemptId,
      outcome: hadCompleted ? 'already-completed' : 'no-active-attempt',
      reason: event.reason,
    };
    state.cancelLog.push(entry);
    chunk.cancelLog.push(entry);
    trace(state, { kind: 'cancel-ignored', ...entry });
  }
}

function handleComplete(state, event) {
  const attempt = state.attempts.get(event.attemptId);
  if (!attempt || attempt.status !== 'running') {
    trace(state, { kind: 'complete-stale', attemptId: event.attemptId, atMs: event.time });
    return;
  }
  const at = event.time;
  const slot = state.slots.get(attempt.slotId);
  releaseSlotAndGpu(state, attempt, at, 'completed');
  if (slot) slot.state = 'free';

  attempt.status = 'completed';
  attempt.finishedAt = at;
  attempt.computeMs = at - attempt.startedAt;
  attempt.queueWaitMs = attempt.startedAt - attempt.arrivedAt;

  trace(state, {
    kind: 'complete',
    attemptId: attempt.attemptId,
    chunkId: attempt.chunkId,
    slotId: attempt.slotId,
    startedAtMs: attempt.startedAt,
    finishedAtMs: at,
    computeMs: attempt.computeMs,
    queueWaitMs: attempt.queueWaitMs,
    deadlineMs: attempt.deadlineMs,
    onTime: at <= attempt.deadlineMs,
  });
}

function handleQueueTimeout(state, event) {
  const attempt = state.attempts.get(event.attemptId);
  if (!attempt || attempt.status !== 'queued') return;
  const queue = state.queues.get(attempt.queueId);
  const index = queue.waiting.indexOf(attempt.attemptId);
  if (index >= 0) queue.waiting.splice(index, 1);

  attempt.status = 'queue-timeout';
  attempt.finishedAt = event.time;
  attempt.queueWaitMs = event.time - attempt.arrivedAt;

  const record = {
    attemptId: attempt.attemptId,
    chunkId: attempt.chunkId,
    queueId: attempt.queueId,
    arrivedAtMs: attempt.arrivedAt,
    timeoutAtMs: event.time,
    waitedMs: attempt.queueWaitMs,
    deadlineMs: attempt.deadlineMs,
  };
  state.queueTimeouts.push(record);
  trace(state, { kind: 'queue-timeout', ...record });
}

function handleWorkerDown(state, event) {
  const worker = state.workers.get(event.workerId);
  worker.state = 'down';
  worker.downAt = event.time;

  const batch = {
    batchId: event.batchId ?? `restart:${event.workerId}:${event.time}`,
    workerId: event.workerId,
    downAtMs: event.time,
    recoverAtMs: event.recoverAt ?? null,
    interrupted: [],
    requeueOrder: [],
    recoveryStartOrder: [],
  };
  state.restartBatches.push(batch);

  const interrupted = [];
  for (const slotId of worker.slotIds) {
    const slot = state.slots.get(slotId);
    slot.state = 'down';
    if (!slot.currentAttemptId) continue;
    const attempt = state.attempts.get(slot.currentAttemptId);
    terminateAttempt(state, attempt, event.time, { status: 'interrupted', reason: 'worker-restart' });
    attempt.restartBatchId = batch.batchId;
    interrupted.push({ attempt, slotId });
  }

  interrupted.sort((a, b) => a.attempt.startedAt - b.attempt.startedAt || a.slotId.localeCompare(b.slotId));

  for (const { attempt, slotId } of interrupted) {
    batch.interrupted.push({
      attemptId: attempt.attemptId,
      chunkId: attempt.chunkId,
      slotId,
      startedAtMs: attempt.startedAt,
      interruptedAtMs: event.time,
      usedComputeMs: attempt.usedComputeMs,
    });
    const chunk = state.chunks.get(attempt.chunkId);
    const recovery = spawnQueuedAttempt(state, chunk, 'recovery', event.time, {
      queueId: attempt.queueId,
      bypassCapacity: true,
      restartBatchId: batch.batchId,
      recoveryOfAttemptId: attempt.attemptId,
    });
    attempt.recoveryAttemptId = recovery.attemptId;
    batch.requeueOrder.push(recovery.attemptId);
  }

  trace(state, {
    kind: 'worker-down',
    workerId: event.workerId,
    atMs: event.time,
    interruptedAttempts: interrupted.map((item) => item.attempt.attemptId),
    recoverAtMs: batch.recoverAtMs,
  });
}

function handleWorkerUp(state, event) {
  const worker = state.workers.get(event.workerId);
  worker.state = 'up';
  worker.recoverAt = event.time;
  for (const slotId of worker.slotIds) {
    const slot = state.slots.get(slotId);
    if (slot.state === 'down') slot.state = 'free';
  }
  const batch = state.restartBatches.find((item) => item.batchId === event.batchId);
  if (batch) batch.recoverAtMs = event.time;
  trace(state, { kind: 'worker-up', workerId: event.workerId, atMs: event.time, batchId: event.batchId });
}

function dispatch(state, event) {
  switch (event.type) {
    case 'arrive':
      handleArrive(state, event);
      break;
    case 'retry':
      handleRetry(state, event);
      break;
    case 'cancel':
      handleCancel(state, event);
      break;
    case 'complete':
      handleComplete(state, event);
      break;
    case 'queue_timeout':
      handleQueueTimeout(state, event);
      break;
    case 'worker_down':
      handleWorkerDown(state, event);
      break;
    case 'worker_up':
      handleWorkerUp(state, event);
      break;
    default:
      throw new Error(`未知调度事件类型: ${event.type}`);
  }
}

export function simulate(input) {
  const scenario = normalizeScenario(input);
  const state = createState(scenario);
  seedEvents(state);

  while (state.heap.size > 0) {
    const event = state.heap.pop();
    state.time = event.time;
    dispatch(state, event);
    scheduleTick(state, event.time);
  }

  return state;
}

export function runScheduler(input) {
  const state = simulate(input);
  return buildReport(state);
}
