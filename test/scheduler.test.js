import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { runScheduler } from '../src/scheduler.js';
import { formatText } from '../src/report.js';
import { ScenarioValidationError } from '../src/model.js';

function makeScenario(overrides = {}) {
  return {
    meta: {
      name: 'unit-scenario',
      deadlineSlackMs: 500,
      queueTimeoutMs: null,
      dedupe: 'record',
      ordering: 'deadline',
    },
    gpus: [{ id: 'gpu-1', capacity: 100 }],
    workers: [{
      id: 'w-1',
      slots: [
        { id: 's1', gpuId: 'gpu-1', tier: 'low-latency', maxSampleRate: 48000, maxDurationMs: 5000, maxGpuCost: 100 },
        { id: 's2', gpuId: 'gpu-1', tier: 'low-latency', maxSampleRate: 48000, maxDurationMs: 5000, maxGpuCost: 100 },
      ],
    }],
    queues: [{
      id: 'rt',
      tier: 'low-latency',
      capacity: 16,
      timeoutMs: 10000,
      priority: 10,
      ordering: 'deadline',
    }],
    chunks: [],
    events: [],
    ...overrides,
  };
}

let chunkSequence = 0;
function makeChunk(id, values = {}) {
  return {
    id: id ?? `chunk-${(chunkSequence += 1)}`,
    arrivalAt: 0,
    audioStart: 0,
    audioEnd: 1000,
    sampleRate: 16000,
    estimateMs: 100,
    queue: 'rt',
    ...values,
  };
}

function chunkReport(report, id) {
  return report.chunks.find((chunk) => chunk.id === id);
}

describe('乱序到达与低延迟 slot 占用', () => {
  test('后到的早期音频 chunk 被长任务占用 slot，完成超过 deadline', () => {
    const report = runScheduler(makeScenario({
      meta: { name: 'ooo', deadlineSlackMs: 500, queueTimeoutMs: null, dedupe: 'record', ordering: 'deadline' },
      workers: [{
        id: 'w-1',
        slots: [{ id: 's1', gpuId: 'gpu-1', tier: 'low-latency', maxSampleRate: 48000, maxDurationMs: 5000 }],
      }],
      queues: [{ id: 'rt', tier: 'low-latency', capacity: 16, timeoutMs: 10000 }],
      chunks: [
        makeChunk('ooo-later', { audioStart: 2000, audioEnd: 3000, arrivalAt: 0, estimateMs: 1800 }),
        makeChunk('ooo-earlier', { audioStart: 0, audioEnd: 1000, arrivalAt: 200, estimateMs: 200 }),
      ],
    }));

    assert.equal(report.outOfOrder.length, 1);
    assert.equal(report.outOfOrder[0].earlierAudioChunkId, 'ooo-earlier');
    assert.equal(report.outOfOrder[0].laterAudioChunkId, 'ooo-later');
    assert.equal(report.outOfOrder[0].arrivalInversionMs, 200);

    assert.equal(report.deadlineMisses.length, 1);
    const miss = report.deadlineMisses[0];
    assert.equal(miss.chunkId, 'ooo-earlier');
    assert.equal(miss.deadlineMs, 1500);
    assert.equal(miss.startedAtMs, 1800);
    assert.equal(miss.completedAtMs, 2000);
    assert.equal(miss.latenessMs, 500);

    const earlier = chunkReport(report, 'ooo-earlier');
    assert.equal(earlier.admission.admitted, true);
    assert.equal(earlier.outcome.status, 'completed');
    assert.equal(earlier.outcome.workerId, 'w-1');
    assert.equal(earlier.outcome.slotId, 's1');
    assert.equal(earlier.outcome.gpuId, 'gpu-1');
    assert.equal(earlier.outcome.onTime, false);
    assert.equal(earlier.outcome.latenessMs, 500);

    const slot = report.slotTimelines.find((item) => item.slotId === 's1');
    assert.deepEqual(slot.intervals.map((interval) => [interval.attemptId, interval.start, interval.end, interval.endReason]), [
      ['ooo-later#1', 0, 1800, 'completed'],
      ['ooo-earlier#1', 1800, 2000, 'completed'],
    ]);

    assert.equal(report.pass, false);
    assert.ok(report.findings.some((finding) => finding.code === 'DEADLINE_MISS' && finding.severity === 'error'));
    assert.ok(report.findings.some((finding) => finding.code === 'OUT_OF_ORDER' && finding.severity === 'warning'));
  });
});

