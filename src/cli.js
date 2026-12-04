#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runScheduler } from './scheduler.js';
import { formatText } from './report.js';
import { ScenarioValidationError } from './model.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const demoPath = path.join(here, '..', 'examples', 'scenario.json');

const usage = `音频推理调度校验器 audio-sched-validator (Node.js ${process.version})

用法:
  node src/cli.js <scenario.json> [--text] [--strict]
  node src/cli.js --demo [--text] [--strict]

参数:
  --text     输出中文可读报告（默认输出 JSON）
  --strict   报告存在 error 级结论时以退出码 3 结束
  --demo     运行内置 examples/scenario.json
  -h, --help 显示本帮助

说明: 本工具只建模推理服务的时间轴与资源调度，不处理音频内容或转写结果。`;

function parseArgs(argv) {
  const flags = new Set();
  const positional = [];
  for (const arg of argv) {
    if (arg === '--text' || arg === '--strict' || arg === '--demo' || arg === '--help' || arg === '-h') {
      flags.add(arg);
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  if (flags.has('--help') || flags.has('-h')) {
    process.stdout.write(`${usage}\n`);
    return;
  }

  const scenarioPath = flags.has('--demo')
    ? demoPath
    : positional[0];
  if (!scenarioPath) {
    process.stderr.write(`${usage}\n`);
    process.exitCode = 1;
    return;
  }

  let raw;
  try {
    raw = await readFile(scenarioPath, 'utf8');
  } catch (error) {
    process.stderr.write(`无法读取场景文件 ${scenarioPath}: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }

  let input;
  try {
    input = JSON.parse(raw);
  } catch (error) {
    process.stderr.write(`场景 JSON 解析失败: ${error.message}\n`);
    process.exitCode = 1;
    return;
  }

  let report;
  try {
    report = runScheduler(input);
  } catch (error) {
    if (error instanceof ScenarioValidationError) {
      process.stderr.write(`${error.message}\n`);
    } else {
      process.stderr.write(`调度模拟失败: ${error.stack ?? error.message}\n`);
    }
    process.exitCode = 1;
    return;
  }

  if (flags.has('--text')) {
    process.stdout.write(`${formatText(report)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }

  if (flags.has('--strict') && !report.pass) {
    process.exitCode = 3;
  }
}

main().catch((error) => {
  process.stderr.write(`致命错误: ${error.stack ?? error.message}\n`);
  process.exitCode = 1;
});
