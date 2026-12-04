# 实时音频推理 · 时间轴与资源调度校验器

面向实时音频推理服务的**调度模型校验器**（Node.js ESM，零第三方依赖，目标运行时 Node.js `24.16.0`）。

它把音频切分后的 chunk、到达时间、音频起止时间戳、采样率、预计计算时间，以及 worker / slot / GPU / 队列拓扑和重试、取消、重启事件作为输入，用确定性离散事件模拟复现调度时间轴，输出每个 chunk 的**准入决策、分配 worker/slot/GPU、实际完成时间与 deadline 判定**，并汇总四类校验结果：**重复计算、排队超时、资源浪费、恢复顺序**。

> **边界声明：本仓库只建模推理服务的时间轴与资源调度（排队、分配、抢占、回收、恢复），不读取、解码或处理任何音频内容，也不产出或校验转写结果。** 所有“采样率/时长”仅用于计算 chunk 的资源需求与 slot 兼容性。

## 快速开始

```bash
node --version          # v24.16.0（仓库附带 .nvmrc）

# 运行全部测试（node:test）
node --test
# 或
npm test

# 运行内置混合场景，输出 JSON 报告
node src/cli.js examples/scenario.json

# 中文可读报告
node src/cli.js examples/scenario.json --text

# CI 用法：存在 error 级结论（deadline 迟到 / 排队超时 / 准入拒绝）时退出码 3
node src/cli.js examples/scenario.json --strict
```

也可以作为库使用：

```js
import { runScheduler } from './src/scheduler.js';
import { formatText } from './src/report.js';

const report = runScheduler(scenarioInput);
console.log(report.duplicateComputations, report.queueTimeouts,
            report.resourceWaste, report.recoveryOrder);
console.log(formatText(report));
```

## 输入模型

所有时间均为**毫秒**，挂在同一条单调模拟时间轴上；工具不强制 `arrivalAt >= audioEnd`（网络抖动、乱序与重试本来就可能破坏朴素顺序）。

```jsonc
{
  "meta": {
    "name": "my-scenario",
    "deadlineSlackMs": 600,      // chunk 默认 deadline = audioEnd + slack
    "queueTimeoutMs": null,       // 全局排队超时；队列可单独覆盖
    "dedupe": "record",          // record | coalesce | supersede
    "ordering": "deadline",      // deadline | fifo | priority（队列可覆盖）
    "gpuCostScale": 1            // GPU 成本换算系数
  },
  "gpus": [
    { "id": "gpu-rt", "capacity": 100 }   // capacity 为 GPU 预算单位
  ],
  "workers": [
    {
      "id": "w-rt-1",
      "slots": [
        {
          "id": "rt-a",
          "gpuId": "gpu-rt",              // slot 绑定的 GPU
          "tier": "low-latency",           // low-latency | batch | general
          "maxSampleRate": 48000,          // 可选硬约束
          "maxDurationMs": 4000,           // 可选硬约束
          "maxGpuCost": 100                // 可选单任务 GPU 预算上限
        }
      ]
    }
  ],
  "queues": [
    { "id": "realtime", "tier": "low-latency", "capacity": 16,
      "timeoutMs": 1500, "priority": 10, "ordering": "deadline" }
  ],
  "chunks": [
    {
      "id": "chunk-1",                     // 同一 id 的多次到达/重试视为同一 chunk
      "arrivalAt": 0,                     // 首次到达调度器的时间
      "audioStart": 0, "audioEnd": 1000, // 音频时间戳（决定时长与默认 deadline）
      "sampleRate": 16000,
      "estimateMs": 200,                  // 预计计算时间，模拟中即实际占用时长
      "queue": "realtime",               // 必须引用已定义队列
      "gpu": "gpu-rt",                    // 可选：GPU 硬亲和
      "slotId": "rt-a",                  // 可选：偏好 slot（软优先）
      "gpuCost": 16,                      // 可选：覆盖自动 GPU 成本
      "deadlineMs": 1600,                 // 可选：覆盖默认 deadline
      "priority": 0                       // priority 排序策略使用
    }
  ],
  "events": [
    { "type": "retry",  "chunkId": "chunk-1", "at": 120, "reason": "client-timeout" },
    { "type": "cancel", "chunkId": "chunk-2", "at": 500, "reason": "user-hangup" },
    { "type": "restart", "workerId": "w-rt-1", "at": 700, "durationMs": 1200 },
    { "type": "worker_down", "workerId": "w-rt-1", "at": 700 },
    { "type": "worker_up",   "workerId": "w-rt-1", "at": 1900 }
  ]
}
```