describe('重试与重复推理', () => {
  test('record 策略：重试在原推理完成后再次执行，标记重复计算与浪费', () => {
    const report = runScheduler(makeScenario({
      workers: [{
        id: 'w-1',
        slots: [{ id: 's1', gpuId: 'gpu-1', tier: 'low-latency', maxSampleRate: 48000, maxDurationMs: 5000, maxGpuCost: 100 }],
      }],
      chunks: [makeChunk('dup', { estimateMs: 300 })],
      events: [{ type: 'retry', chunkId: 'dup', at: 100, reason: 'client-retry-timeout' }],
    }));

    assert.equal(report.summary.duplicateAttempts, 1);
    assert.equal(report.duplicateComputations.length, 1);
    assert.equal(report.duplicateComputations[0].chunkId, 'dup');
    assert.deepEqual(report.duplicateComputations[0].duplicateAttemptIds, ['dup#2']);
    assert.equal(report.duplicateComputations[0].duplicateComputeMs, 300);
    assert.equal(report.resourceWaste.duplicateComputeMs, 300);

    const chunk = chunkReport(report, 'dup');
    assert.equal(chunk.attempts.length, 2);
    assert.equal(chunk.attempts[0].attemptId, 'dup#1');
    assert.equal(chunk.attempts[0].status, 'completed');
    assert.equal(chunk.attempts[0].startedAt, 0);
    assert.equal(chunk.attempts[0].finishedAt, 300);
    assert.equal(chunk.attempts[1].kind, 'retry');
    assert.equal(chunk.attempts[1].status, 'completed');
    assert.equal(chunk.attempts[1].duplicate, true);
    assert.equal(chunk.attempts[1].duplicateOfAttemptId, 'dup#1');
    assert.equal(chunk.attempts[1].startedAt, 300);
    assert.equal(chunk.attempts[1].finishedAt, 600);
    assert.equal(chunk.outcome.completedAttemptId, 'dup#1');
    assert.equal(chunk.outcome.completedAtMs, 300);
    assert.equal(chunk.outcome.duplicateCount, 1);
  });

  test('coalesce 策略：运行中的重试被合并，只推理一次', () => {
    const report = runScheduler(makeScenario({
      meta: { name: 'coalesce', deadlineSlackMs: 500, queueTimeoutMs: null, dedupe: 'coalesce', ordering: 'deadline' },
      chunks: [makeChunk('dup', { estimateMs: 300 })],
      events: [{ type: 'retry', chunkId: 'dup', at: 100 }],
    }));

    const chunk = chunkReport(report, 'dup');
    assert.equal(chunk.attempts.length, 1);
    assert.equal(chunk.attempts[0].status, 'completed');
    assert.equal(chunk.attempts[0].finishedAt, 300);
    assert.equal(report.coalescedRetries.length, 1);
    assert.equal(report.coalescedRetries[0].attemptId, 'dup#1');
    assert.equal(report.duplicateComputations.length, 0);
    assert.equal(report.resourceWaste.duplicateComputeMs, 0);
  });

  test('supersede 策略：重试终止旧 attempt，新 attempt 接管且不算重复', () => {
    const report = runScheduler(makeScenario({
      meta: { name: 'supersede', deadlineSlackMs: 500, queueTimeoutMs: null, dedupe: 'supersede', ordering: 'deadline' },
      chunks: [makeChunk('dup', { estimateMs: 300 })],
      events: [{ type: 'retry', chunkId: 'dup', at: 100 }],
    }));

    const chunk = chunkReport(report, 'dup');
    assert.equal(chunk.attempts.length, 2);
    assert.equal(chunk.attempts[0].status, 'cancelled');
    assert.equal(chunk.attempts[0].cancelReason, 'superseded-by-retry');
    assert.equal(chunk.attempts[0].usedComputeMs, 100);
    assert.equal(chunk.attempts[1].kind, 'retry');
    assert.equal(chunk.attempts[1].status, 'completed');
    assert.equal(chunk.attempts[1].startedAt, 100);
    assert.equal(chunk.attempts[1].finishedAt, 400);
    assert.equal(chunk.attempts[1].duplicate, false);
    assert.equal(report.resourceWaste.supersededComputeMs, 100);
    assert.equal(report.resourceWaste.duplicateComputeMs, 0);
  });
});

