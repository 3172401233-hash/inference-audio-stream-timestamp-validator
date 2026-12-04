import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(testDir, '..', 'src', 'cli.js');
const examplePath = path.join(testDir, '..', 'examples', 'scenario.json');

function runCli(args) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
}

describe('CLI 端到端', () => {
  test('示例场景输出可解析的 JSON 报告且包含四类核心结果', () => {
    const result = runCli([examplePath]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.validator, 'audio-inference-schedule-validator');
    assert.ok(report.chunks.length >= 8);
    assert.ok(report.duplicateComputations.length >= 1);
    assert.ok(report.queueTimeouts.length >= 1);
    assert.equal(report.recoveryOrder.length, 1);
    assert.equal(report.recoveryOrder[0].workerId, 'w-rt-1');
    assert.ok(report.resourceWaste.totalWastedComputeMs > 0);
  });

  test('--text 输出中文可读报告', () => {
    const result = runCli([examplePath, '--text']);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('实时音频推理 · 时间轴与资源调度校验报告'));
    assert.ok(result.stdout.includes('[恢复顺序]'));
    assert.ok(result.stdout.includes('不处理音频内容或转写结果'));
  });

  test('--strict 遇到 error 级结论时退出码为 3', () => {
    const result = runCli([examplePath, '--strict']);
    assert.equal(result.status, 3);
    const report = JSON.parse(result.stdout);
    assert.equal(report.pass, false);
    assert.ok(report.findings.some((finding) => finding.code === 'QUEUE_TIMEOUT'));
  });

  test('场景文件不存在时退出码为 1 并输出错误', () => {
    const result = runCli(['/nonexistent/audio-scenario.json']);
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes('无法读取场景文件'));
  });

  test('--help 输出用法', () => {
    const result = runCli(['--help']);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('audio-sched-validator'));
  });

  test('--demo 运行内置场景并输出文本报告', () => {
    const result = runCli(['--demo', '--text']);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('实时音频推理 · 时间轴与资源调度校验报告'));
    assert.ok(result.stdout.includes('恢复顺序'));
  });
});
