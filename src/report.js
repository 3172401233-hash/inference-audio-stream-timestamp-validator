function executedMs(attempt) {
  if (attempt.status === 'completed') return attempt.computeMs ?? attempt.estimateMs;
  return attempt.usedComputeMs ?? 0;
}

export function detectOverlaps(chunks) {
  const pairs = [];
  for (let i = 0; i < chunks.length; i += 1) {
    for (let j = i + 1; j < chunks.length; j += 1) {
      const a = chunks[i];
      const b = chunks[j];
      const start = Math.max(a.audioStart, b.audioStart);
      const end = Math.min(a.audioEnd, b.audioEnd);
      if (start < end) {
        pairs.push({
          chunkA: a.id,
          chunkB: b.id,
          overlapStartMs: start,
          overlapEndMs: end,
          overlapMs: end - start,
        });
      }
    }
  }
  return pairs;
}

export function detectOutOfOrder(chunks) {
  const ordered = [...chunks].sort((a, b) => a.audioStart - b.audioStart
    || a.audioEnd - b.audioEnd
    || a.id.localeCompare(b.id));
  const inversions = [];
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = i + 1; j < ordered.length; j += 1) {
      const earlierAudio = ordered[i];
      const laterAudio = ordered[j];
      if (laterAudio.arrivalAt < earlierAudio.arrivalAt) {
        inversions.push({
          earlierAudioChunkId: earlierAudio.id,
          earlierAudioStartMs: earlierAudio.audioStart,
          earlierArrivalAtMs: earlierAudio.arrivalAt,
          laterAudioChunkId: laterAudio.id,
          laterAudioStartMs: laterAudio.audioStart,
          laterArrivalAtMs: laterAudio.arrivalAt,
          arrivalInversionMs: earlierAudio.arrivalAt - laterAudio.arrivalAt,
        });
      }
    }
  }
  return inversions;
}

function buildChunkReport(chunk) {
  const spec = chunk.spec;
  const attempts = chunk.attempts.map((attempt) => ({ ...attempt }));
  const completed = chunk.attempts
    .filter((attempt) => attempt.status === 'completed')
    .sort((a, b) => a.finishedAt - b.finishedAt || a.seq - b.seq);
  const primary = completed[0] ?? null;

  let outcomeStatus;
  if (primary) {
    outcomeStatus = 'completed';
  } else if (!chunk.admitted) {
    outcomeStatus = 'rejected';
  } else if (chunk.attempts.some((attempt) => attempt.status === 'queue-timeout')) {
    outcomeStatus = 'queue-timeout';
  } else if (chunk.attempts.some((attempt) => attempt.status === 'cancelled')) {
    outcomeStatus = 'cancelled';
  } else if (chunk.attempts.some((attempt) => attempt.status === 'interrupted')) {
    outcomeStatus = 'interrupted';
  } else {
    outcomeStatus = 'pending';
  }

  return {
    id: spec.id,
    audio: {
      startMs: spec.audioStart,
      endMs: spec.audioEnd,
      durationMs: spec.durationMs,
      sampleRate: spec.sampleRate,
    },
    arrivalAtMs: spec.arrivalAt,
    requirement: {
      queueId: spec.queueId,
      gpuId: spec.gpuId,
      preferredSlotId: spec.preferredSlotId,
      gpuCost: spec.gpuCost,
      estimateMs: spec.estimateMs,
      deadlineMs: spec.deadlineMs,
      priority: spec.priority,
    },
    admission: {
      admitted: chunk.admitted,
      reason: chunk.admissionReason,
      atMs: chunk.admissionAt,
    },
    retryCount: chunk.retryCount,
    coalescedRetries: chunk.coalescedRetries.length,
    attempts,
    outcome: {
      status: outcomeStatus,
      completedAttemptId: primary?.attemptId ?? null,
      workerId: primary?.workerId ?? null,
      slotId: primary?.slotId ?? null,
      gpuId: primary?.gpuId ?? null,
      completedAtMs: primary?.finishedAt ?? null,
      deadlineMs: spec.deadlineMs,
      onTime: primary ? primary.finishedAt <= spec.deadlineMs : null,
      latenessMs: primary ? Math.max(0, primary.finishedAt - spec.deadlineMs) : null,
      attemptsStarted: chunk.attempts.filter((attempt) => attempt.startedAt !== null).length,
      duplicateCount: chunk.attempts.filter((attempt) => attempt.duplicate).length,
    },
  };
}