describe('取消竞争', () => {
  test('取消与完成同一时刻：按完成优先处理，取消被记录为已完成', () => {
    const report = runScheduler(makeScenario({
      chunks: [makeChunk('race-done', { estimateMs: 300 })],
      events: [{ type: 'cancel', chunkId: 'race-done', at: 300, reason: 'user-cancel' }],
    }));

    const chunk = chunkReport(report, 'race-done');
    assert.equal(chunk.attempts.length, 1);
    assert.equal(chunk.attempts[0].status, 'completed');
    assert.equal(chunk.attempts[0].finishedAt, 300);
    assert.equal(report.cancelLog.length, 1);
    assert.equal(report.cancelLog[0].outcome, 'already-completed');
    assert.ok(report.findings.some((finding) => finding.code === 'CANCEL_RACE_COMPLETION_WINS'));
    assert.equal(report.pass, true);
  });

  test('取消与重试同一时刻：取消旧排队 attempt，重试生成新 attempt 并完成', () => {
    const report = runScheduler(makeScenario({
      workers: [{ id: 'w-1', slots: [{ id: 's1', gpuId: 'gpu-1', tier: 'low-latency' }] }],
      chunks: [
        makeChunk('holder', { arrivalAt: 0, estimateMs: 1000 }),
        makeChunk('race-retry', { arrivalAt: 10, estimateMs: 100 }),
      ],
      events: [
        { type: 'cancel', chunkId: 'race-retry', at: 500 },
        { type: 'retry', chunkId: 'race-retry', at: 500 },
      ],
    }));

    const chunk = chunkReport(report, 'race-retry');
    assert.equal(chunk.attempts.length, 2);
    assert.equal(chunk.attempts[0].attemptId, 'race-retry#1');
    assert.equal(chunk.attempts[0].status, 'cancelled');
    assert.equal(chunk.attempts[0].cancelledAt, 500);
    assert.equal(chunk.attempts[0].queueWaitMs, 490);
    assert.equal(chunk.attempts[1].kind, 'retry');
    assert.equal(chunk.attempts[1].status, 'completed');
    assert.equal(chunk.attempts[1].startedAt, 1000);
    assert.equal(chunk.attempts[1].finishedAt, 1100);

    const cancelEntry = report.cancelLog.find((entry) => entry.attemptId === 'race-retry#1');
    assert.ok(cancelEntry);
    assert.equal(cancelEntry.outcome, 'cancelled-queued');
    assert.equal(chunk.outcome.status, 'completed');
    assert.equal(chunk.outcome.completedAtMs, 1100);
  });

  test('取消运行中的 attempt：回收 slot/GPU，排队 chunk 立即启动', () => {
    const report = runScheduler(makeScenario({
      workers: [{ id: 'w-1', slots: [{ id: 's1', gpuId: 'gpu-1', tier: 'low-latency' }] }],
      chunks: [
        makeChunk('holder', { arrivalAt: 0, estimateMs: 1000 }),
        makeChunk('victim', { arrivalAt: 10, estimateMs: 500 }),
        makeChunk('waiter', { arrivalAt: 20, estimateMs: 100 }),
      ],
      events: [{ type: 'cancel', chunkId: 'victim', at: 1100, reason: 'user-hangup' }],
    }));

    const victim = chunkReport(report, 'victim');
    assert.equal(victim.attempts[0].status, 'cancelled');
    assert.equal(victim.attempts[0].startedAt, 1000);
    assert.equal(victim.attempts[0].cancelledAt, 1100);
    assert.equal(victim.attempts[0].usedComputeMs, 100);
    assert.equal(report.resourceWaste.cancelledComputeMs, 100);

    const waiter = chunkReport(report, 'waiter');
    assert.equal(waiter.attempts[0].status, 'completed');
    assert.equal(waiter.attempts[0].startedAt, 1100);
    assert.equal(waiter.attempts[0].finishedAt, 1200);

    const slot = report.slotTimelines.find((item) => item.slotId === 's1');
    const victimInterval = slot.intervals.find((interval) => interval.chunkId === 'victim');
    assert.equal(victimInterval.start, 1000);
    assert.equal(victimInterval.end, 1100);
    assert.equal(victimInterval.endReason, 'user-hangup');
    const waiterInterval = slot.intervals.find((interval) => interval.chunkId === 'waiter');
    assert.equal(waiterInterval.start, 1100);
    assert.equal(waiterInterval.end, 1200);
  });
});