字段校验失败（未知 id 引用、时间非法、事件类型未知、id 重复等）会抛出 `ScenarioValidationError` 并列出全部问题；CLI 以退出码 1 报告。

## 调度语义

- **GPU 成本**：未显式给 `gpuCost` 时按采样样本数估算 `ceil(sampleRate * durationMs / 1000 * gpuCostScale)`；运行时在 GPU 上累计占用，`used + cost <= capacity` 才允许启动。
- **准入**：到达/重试时先做静态可行性检查——tier 兼容、采样率/时长/slot 预算上限、GPU 总容量、GPU 亲和；无任何可行 slot 则 `rejected: infeasible:*`；队列满则 `rejected: queue-full`；否则进入队列并记录 `admitted`。
- **Tier 路由**：队列 tier 与 slot tier 相等才可分配；`general` slot/队列作为通配。低延迟队列不会溢出到 batch slot，避免乱序 chunk 长期占用低延迟资源类。候选排序依次考虑偏好 slot、tier 精确匹配、GPU 最佳贴合（剩余容量更小优先）、slot id。
- **队列排序**：多队列按 `priority` 降序；队列内按 `deadline`（默认，EDF）、`fifo` 或 `priority` 排序；调度是 work-conserving 的，大任务被容量阻塞时不阻挡可拟合的小任务。
- **同刻事件顺序**（确定性竞争裁决）：`完成 → 队列超时 → 取消 → Worker 下线 → 到达/重试 → Worker 恢复`，同相位再按事件入堆序号。因此 cancel 与 complete 同刻时完成先生效，取消记录为 `already-completed`。
- **重试与去重策略**：
  - `record`（默认，复现问题现场）：每次 retry 生成独立 attempt；若该 chunk 已有执行过的 attempt 仍在运行或已完成，新 attempt 标记 `duplicate`，其完整计算计入重复浪费。
  - `coalesce`：存在排队/运行中的 attempt 时合并重试，不产生新 attempt，记录 `coalescedRetries`。
  - `supersede`：重试先终止旧 active attempt（运行中按已运行时长计 `supersededComputeMs` 并立即回收 slot/GPU），再创建接管 attempt；接管 attempt 不算重复。
- **取消**：可按 `chunkId`（取消该 chunk 全部 active attempt）或 `attemptId` 精确取消。排队中的取消只出队；运行中的取消在取消时刻中断，已消耗计算计入 `cancelledComputeMs`，slot interval 以 `endReason` 闭合回收。
- **排队超时**：attempt 入队时按 `queue.timeoutMs ?? meta.queueTimeoutMs` 安排定时器；到期仍在队列则标记 `queue-timeout` 并进入 `queueTimeouts`。
- **Worker 重启与恢复**：`restart` 展开为 `worker_down` + `worker_up`。下线时该 worker 的 slot 置 `down`，运行中 attempt 以 `interrupted / worker-restart` 终止（已运行时长计入 `interruptedComputeMs`，GPU 预留释放、slot 回收）；被中断的 chunk 自动生成 `recovery` attempt 重新入队（绕过队列容量）。Worker 恢复后按队列排序重新分配，`recoveryOrder` 记录恢复 attempt 的实际启动顺序（含时间、worker、slot），`interrupted` 记录中断顺序与已运行时长。
- **重叠与乱序分析**：`overlaps` 列出音频区间相交的 chunk 对及重叠毫秒；`outOfOrder` 按 `audioStart` 排序后检测到达顺序反转，给出反转毫秒数。