function buildDuplicateComputations(state) {
  const byChunk = new Map();
  for (const attempt of state.attempts.values()) {
    if (!attempt.duplicate) continue;
    if (!byChunk.has(attempt.chunkId)) byChunk.set(attempt.chunkId, []);
    byChunk.get(attempt.chunkId).push(attempt);
  }
  return [...byChunk.entries()].map(([chunkId, duplicates]) => {
    const chunk = state.chunks.get(chunkId);
    const duplicateComputeMs = duplicates.reduce((sum, attempt) => sum + executedMs(attempt), 0);
    const duplicateGpuMs = duplicates.reduce((sum, attempt) => sum + attempt.gpuCost * executedMs(attempt), 0);
    return {
      chunkId,
      duplicateAttemptIds: duplicates.map((attempt) => attempt.attemptId),
      duplicateComputeMs,
      duplicateGpuMs,
      attempts: chunk.attempts.map((attempt) => ({
        attemptId: attempt.attemptId,
        seq: attempt.seq,
        kind: attempt.kind,
        status: attempt.status,
        arrivedAtMs: attempt.arrivedAt,
        startedAtMs: attempt.startedAt,
        finishedAtMs: attempt.finishedAt,
        computeMs: executedMs(attempt),
        duplicate: attempt.duplicate,
        duplicateOfAttemptId: attempt.duplicateOfAttemptId,
      })),
    };
  });
}

function buildResourceWaste(state) {
  let duplicateComputeMs = 0;
  let duplicateGpuMs = 0;
  let cancelledComputeMs = 0;
  let supersededComputeMs = 0;
  let interruptedComputeMs = 0;
  let recoveryRecomputeMs = 0;

  for (const attempt of state.attempts.values()) {
    if (attempt.duplicate) {
      const duration = executedMs(attempt);
      duplicateComputeMs += duration;
      duplicateGpuMs += attempt.gpuCost * duration;
    }
    if (attempt.status === 'cancelled' && attempt.startedAt !== null) {
      if (attempt.cancelReason === 'superseded-by-retry') {
        supersededComputeMs += attempt.usedComputeMs;
      } else {
        cancelledComputeMs += attempt.usedComputeMs;
      }
    }
    if (attempt.status === 'interrupted' && attempt.startedAt !== null) {
      interruptedComputeMs += attempt.usedComputeMs;
    }
    if (attempt.kind === 'recovery' && attempt.status === 'completed') {
      recoveryRecomputeMs += attempt.computeMs ?? attempt.estimateMs;
    }
  }

  return {
    duplicateComputeMs,
    duplicateGpuMs,
    cancelledComputeMs,
    supersededComputeMs,
    interruptedComputeMs,
    recoveryRecomputeMs,
    totalWastedComputeMs: duplicateComputeMs
      + cancelledComputeMs
      + supersededComputeMs
      + interruptedComputeMs
      + recoveryRecomputeMs,
  };
}