describe('GPU 容量不足', () => {
  test('同一 GPU 预算不足时第二个 chunk 排队，待释放后启动', () => {
    const report = runScheduler(makeScenario({
      chunks: [
        makeChunk('gpu-a', { gpuCost: 60, estimateMs: 100 }),
        makeChunk('gpu-b', { gpuCost: 60, estimateMs: 100 }),
      ],
    }));

    const a = chunkReport(report, 'gpu-a');
    const b = chunkReport(report, 'gpu-b');
    assert.equal(a.attempts[0].startedAt, 0);
    assert.equal(a.attempts[0].finishedAt, 100);
    assert.equal(b.attempts[0].startedAt, 100);
    assert.equal(b.attempts[0].finishedAt, 200);
    assert.equal(b.attempts[0].lastBlockedReason, 'gpu-capacity');
    assert.equal(b.outcome.slotId, 's1');

    const gpu = report.gpus.find((item) => item.id === 'gpu-1');
    assert.equal(gpu.capacity, 100);
    assert.equal(gpu.peakUsed, 60);
    assert.equal(gpu.finalUsed, 0);
    assert.equal(report.resourceWaste.totalWastedComputeMs, 0);
  });

  test('chunk GPU 需求超过所有 GPU 容量时准入拒绝', () => {
    const report = runScheduler(makeScenario({
      chunks: [makeChunk('too-big', { gpuCost: 120 })],
    }));

    const chunk = chunkReport(report, 'too-big');
    assert.equal(chunk.admission.admitted, false);
    assert.match(chunk.admission.reason, /gpu-capacity/);
    assert.equal(chunk.outcome.status, 'rejected');
    assert.equal(report.summary.chunksRejected, 1);
    assert.equal(report.pass, false);
    assert.ok(report.findings.some((finding) => finding.code === 'ADMISSION_REJECTED'));
  });

  test('采样率超过 slot 硬上限时准入拒绝', () => {
    const report = runScheduler(makeScenario({
      workers: [{
        id: 'w-1',
        slots: [{ id: 's1', gpuId: 'gpu-1', tier: 'low-latency', maxSampleRate: 48000 }],
      }],
      chunks: [makeChunk('hi-sample-rate', { sampleRate: 96000 })],
    }));

    const chunk = chunkReport(report, 'hi-sample-rate');
    assert.equal(chunk.admission.admitted, false);
    assert.match(chunk.admission.reason, /sample-rate/);
  });
});

describe('排队超时', () => {
  test('等待超过 queue.timeoutMs 的 attempt 被丢弃并输出记录', () => {
    const report = runScheduler(makeScenario({
      workers: [{ id: 'w-1', slots: [{ id: 's1', gpuId: 'gpu-1', tier: 'low-latency' }] }],
      queues: [{ id: 'rt', tier: 'low-latency', capacity: 16, timeoutMs: 500 }],
      chunks: [
        makeChunk('holder', { arrivalAt: 0, estimateMs: 2000 }),
        makeChunk('waiter-timeout', { arrivalAt: 0, estimateMs: 100 }),
      ],
    }));

    const waiter = chunkReport(report, 'waiter-timeout');
    assert.equal(waiter.attempts[0].status, 'queue-timeout');
    assert.equal(waiter.attempts[0].finishedAt, 500);
    assert.equal(waiter.attempts[0].queueWaitMs, 500);
    assert.equal(waiter.outcome.status, 'queue-timeout');
    assert.equal(report.queueTimeouts.length, 1);
    assert.equal(report.queueTimeouts[0].chunkId, 'waiter-timeout');
    assert.equal(report.queueTimeouts[0].waitedMs, 500);
    assert.equal(report.pass, false);
    assert.ok(report.findings.some((finding) => finding.code === 'QUEUE_TIMEOUT' && finding.severity === 'error'));
  });
});