## 输出报告

`runScheduler(input)` 返回的 JSON 报告关键字段：

- `chunks[]`：每个 chunk 的 `admission`（是否准入/原因/时间）、`attempts[]`（每次初始/重试/恢复的状态、队列、worker、slot、GPU、起止时间、等待、重复标记）、`outcome`（最终状态、**分配 worker/slot/GPU**、`completedAtMs`、`deadlineMs`、`onTime`、`latenessMs`）。
- `duplicateComputations[]`：**重复计算**——chunk、重复 attempt id、额外计算毫秒与 GPU·毫秒。
- `queueTimeouts[]`：**排队超时**——attempt/chunk/队列、到达与超时时间、等待毫秒。
- `deadlineMisses[]`：实际完成晚于 deadline 的记录与迟到量。
- `resourceWaste`：**资源浪费**分项（重复计算、运行中取消、重试替换、重启中断、恢复重算）及合计，另含每个 GPU 的 `peakUsed`。
- `recoveryOrder[]`：**恢复顺序**——每次重启的下线/恢复时间、被中断清单、重排队列顺序、恢复调度启动顺序。
- `overlaps[]` / `outOfOrder[]` / `slotTimelines[]` / `workers[]` / `cancelLog[]` / `coalescedRetries[]` / `trace[]` / `findings[]` / `pass`。

`findings` 中 `error` 级为 `DEADLINE_MISS`、`QUEUE_TIMEOUT`、`ADMISSION_REJECTED`；`warning` 为 `DUPLICATE_COMPUTATION`、`OUT_OF_ORDER`、`RESOURCE_WASTE`；`info` 为重叠、重启恢复、取消竞争裁决等。`pass` 仅在无 error 级结论时为 `true`。

## 测试覆盖

`test/scheduler.test.js`（19 个用例）与 `test/cli.test.js`（6 个 CLI 端到端用例），共 25 个用例，`node --test` 全部通过，覆盖：

- 乱序到达：后到的早期音频 chunk 被长任务占满低延迟 slot，完成超过 deadline（含 slot 时间轴断言）。
- 重试：`record` 重复计算、`coalesce` 合并、`supersede` 替换三种策略。
- 取消竞争：取消与完成同刻（完成优先）、取消与重试同刻、取消运行中任务并立即回收 slot 让后续请求启动。
- GPU 容量不足：同 GPU 预算串行化等待、需求超过总容量准入拒绝、采样率硬上限拒绝。
- 排队超时、worker 重启中断与按 deadline 的恢复顺序、音频重叠并发、输入校验、文本报告与 CLI（JSON / `--text` / `--strict` 退出码 / 错误文件 / help）。
  另外包含跨 worker 分配（兼容 worker 间按 GPU/slot 可用性散开）与 `--demo` 入口的端到端验证。

## 目录结构

```
package.json          # ESM、npm scripts、bin
.nvmrc                # 24.16.0
src/model.js          # 输入规范化与校验、常量、GPU 成本/deadline 计算
src/scheduler.js     # 确定性离散事件调度器（事件堆 + 调度 tick）
src/report.js         # 报告聚合、乱序/重叠检测、findings、中文文本格式化
src/cli.js            # 命令行入口
examples/scenario.json# 混合事件示例（乱序/重试/取消/重启/GPU 争用）
test/scheduler.test.js
test/cli.test.js
```

## 非目标

本项目是调度与资源分配的**时间轴校验模型**，不包含音频编解码、VAD、ASR/转写、模型推理执行或真实网络/进程行为；`estimateMs` 是给定的预计耗时，模拟不做真实计算。它用于在上线前用场景数据验证调度策略、容量与事件竞争的后果，而不是替代线上监控。