function buildFindings({ chunks, deadlineMisses, queueTimeouts, duplicateComputations, outOfOrder, overlaps, recoveryOrder, resourceWaste, cancelLog }) {
  const findings = [];
  const push = (code, severity, message, refs = {}) => findings.push({ code, severity, message, refs });

  for (const miss of deadlineMisses) {
    push('DEADLINE_MISS', 'error',
      `chunk ${miss.chunkId} 实际完成 ${miss.completedAtMs}ms，超过 deadline ${miss.deadlineMs}ms，迟到 ${miss.latenessMs}ms`,
      { chunkId: miss.chunkId, attemptId: miss.attemptId, latenessMs: miss.latenessMs });
  }
  for (const timeout of queueTimeouts) {
    push('QUEUE_TIMEOUT', 'error',
      `attempt ${timeout.attemptId} 在队列等待 ${timeout.waitedMs}ms 后于 ${timeout.timeoutAtMs}ms 超时丢弃（队列 ${timeout.queueId}）`,
      { chunkId: timeout.chunkId, attemptId: timeout.attemptId, queueId: timeout.queueId });
  }
  for (const chunk of chunks) {
    if (!chunk.admission.admitted) {
      push('ADMISSION_REJECTED', 'error',
        `chunk ${chunk.id} 准入被拒：${chunk.admission.reason}`,
        { chunkId: chunk.id, reason: chunk.admission.reason });
    }
  }
  for (const duplicate of duplicateComputations) {
    push('DUPLICATE_COMPUTATION', 'warning',
      `chunk ${duplicate.chunkId} 被重复推理 ${duplicate.duplicateAttemptIds.length} 次，额外计算 ${duplicate.duplicateComputeMs}ms`,
      { chunkId: duplicate.chunkId, duplicateAttemptIds: duplicate.duplicateAttemptIds });
  }
  for (const inversion of outOfOrder) {
    push('OUT_OF_ORDER', 'warning',
      `乱序到达：音频更早的 ${inversion.earlierAudioChunkId}（audioStart=${inversion.earlierAudioStartMs}）晚于 ${inversion.laterAudioChunkId}（audioStart=${inversion.laterAudioStartMs}） ${inversion.arrivalInversionMs}ms 到达`,
      inversion);
  }
  for (const restart of recoveryOrder) {
    push('WORKER_RESTART_RECOVERY', 'info',
      `worker ${restart.workerId} 于 ${restart.downAtMs}ms 重启，${restart.interrupted.length} 个运行中 chunk 被回收，恢复顺序：${restart.recoveryOrder.map((item) => item.chunkId).join(' → ') || '无'}`,
      { workerId: restart.workerId });
  }
  for (const overlap of overlaps) {
    push('CHUNK_OVERLAP', 'info',
      `音频重叠：${overlap.chunkA} 与 ${overlap.chunkB} 重叠 ${overlap.overlapMs}ms`,
      overlap);
  }
  if (resourceWaste.totalWastedComputeMs > 0) {
    push('RESOURCE_WASTE', 'warning',
      `资源浪费合计 ${resourceWaste.totalWastedComputeMs}ms 计算时间（重复 ${resourceWaste.duplicateComputeMs} / 取消 ${resourceWaste.cancelledComputeMs} / 重启中断 ${resourceWaste.interruptedComputeMs} / 恢复重算 ${resourceWaste.recoveryRecomputeMs}）`,
      resourceWaste);
  }
  const lostRaces = cancelLog.filter((entry) => entry.outcome === 'already-completed');
  for (const race of lostRaces) {
    push('CANCEL_RACE_COMPLETION_WINS', 'info',
      `chunk ${race.chunkId} 的取消事件（${race.atMs}ms）与完成竞争，完成先生效，取消被忽略`,
      { chunkId: race.chunkId, atMs: race.atMs });
  }

  return findings;
}

export function buildReport(state) {
  const scenario = state.scenario;
  const chunks = [...state.chunks.values()].map(buildChunkReport);
  const attempts = [...state.attempts.values()];

  const deadlineMisses = attempts
    .filter((attempt) => attempt.status === 'completed' && attempt.finishedAt > attempt.deadlineMs)
    .map((attempt) => ({
      attemptId: attempt.attemptId,
      chunkId: attempt.chunkId,
      workerId: attempt.workerId,
      slotId: attempt.slotId,
      startedAtMs: attempt.startedAt,
      completedAtMs: attempt.finishedAt,
      deadlineMs: attempt.deadlineMs,
      latenessMs: attempt.finishedAt - attempt.deadlineMs,
    }));

  const duplicateComputations = buildDuplicateComputations(state);
  const resourceWaste = buildResourceWaste(state);
  const overlaps = detectOverlaps(scenario.chunks);
  const outOfOrder = detectOutOfOrder(scenario.chunks);
  const recoveryOrder = state.restartBatches.map((batch) => ({
    batchId: batch.batchId,
    workerId: batch.workerId,
    downAtMs: batch.downAtMs,
    recoverAtMs: batch.recoverAtMs,
    interrupted: batch.interrupted.map((item) => ({ ...item })),
    requeueOrder: [...batch.requeueOrder],
    recoveryOrder: batch.recoveryStartOrder.map((item) => ({ ...item })),
  }));

  const slotTimelines = [...state.slots.values()].map((slot) => ({
    slotId: slot.id,
    workerId: slot.workerId,
    gpuId: slot.gpuId,
    tier: slot.tier,
    state: slot.state,
    intervals: slot.intervals.map((interval) => ({ ...interval })),
  }));

  const gpus = [...state.gpus.values()].map((gpu) => ({
    id: gpu.id,
    capacity: gpu.capacity,
    peakUsed: gpu.peakUsed,
    finalUsed: gpu.used,
  }));

  const workers = [...state.workers.values()].map((worker) => ({
    id: worker.id,
    state: worker.state,
    downAtMs: worker.downAt,
    recoverAtMs: worker.recoverAt,
    slotIds: [...worker.slotIds],
  }));

  const findings = buildFindings({
    chunks,
    deadlineMisses,
    queueTimeouts: state.queueTimeouts,
    duplicateComputations,
    outOfOrder,
    overlaps,
    recoveryOrder,
    resourceWaste,
    cancelLog: state.cancelLog,
  });

  const errorCount = findings.filter((finding) => finding.severity === 'error').length;
  const slotRecycles = slotTimelines.reduce((sum, slot) => sum + slot.intervals.filter((i) => i.end !== null).length, 0);

  return {
    validator: 'audio-inference-schedule-validator',
    version: '1.0.0',
    scenarioName: scenario.meta.name,
    timeUnit: 'ms',
    policy: {
      dedupe: scenario.meta.dedupe,
      ordering: scenario.meta.ordering,
      deadlineSlackMs: scenario.meta.deadlineSlackMs,
      queueTimeoutMs: scenario.meta.queueTimeoutMs,
    },
    simulatedUntilMs: state.time,
    pass: errorCount === 0,
    summary: {
      chunksTotal: scenario.chunks.length,
      chunksAdmitted: chunks.filter((chunk) => chunk.admission.admitted).length,
      chunksRejected: chunks.filter((chunk) => !chunk.admission.admitted).length,
      attemptsTotal: attempts.length,
      attemptsCompleted: attempts.filter((a) => a.status === 'completed').length,
      attemptsCancelled: attempts.filter((a) => a.status === 'cancelled').length,
      attemptsQueueTimedOut: attempts.filter((a) => a.status === 'queue-timeout').length,
      attemptsInterrupted: attempts.filter((a) => a.status === 'interrupted').length,
      attemptsRejected: attempts.filter((a) => a.status === 'rejected').length,
      duplicateAttempts: attempts.filter((a) => a.duplicate).length,
      queueTimeoutCount: state.queueTimeouts.length,
      deadlineMissCount: deadlineMisses.length,
      overlapPairs: overlaps.length,
      outOfOrderPairs: outOfOrder.length,
      restartBatches: state.restartBatches.length,
      slotRecycles,
      coalescedRetries: state.coalescedRetries.length,
    },
    chunks,
    duplicateComputations,
    queueTimeouts: state.queueTimeouts.map((item) => ({ ...item })),
    deadlineMisses,
    resourceWaste,
    recoveryOrder,
    overlaps,
    outOfOrder,
    slotTimelines,
    gpus,
    workers,
    cancelLog: state.cancelLog.map((entry) => ({ ...entry })),
    coalescedRetries: state.coalescedRetries.map((entry) => ({ ...entry })),
    findings,
    trace: state.trace.map((entry) => ({ ...entry })),
  };
}

