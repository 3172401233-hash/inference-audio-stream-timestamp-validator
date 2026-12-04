export const PHASE = Object.freeze({
  COMPLETE: 0,
  QUEUE_TIMEOUT: 1,
  CANCEL: 2,
  WORKER_DOWN: 3,
  ARRIVE: 4,
  RETRY: 4,
  WORKER_UP: 5,
});

export const DEDUPE_POLICIES = Object.freeze(['record', 'coalesce', 'supersede']);
export const ORDERING_POLICIES = Object.freeze(['deadline', 'fifo', 'priority']);

export class ScenarioValidationError extends Error {
  constructor(message, issues = []) {
    super(message);
    this.name = 'ScenarioValidationError';
    this.issues = issues;
  }
}

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isPositiveNumber = (value) => isFiniteNumber(value) && value > 0;
const isNonNegativeNumber = (value) => isFiniteNumber(value) && value >= 0;
const optionalPositive = (value) => value === undefined || value === null || isPositiveNumber(value);

export function gpuCostFor(sampleRate, durationMs, scale = 1) {
  const samples = sampleRate * (durationMs / 1000);
  return Math.max(1, Math.ceil((samples / 1000) * scale));
}

function requireStringId(value, label, issues) {
  if (typeof value !== 'string' || value.trim() === '') {
    issues.push(`${label} 必须是非空字符串 id`);
    return null;
  }
  return value;
}

