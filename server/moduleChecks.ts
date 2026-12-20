import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { digest } from './runStore';
import type { Evidence } from '../src/types/domain';
import type { ToolExecutionContext } from './tools';
import { isolatedCheck } from './agentChecks';
import { commandBlocker } from './failures';
import { safePath, type Snapshots } from './snapshots';

// The verifier supplies data only, never an expression, shell fragment or
// module search path. Validate the complete set before freezing any cases.
export type ModuleCase = { file: string; fn: string; args: unknown[]; equals?: unknown; throws?: string };
const jsFile = /^(?:[\p{L}\d_][\p{L}\d_.-]*\/)*[\p{L}\d_][\p{L}\d_.-]*\.[cm]?js$/u;
export function parseModuleCases(value: unknown, targets: string[]): ModuleCase[] | undefined {
  if (!Array.isArray(value) || value.length > 16 || JSON.stringify(value).length > 12000) return;
  for (const row of value) {
    if (
      !row ||
      typeof row !== 'object' ||
      Object.keys(row).some((k) => !['file', 'fn', 'args', 'equals', 'throws'].includes(k)) ||
      !targets.includes(row.file) ||
      !jsFile.test(row.file) ||
      !Array.isArray(row.args) ||
      row.args.length > 16 ||
      typeof row.fn !== 'string' ||
      !/^[a-zA-Z_$][\w$]{0,79}$/.test(row.fn) ||
      ['__proto__', 'prototype', 'constructor'].includes(row.fn) ||
      Object.hasOwn(row, 'equals') === Object.hasOwn(row, 'throws') ||
      (Object.hasOwn(row, 'throws') &&
        !['TypeError', 'RangeError', 'Error', 'SyntaxError', 'ReferenceError'].includes(row.throws))
    )
      return;
  }
  return value;
}

// Standalone input/output examples in a local guide can supply an independent
// oracle without asking the implementing model to grade its own answer.
// Reject the whole set if a case is ambiguous. No evaluation of JS syntax.
export function documentedCases(file: string, guide: string) {
  const rows: ModuleCase[] = [];
  try {
    for (const [index, line] of guide.split('\n').slice(1).entries()) {
      if (!line.startsWith(index + 1 + ': ')) return;
      const text = line
        .slice(line.indexOf(': ') + 2)
        .trim()
        .replace(/^[-*]\s+/, '');
      if (!/(?:=>|→|->)/.test(text)) continue;
      const match = /^([a-zA-Z_$][\w$]*)\((.*)\)\s*(?:=>|→|->)\s*(.+)$/.exec(text);
      if (!match || (rows.length && rows[0].fn !== match[1])) return;
      const args = JSON.parse('[' + match[2] + ']');
      if (rows.some((row) => isDeepStrictEqual(row.args, args))) return;
      const error = /^throws\s+(\w+)$/.exec(match[3]);
      rows.push({
        file,
        fn: match[1],
        args,
        ...(error ? { throws: error[1] } : { equals: JSON.parse(match[3]) }),
      });
      if (rows.length > 16) return;
    }
    if (rows.length < 2 || !isDeepStrictEqual(JSON.parse(JSON.stringify(rows)), rows)) return;
    return parseModuleCases(rows, [file]);
  } catch {
    return;
  }
}

// Bind the temporary runner name in the frozen command to the case data.
export function exampleFile(rows: ModuleCase[]) {
  return 'frank-examples-' + digest(rows).slice(0, 24) + '.test.cjs';
}

export const moduleCasePrompt =
  '按实读的 JavaScript 模块接口独立设计 1 到 6 个现有测试遗漏的关键边界。只返回紧凑 JSON ' +
  '{"cases":[{"file":"文件相对路径","fn":"导出函数名","args":[1],"equals":2}]}。' +
  '函数直接导出用 default，异常用 throws 替代 equals。严格按需求给出预期，禁止猜测规则、生成命令或代码。没有合适的纯函数时返回 {"cases":[]}。';

// JSON is decoded at run time, never interpolated as executable source.
// A per-run success marker detects early exits, even those with code zero.
function suite(cases: ModuleCase[], marker: string) {
  return [
    "const test = require('node:test'), assert = require('node:assert/strict');",
    'const rows = JSON.parse(' + JSON.stringify(JSON.stringify(cases)) + ');',
    "test('independent module examples', async () => {",
    '  for (const [i,row] of rows.entries()) {',
    '    console.log(' +
      JSON.stringify(marker + '-case-') +
      '+i, row.file, row.fn, JSON.stringify(row.args));',
    "    const mod = await import('./'+row.file);",
    '    const owner = Object.hasOwn(mod,row.fn) ? mod : mod.default;',
    "    assert.ok(owner && Object.hasOwn(owner,row.fn) && typeof owner[row.fn]==='function', 'missing export '+row.fn);",
    '    const call = async () => owner[row.fn](...row.args);',
    '    if (row.throws) await assert.rejects(call,{name:row.throws});',
    '    else assert.deepStrictEqual(await call(),row.equals);',
    '  }',
    '  console.log(' + JSON.stringify(marker + '-complete') + ');',
    '});',
  ].join('\n');
}

export async function runModuleCases(
  cases: ModuleCase[],
  pool: Snapshots,
  dir: string | undefined,
  ctx: ToolExecutionContext,
  documented = false,
): Promise<Omit<Evidence, 'id'>> {
  ctx.signal.throwIfAborted();
  const copy = pool.fork(dir);
  const label = (documented ? '文档示例 · 临时验证' : '独立模块验证') + ' · ' + cases.length + ' 个用例';
  if (
    !cases.length ||
    cases.some(
      (row) =>
        !jsFile.test(row.file) ||
        !safePath(copy, row.file) ||
        !fs.statSync(path.join(copy, row.file), { throwIfNoEntry: false })?.isFile(),
    )
  ) {
    return { kind: 'command', label, ok: false, log: '缺少独立检查所需的模块。' };
  }
  const marker = 'passed-' + randomUUID();
  const file = documented ? exampleFile(cases) : 'frank-examples-' + randomUUID() + '.test.cjs';
  fs.writeFileSync(path.join(copy, file), suite(cases, marker), { flag: 'wx' });
  const command = 'node --test ' + file;
  const result = await isolatedCheck(command, copy, { ...ctx, onCommandResult: undefined });
  const output = result.commandResult;
  const blockedBy = commandBlocker(output?.exitCode, result.status === 'blocked');
  const complete = output?.lines.some((line) => line.includes(marker + '-complete')) === true;
  const ok = !blockedBy && output?.exitCode === 0 && complete;
  const log = ok
    ? '已独立核对 ' + cases.length + ' 个边界用例。\n' + JSON.stringify(cases)
    : '独立用例未全部通过。\n' +
      result.outputForModel.replaceAll(file, '独立模块用例').replaceAll(marker, '');
  const last = output?.lines
    .flatMap((line) => line.match(new RegExp(marker + '-case-(\\d+)\\b'))?.[1] ?? [])
    .at(-1);
  const target = !complete && !blockedBy && last !== undefined ? cases[Number(last)]?.file : undefined;
  return {
    kind: 'command',
    command,
    exitCode: output?.exitCode ?? -1,
    expectedExitCode: 0,
    label,
    ok,
    log,
    target,
    durationMs: result.durationMs,
    ...(blockedBy && { blocked: true, blockedBy }),
  };
}