function formatMs(value) {
  return value === null || value === undefined ? '-' : `${value}ms`;
}

export function formatText(report) {
  const lines = [];
  lines.push('============================================================');
  lines.push(' 实时音频推理 · 时间轴与资源调度校验报告');
  lines.push(' （调度模型校验器，不处理音频内容或转写结果）');
  lines.push('============================================================');
  lines.push(`场景: ${report.scenarioName}    时间单位: ${report.timeUnit}    模拟终点: ${formatMs(report.simulatedUntilMs)}`);
  lines.push(`策略: 去重=${report.policy.dedupe} 队列排序=${report.policy.ordering} deadline 余量=${report.policy.deadlineSlackMs}ms`);
  lines.push('');
  lines.push(`[汇总] chunk ${report.summary.chunksTotal}（准入 ${report.summary.chunksAdmitted} / 拒绝 ${report.summary.chunksRejected}）`);
  lines.push(`       attempt ${report.summary.attemptsTotal}：完成 ${report.summary.attemptsCompleted}，取消 ${report.summary.attemptsCancelled}，排队超时 ${report.summary.attemptsQueueTimedOut}，重启中断 ${report.summary.attemptsInterrupted}，准入拒绝 ${report.summary.attemptsRejected}`);
  lines.push(`       重复 attempt ${report.summary.duplicateAttempts}；队列超时 ${report.summary.queueTimeoutCount}；deadline 迟到 ${report.summary.deadlineMissCount}；slot 回收 ${report.summary.slotRecycles}`);
  lines.push('');

  lines.push('[重复计算]');
  if (report.duplicateComputations.length === 0) {
    lines.push('  无');
  } else {
    for (const item of report.duplicateComputations) {
      lines.push(`  - chunk ${item.chunkId}: 重复 ${item.duplicateAttemptIds.join(', ')}，额外计算 ${item.duplicateComputeMs}ms / GPU 占用 ${item.duplicateGpuMs}·ms`);
    }
  }
  lines.push('');

  lines.push('[排队超时]');
  if (report.queueTimeouts.length === 0) {
    lines.push('  无');
  } else {
    for (const item of report.queueTimeouts) {
      lines.push(`  - ${item.attemptId} (chunk ${item.chunkId}, 队列 ${item.queueId}): 到达 ${formatMs(item.arrivedAtMs)}，超时于 ${formatMs(item.timeoutAtMs)}，等待 ${item.waitedMs}ms`);
    }
  }
  lines.push('');

  lines.push('[Deadline 迟到]');
  if (report.deadlineMisses.length === 0) {
    lines.push('  无');
  } else {
    for (const item of report.deadlineMisses) {
      lines.push(`  - chunk ${item.chunkId} / ${item.attemptId}: 完成 ${formatMs(item.completedAtMs)}，deadline ${formatMs(item.deadlineMs)}，迟到 ${item.latenessMs}ms（${item.workerId}/${item.slotId}）`);
    }
  }
  lines.push('');

  const waste = report.resourceWaste;
  lines.push('[资源浪费]');
  lines.push(`  - 重复计算: ${waste.duplicateComputeMs}ms（GPU ${waste.duplicateGpuMs}·ms）`);
  lines.push(`  - 运行中取消: ${waste.cancelledComputeMs}ms；重试替换中断: ${waste.supersededComputeMs}ms`);
  lines.push(`  - worker 重启中断: ${waste.interruptedComputeMs}ms；重启后恢复重算: ${waste.recoveryRecomputeMs}ms`);
  lines.push(`  - 合计非必要计算: ${waste.totalWastedComputeMs}ms`);
  lines.push('');

  lines.push('[恢复顺序]');
  if (report.recoveryOrder.length === 0) {
    lines.push('  无重启事件');
  } else {
    for (const batch of report.recoveryOrder) {
      lines.push(`  - worker ${batch.workerId}: 下线 ${formatMs(batch.downAtMs)} → 恢复 ${formatMs(batch.recoverAtMs)}`);
      for (const item of batch.interrupted) {
        lines.push(`      中断: ${item.attemptId} (chunk ${item.chunkId}, slot ${item.slotId}, 已运行 ${item.usedComputeMs}ms)`);
      }
      lines.push(`      恢复调度顺序: ${batch.recoveryOrder.map((item) => `${item.chunkId}@${formatMs(item.startedAtMs)}[${item.slotId}]`).join(' → ') || '无'}`);
    }
  }
  lines.push('');

  lines.push('[乱序到达]');
  if (report.outOfOrder.length === 0) {
    lines.push('  无');
  } else {
    for (const item of report.outOfOrder) {
      lines.push(`  - ${item.laterAudioChunkId}(audioStart=${item.laterAudioStartMs}, 到达=${item.laterArrivalAtMs}) 先于 ${item.earlierAudioChunkId}(audioStart=${item.earlierAudioStartMs}, 到达=${item.earlierArrivalAtMs})，反转 ${item.arrivalInversionMs}ms`);
    }
  }
  lines.push('');

  lines.push('[音频重叠]');
  if (report.overlaps.length === 0) {
    lines.push('  无');
  } else {
    for (const item of report.overlaps) {
      lines.push(`  - ${item.chunkA} ↔ ${item.chunkB}: 重叠 ${item.overlapMs}ms [${item.overlapStartMs}, ${item.overlapEndMs})`);
    }
  }
  lines.push('');

  lines.push('[每个 chunk 的准入与分配]');
  for (const chunk of report.chunks) {
    const outcome = chunk.outcome;
    lines.push(`  - ${chunk.id}: 准入=${chunk.admission.admitted ? '是' : `否(${chunk.admission.reason})`}`
      + ` 结果=${outcome.status}`
      + ` worker=${outcome.workerId ?? '-'}`
      + ` slot=${outcome.slotId ?? '-'}`
      + ` gpu=${outcome.gpuId ?? '-'}`
      + ` 完成=${formatMs(outcome.completedAtMs)}`
      + ` deadline=${formatMs(outcome.deadlineMs)}`
      + ` 准时=${outcome.onTime === null ? '-' : (outcome.onTime ? '是' : `否(+${outcome.latenessMs}ms)`)}`
      + ` attempt=${chunk.attempts.length} 重复=${outcome.duplicateCount}`);
  }
  lines.push('');

  lines.push('[校验结论]');
  for (const finding of report.findings) {
    const tag = finding.severity === 'error' ? 'ERROR' : finding.severity === 'warning' ? ' WARN' : ' INFO ';
    lines.push(`  [${tag}] ${finding.code}: ${finding.message}`);
  }
  lines.push('');
  lines.push(report.pass ? '  => PASS：无 deadline/排队/准入级错误（仍可能存在警告与浪费）' : '  => FAIL：存在 deadline 迟到、排队超时或准入拒绝');
  lines.push('============================================================');
  return lines.join('\n');
}