export function normalizeScenario(input) {
  const issues = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ScenarioValidationError('场景输入必须是 JSON 对象');
  }

  const metaIn = input.meta ?? {};
  if (metaIn !== null && typeof metaIn === 'object' && !Array.isArray(metaIn)) {
    if (metaIn.deadlineSlackMs !== undefined && !isNonNegativeNumber(metaIn.deadlineSlackMs)) {
      issues.push('meta.deadlineSlackMs 必须是非负毫秒数');
    }
    if (metaIn.queueTimeoutMs !== undefined && metaIn.queueTimeoutMs !== null && !isPositiveNumber(metaIn.queueTimeoutMs)) {
      issues.push('meta.queueTimeoutMs 必须是正毫秒数或 null');
    }
    if (metaIn.dedupe !== undefined && !DEDUPE_POLICIES.includes(metaIn.dedupe)) {
      issues.push(`meta.dedupe 只支持 ${DEDUPE_POLICIES.join(' / ')}`);
    }
    if (metaIn.ordering !== undefined && !ORDERING_POLICIES.includes(metaIn.ordering)) {
      issues.push(`meta.ordering 只支持 ${ORDERING_POLICIES.join(' / ')}`);
    }
    if (metaIn.gpuCostScale !== undefined && !isPositiveNumber(metaIn.gpuCostScale)) {
      issues.push('meta.gpuCostScale 必须是正数');
    }
  } else {
    issues.push('meta 必须是对象');
  }

  const meta = {
    name: typeof metaIn?.name === 'string' && metaIn.name.trim() ? metaIn.name : 'unnamed-scenario',
    deadlineSlackMs: isNonNegativeNumber(metaIn?.deadlineSlackMs) ? metaIn.deadlineSlackMs : 800,
    queueTimeoutMs: isPositiveNumber(metaIn?.queueTimeoutMs) ? metaIn.queueTimeoutMs : null,
    dedupe: DEDUPE_POLICIES.includes(metaIn?.dedupe) ? metaIn.dedupe : 'record',
    ordering: ORDERING_POLICIES.includes(metaIn?.ordering) ? metaIn.ordering : 'deadline',
    gpuCostScale: isPositiveNumber(metaIn?.gpuCostScale) ? metaIn.gpuCostScale : 1,
  };

  const gpus = [];
  const gpuIds = new Set();
  for (const [index, rawGpu] of (input.gpus ?? []).entries()) {
    const label = `gpus[${index}]`;
    if (!rawGpu || typeof rawGpu !== 'object') {
      issues.push(`${label} 必须是对象`);
      continue;
    }
    const id = requireStringId(rawGpu.id, `${label}.id`, issues);
    if (id) {
      if (gpuIds.has(id)) issues.push(`GPU id 重复: ${id}`);
      gpuIds.add(id);
    }
    if (!isPositiveNumber(rawGpu.capacity)) issues.push(`GPU ${id ?? label}.capacity 必须是正数`);
    gpus.push({ id: rawGpu.id, capacity: rawGpu.capacity });
  }

  const workers = [];
  const workerIds = new Set();
  const slotIds = new Set();
  for (const [index, rawWorker] of (input.workers ?? []).entries()) {
    const label = `workers[${index}]`;
    if (!rawWorker || typeof rawWorker !== 'object') {
      issues.push(`${label} 必须是对象`);
      continue;
    }
    const workerId = requireStringId(rawWorker.id, `${label}.id`, issues);
    if (workerId) {
      if (workerIds.has(workerId)) issues.push(`worker id 重复: ${workerId}`);
      workerIds.add(workerId);
    }
    const slots = [];
    for (const [slotIndex, rawSlot] of (rawWorker.slots ?? []).entries()) {
      const slotLabel = `${label}.slots[${slotIndex}]`;
      if (!rawSlot || typeof rawSlot !== 'object') {
        issues.push(`${slotLabel} 必须是对象`);
        continue;
      }
      const slotId = requireStringId(rawSlot.id, `${slotLabel}.id`, issues);
      if (slotId) {
        if (slotIds.has(slotId)) issues.push(`slot id 全局重复: ${slotId}`);
        slotIds.add(slotId);
      }
      if (!gpuIds.has(rawSlot.gpuId)) issues.push(`slot ${slotId ?? slotLabel} 引用未知 GPU: ${rawSlot.gpuId}`);
      if (!optionalPositive(rawSlot.maxSampleRate)) issues.push(`slot ${slotId ?? slotLabel}.maxSampleRate 必须为正数`);
      if (!optionalPositive(rawSlot.maxDurationMs)) issues.push(`slot ${slotId ?? slotLabel}.maxDurationMs 必须为正数`);
      if (!optionalPositive(rawSlot.maxGpuCost)) issues.push(`slot ${slotId ?? slotLabel}.maxGpuCost 必须为正数`);
      slots.push({
        id: rawSlot.id,
        gpuId: rawSlot.gpuId,
        tier: typeof rawSlot.tier === 'string' && rawSlot.tier.trim() ? rawSlot.tier : 'general',
        maxSampleRate: isPositiveNumber(rawSlot.maxSampleRate) ? rawSlot.maxSampleRate : null,
        maxDurationMs: isPositiveNumber(rawSlot.maxDurationMs) ? rawSlot.maxDurationMs : null,
        maxGpuCost: isPositiveNumber(rawSlot.maxGpuCost) ? rawSlot.maxGpuCost : null,
      });
    }
    workers.push({ id: rawWorker.id, slots });
  }

  const queues = [];
  const queueIds = new Set();
  for (const [index, rawQueue] of (input.queues ?? []).entries()) {
    const label = `queues[${index}]`;
    if (!rawQueue || typeof rawQueue !== 'object') {
      issues.push(`${label} 必须是对象`);
      continue;
    }
    const queueId = requireStringId(rawQueue.id, `${label}.id`, issues);
    if (queueId) {
      if (queueIds.has(queueId)) issues.push(`queue id 重复: ${queueId}`);
      queueIds.add(queueId);
    }
    if (!optionalPositive(rawQueue.capacity)) issues.push(`queue ${queueId ?? label}.capacity 必须为正整数`);
    if (rawQueue.capacity !== undefined && rawQueue.capacity !== null && (!Number.isInteger(rawQueue.capacity) || rawQueue.capacity <= 0)) {
      issues.push(`queue ${queueId ?? label}.capacity 必须是正整数`);
    }
    if (!optionalPositive(rawQueue.timeoutMs)) issues.push(`queue ${queueId ?? label}.timeoutMs 必须为正数`);
    if (rawQueue.ordering !== undefined && !ORDERING_POLICIES.includes(rawQueue.ordering)) {
      issues.push(`queue ${queueId ?? label}.ordering 只支持 ${ORDERING_POLICIES.join(' / ')}`);
    }
    if (rawQueue.priority !== undefined && !isFiniteNumber(rawQueue.priority)) {
      issues.push(`queue ${queueId ?? label}.priority 必须是数字`);
    }
    queues.push({
      id: rawQueue.id,
      tier: typeof rawQueue.tier === 'string' && rawQueue.tier.trim() ? rawQueue.tier : 'general',
      capacity: Number.isInteger(rawQueue.capacity) && rawQueue.capacity > 0 ? rawQueue.capacity : null,
      timeoutMs: isPositiveNumber(rawQueue.timeoutMs) ? rawQueue.timeoutMs : null,
      priority: isFiniteNumber(rawQueue.priority) ? rawQueue.priority : 0,
      ordering: ORDERING_POLICIES.includes(rawQueue.ordering) ? rawQueue.ordering : null,
    });
  }

  const chunks = [];
  const chunkIds = new Set();
  for (const [index, rawChunk] of (input.chunks ?? []).entries()) {
    const label = `chunks[${index}]`;
    if (!rawChunk || typeof rawChunk !== 'object') {
      issues.push(`${label} 必须是对象`);
      continue;
    }
    const chunkId = requireStringId(rawChunk.id, `${label}.id`, issues);
    if (chunkId) {
      if (chunkIds.has(chunkId)) issues.push(`chunk id 重复: ${chunkId}`);
      chunkIds.add(chunkId);
    }
    if (!isNonNegativeNumber(rawChunk.arrivalAt)) issues.push(`chunk ${chunkId ?? label}.arrivalAt 必须是非负毫秒数`);
    if (!isFiniteNumber(rawChunk.audioStart)) issues.push(`chunk ${chunkId ?? label}.audioStart 必须是毫秒数`);
    if (!isFiniteNumber(rawChunk.audioEnd) || rawChunk.audioEnd <= rawChunk.audioStart) {
      issues.push(`chunk ${chunkId ?? label}.audioEnd 必须大于 audioStart`);
    }
    if (!isPositiveNumber(rawChunk.sampleRate)) issues.push(`chunk ${chunkId ?? label}.sampleRate 必须是正数`);
    if (!isPositiveNumber(rawChunk.estimateMs)) issues.push(`chunk ${chunkId ?? label}.estimateMs 必须是正数`);
    if (!queueIds.has(rawChunk.queue)) issues.push(`chunk ${chunkId ?? label} 引用未知队列: ${rawChunk.queue}`);
    if (rawChunk.gpu !== undefined && rawChunk.gpu !== null && !gpuIds.has(rawChunk.gpu)) {
      issues.push(`chunk ${chunkId ?? label} 引用未知 GPU: ${rawChunk.gpu}`);
    }
    if (rawChunk.slotId !== undefined && rawChunk.slotId !== null && !slotIds.has(rawChunk.slotId)) {
      issues.push(`chunk ${chunkId ?? label} 引用未知 slot: ${rawChunk.slotId}`);
    }
    if (rawChunk.gpuCost !== undefined && !isPositiveNumber(rawChunk.gpuCost)) {
      issues.push(`chunk ${chunkId ?? label}.gpuCost 必须是正数`);
    }
    if (rawChunk.deadlineMs !== undefined && !isNonNegativeNumber(rawChunk.deadlineMs)) {
      issues.push(`chunk ${chunkId ?? label}.deadlineMs 必须是非负毫秒数`);
    }
    if (rawChunk.priority !== undefined && !isFiniteNumber(rawChunk.priority)) {
      issues.push(`chunk ${chunkId ?? label}.priority 必须是数字`);
    }

    const audioStart = isFiniteNumber(rawChunk.audioStart) ? rawChunk.audioStart : 0;
    const audioEnd = isFiniteNumber(rawChunk.audioEnd) ? rawChunk.audioEnd : audioStart;
    const durationMs = Math.max(0, audioEnd - audioStart);
    const sampleRate = isPositiveNumber(rawChunk.sampleRate) ? rawChunk.sampleRate : 16000;
    const gpuCost = isPositiveNumber(rawChunk.gpuCost)
      ? rawChunk.gpuCost
      : gpuCostFor(sampleRate, durationMs, meta.gpuCostScale);
    const deadlineMs = isNonNegativeNumber(rawChunk.deadlineMs)
      ? rawChunk.deadlineMs
      : audioEnd + meta.deadlineSlackMs;

    chunks.push({
      id: rawChunk.id,
      arrivalAt: isNonNegativeNumber(rawChunk.arrivalAt) ? rawChunk.arrivalAt : 0,
      audioStart,
      audioEnd,
      durationMs,
      sampleRate,
      estimateMs: isPositiveNumber(rawChunk.estimateMs) ? rawChunk.estimateMs : 1,
      queueId: rawChunk.queue,
      gpuId: rawChunk.gpu ?? null,
      preferredSlotId: rawChunk.slotId ?? null,
      gpuCost,
      deadlineMs,
      priority: isFiniteNumber(rawChunk.priority) ? rawChunk.priority : 0,
    });
  }

  const events = [];
  for (const [index, rawEvent] of (input.events ?? []).entries()) {
    const label = `events[${index}]`;
    if (!rawEvent || typeof rawEvent !== 'object') {
      issues.push(`${label} 必须是对象`);
      continue;
    }
    const type = rawEvent.type;
    if (!['retry', 'cancel', 'restart', 'worker_down', 'worker_up'].includes(type)) {
      issues.push(`${label}.type 不支持: ${type}`);
      continue;
    }
    if (!isNonNegativeNumber(rawEvent.at)) issues.push(`${label} (${type}) 的 at 必须是非负毫秒数`);
    if ((type === 'retry' || type === 'cancel') && !chunkIds.has(rawEvent.chunkId)) {
      issues.push(`${label} (${type}) 引用未知 chunk: ${rawEvent.chunkId}`);
    }
    if (type === 'cancel' && rawEvent.attemptId !== undefined && rawEvent.attemptId !== null && typeof rawEvent.attemptId !== 'string') {
      issues.push(`${label} (cancel).attemptId 必须是字符串`);
    }
    if (type === 'restart' || type === 'worker_down' || type === 'worker_up') {
      if (!workerIds.has(rawEvent.workerId)) issues.push(`${label} (${type}) 引用未知 worker: ${rawEvent.workerId}`);
    }
    if (type === 'restart') {
      const hasDuration = isPositiveNumber(rawEvent.durationMs);
      const hasRecoverAt = isNonNegativeNumber(rawEvent.recoverAt);
      if (!hasDuration && !hasRecoverAt) {
        issues.push(`${label} (restart) 需要 durationMs 或 recoverAt`);
      }
      if (hasDuration && hasRecoverAt) {
        issues.push(`${label} (restart) 的 durationMs 与 recoverAt 只能二选一`);
      }
      if (hasRecoverAt && isNonNegativeNumber(rawEvent.at) && rawEvent.recoverAt < rawEvent.at) {
        issues.push(`${label} (restart) 的 recoverAt 不能早于 at`);
      }
    }
    events.push({ ...rawEvent, type });
  }

  if (issues.length > 0) {
    throw new ScenarioValidationError(`场景校验失败，共 ${issues.length} 个问题:\n- ${issues.join('\n- ')}`, issues);
  }

  return { meta, gpus, workers, queues, chunks, events };
}