describe('跨 worker 分配', () => {
  test('兼容的多个 worker 按 slot/GPU 可用性分配到不同 worker', () => {
    const report = runScheduler(makeScenario({
      gpus: [
        { id: 'gpu-a', capacity: 100 },
        { id: 'gpu-b', capacity: 100 },
      ],
      workers: [
        { id: 'w-a', slots: [{ id: 'slot-a', gpuId: 'gpu-a', tier: 'low-latency', maxSampleRate: 48000 }] },
        { id: 'w-b', slots: [{ id: 'slot-b', gpuId: 'gpu-b', tier: 'low-latency', maxSampleRate: 48000 }] },
      ],
      chunks: [
        makeChunk('cross-1', { gpuCost: 60, estimateMs: 100 }),
        makeChunk('cross-2', { gpuCost: 60, estimateMs: 100 }),
      ],
    }));

    const first = chunkReport(report, 'cross-1');
    const second = chunkReport(report, 'cross-2');
    assert.equal(first.outcome.workerId, 'w-a');
    assert.equal(first.outcome.slotId, 'slot-a');
    assert.equal(second.outcome.workerId, 'w-b');
    assert.equal(second.outcome.slotId, 'slot-b');
    assert.equal(first.attempts[0].startedAt, 0);
    assert.equal(second.attempts[0].startedAt, 0);
    assert.deepEqual(report.gpus.map((gpu) => [gpu.id, gpu.peakUsed]), [['gpu-a', 60], ['gpu-b', 60]]);
  });
});

describe('worker 重启、slot 回收与恢复顺序', () => {
  test('重启中断两个运行中 chunk，恢复后按 deadline 顺序抢占 slot', () => {
    const report = runScheduler(makeScenario({
      chunks: [
        makeChunk('rec-a', { arrivalAt: 0, estimateMs: 400, gpuCost: 40, deadlineMs: 4000 }),
        makeChunk('rec-c', { arrivalAt: 0, estimateMs: 400, gpuCost: 40, deadlineMs: 3000 }),
        makeChunk('rec-b', { arrivalAt: 50, estimateMs: 200, gpuCost: 40, deadlineMs: 5000 }),
      ],
      events: [{ type: 'restart', workerId: 'w-1', at: 300, durationMs: 500 }],
    }));

    assert.equal(report.recoveryOrder.length, 1);
    const batch = report.recoveryOrder[0];
    assert.equal(batch.workerId, 'w-1');
    assert.equal(batch.downAtMs, 300);
    assert.equal(batch.recoverAtMs, 800);
    assert.deepEqual(batch.interrupted.map((item) => item.chunkId), ['rec-a', 'rec-c']);
    assert.deepEqual(batch.interrupted.map((item) => item.usedComputeMs), [300, 300]);
    assert.deepEqual(batch.requeueOrder, ['rec-a#2', 'rec-c#2']);
    assert.deepEqual(batch.recoveryOrder.map((item) => item.chunkId), ['rec-c', 'rec-a']);
    assert.deepEqual(batch.recoveryOrder.map((item) => item.startedAtMs), [800, 800]);
    assert.deepEqual(batch.recoveryOrder.map((item) => item.slotId), ['s1', 's2']);

    assert.equal(report.resourceWaste.interruptedComputeMs, 600);
    assert.equal(report.resourceWaste.recoveryRecomputeMs, 800);

    const recC = chunkReport(report, 'rec-c');
    assert.equal(recC.attempts.length, 2);
    assert.equal(recC.attempts[0].status, 'interrupted');
    assert.equal(recC.attempts[0].interruptedAt, 300);
    assert.equal(recC.attempts[0].interruptedBy, 'worker-restart');
    assert.equal(recC.attempts[1].kind, 'recovery');
    assert.equal(recC.attempts[1].recoveryOfAttemptId, 'rec-c#1');
    assert.equal(recC.attempts[1].status, 'completed');
    assert.equal(recC.attempts[1].startedAt, 800);
    assert.equal(recC.attempts[1].finishedAt, 1200);

    const recB = chunkReport(report, 'rec-b');
    assert.equal(recB.attempts[0].status, 'completed');
    assert.equal(recB.attempts[0].startedAt, 1200);
    assert.equal(recB.attempts[0].finishedAt, 1400);

    const worker = report.workers.find((item) => item.id === 'w-1');
    assert.equal(worker.state, 'up');
    assert.equal(worker.downAtMs, 300);
    assert.equal(worker.recoverAtMs, 800);
    assert.equal(report.summary.slotRecycles >= 5, true);
    assert.equal(report.pass, true);
    assert.ok(report.findings.some((finding) => finding.code === 'WORKER_RESTART_RECOVERY' && finding.severity === 'info'));
  });
});

describe('重叠 chunk', () => {
  test('检测音频区间重叠并允许在不同 slot 并发执行', () => {
    const report = runScheduler(makeScenario({
      chunks: [
        makeChunk('ov-1', { audioStart: 0, audioEnd: 2000, estimateMs: 100 }),
        makeChunk('ov-2', { audioStart: 1000, audioEnd: 3000, arrivalAt: 0, estimateMs: 100 }),
      ],
    }));

    assert.equal(report.overlaps.length, 1);
    assert.equal(report.overlaps[0].chunkA, 'ov-1');
    assert.equal(report.overlaps[0].chunkB, 'ov-2');
    assert.equal(report.overlaps[0].overlapMs, 1000);
    assert.equal(chunkReport(report, 'ov-1').attempts[0].status, 'completed');
    assert.equal(chunkReport(report, 'ov-2').attempts[0].status, 'completed');
    assert.equal(chunkReport(report, 'ov-1').attempts[0].startedAt, 0);
    assert.equal(chunkReport(report, 'ov-2').attempts[0].startedAt, 0);
  });
});

describe('输入校验与文本输出', () => {
  test('引用未知队列抛出 ScenarioValidationError', () => {
    assert.throws(
      () => runScheduler(makeScenario({ chunks: [makeChunk('bad', { queue: 'missing' })] })),
      ScenarioValidationError,
    );
  });

  test('audioEnd 不大于 audioStart 抛出校验错误', () => {
    assert.throws(
      () => runScheduler(makeScenario({ chunks: [makeChunk('bad', { audioStart: 1000, audioEnd: 1000 })] })),
      /audioEnd 必须大于 audioStart/,
    );
  });

  test('未知事件类型抛出校验错误', () => {
    assert.throws(
      () => runScheduler(makeScenario({ events: [{ type: 'teleport', at: 1 }] })),
      /type 不支持/,
    );
  });

  test('重复 chunk id 抛出校验错误', () => {
    assert.throws(
      () => runScheduler(makeScenario({ chunks: [makeChunk('dup-id'), makeChunk('dup-id')] })),
      /chunk id 重复/,
    );
  });

  test('formatText 输出全部要求的报告章节', () => {
    const report = runScheduler(makeScenario({
      chunks: [makeChunk('text-demo', { estimateMs: 200 })],
      events: [{ type: 'retry', chunkId: 'text-demo', at: 50 }],
    }));
    const text = formatText(report);
    for (const heading of ['[重复计算]', '[排队超时]', '[资源浪费]', '[恢复顺序]', '[乱序到达]', '[音频重叠]', '[每个 chunk 的准入与分配]', '[校验结论]']) {
      assert.ok(text.includes(heading), `缺少章节 ${heading}`);
    }
    assert.ok(text.includes('不处理音频内容或转写结果'));
  });
});
