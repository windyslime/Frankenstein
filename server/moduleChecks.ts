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
export const moduleCaseCapacity = 16;
export type ModuleCase = { file: string; fn: string; args: unknown[]; equals?: unknown; throws?: string; unchangedInputs?: true };
const jsFile = /^(?:[\p{L}\d_][\p{L}\d_.-]*\/)*[\p{L}\d_][\p{L}\d_.-]*\.[cm]?[jt]s$/u;
const pythonFile = /^(?:[\p{L}\d_][\p{L}\d_.-]*\/)*[\p{L}\d_][\p{L}\d_.-]*\.py$/u;
// TypeScript is imported by the isolated Node runtime, using native type
// stripping. Unsupported syntax fails the check rather than running a
// project loader or downloading a compiler.
export function executableModule(file:string) {
  if(/(?:^|\/)node_modules(?:\/|$)|\.d\.[cm]?ts$/i.test(file))return false;
  return jsFile.test(file)||pythonFile.test(file);
}

export function parseModuleCases(value: unknown, targets: string[]): ModuleCase[] | undefined {
  if (!Array.isArray(value) || value.length > moduleCaseCapacity || JSON.stringify(value).length > 12000) return;
  const py=targets.length===1&&pythonFile.test(targets[0]);
  const errors=py?['ValueError','TypeError','OverflowError','ZeroDivisionError','IndexError','KeyError']:
    ['TypeError', 'RangeError', 'Error', 'SyntaxError', 'ReferenceError'];
  for (const row of value) {
    if (
      !row ||
      typeof row !== 'object' ||
      Object.keys(row).some((k) => !['file', 'fn', 'args', 'equals', 'throws', 'unchangedInputs'].includes(k)) ||
      (Object.hasOwn(row, 'unchangedInputs') && row.unchangedInputs !== true) ||
      !targets.includes(row.file) || !executableModule(row.file) ||
      !(py?pythonFile:jsFile).test(row.file) ||
      !Array.isArray(row.args) ||
      row.args.length > 16 ||
      typeof row.fn !== 'string' ||
      !/^[a-zA-Z_$][\w$]{0,79}$/.test(row.fn) ||
      (py && (row.fn.startsWith('_')||row.fn.includes('$'))) ||
      ['__proto__', 'prototype', 'constructor'].includes(row.fn) ||
      Object.hasOwn(row, 'equals') === Object.hasOwn(row, 'throws') ||
      (Object.hasOwn(row, 'throws') &&
        !errors.includes(row.throws))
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
      if (rows.length > moduleCaseCapacity) return;
    }
    if (rows.length < 2 || !isDeepStrictEqual(JSON.parse(JSON.stringify(rows)), rows)) return;
    return parseModuleCases(rows, [file]);
  } catch {
    return;
  }
}

// Bind the temporary runner name in the frozen command to the case data.
export function exampleFile(rows: ModuleCase[]) {
  if(rows[0]?.file.endsWith('.py'))return 'test_frank_examples_'+digest(rows).slice(0,24)+'.py';
  return 'frank-examples-' + digest(rows).slice(0, 24) + '.test.cjs';
}

export function exampleCommand(rows:ModuleCase[]) {
  return (rows[0]?.file.endsWith('.py')?'python3 -m unittest ':'node --test ')+exampleFile(rows);
}

export const moduleCasePrompt =
  '按实读的 JavaScript 模块接口独立设计 1 到 6 个现有测试遗漏的关键边界。只返回紧凑 JSON ' +
  '{"cases":[{"file":"文件相对路径","fn":"导出函数名","args":[1],"equals":2}]}。' +
  '函数直接导出用 default，异常用 throws 替代 equals。严格按需求给出预期，禁止猜测规则、生成命令或代码。没有合适的纯函数时返回 {"cases":[]}。';

// JSON is decoded at run time, never interpolated as executable source.
// A per-run success marker detects early exits, even those with code zero.
const valueKinds = ['array','object','boolean','number','string','null','other'] as const;
type ValueKind = typeof valueKinds[number];

export function resultKind(value:unknown):ValueKind {
  if(value===null)return 'null';
  if(Array.isArray(value))return 'array';
  if(typeof value==='object')return 'object';
  if(typeof value==='number')return 'number';
  if(typeof value==='string')return 'string';
  if(typeof value==='boolean')return 'boolean';
  return 'other';
}

// Only the baseline can supply interface observations. No returned values,
// workspace logs or model-authored verdicts enter this receipt.
export interface ExampleBaseline {
  revision: string;
  command: string;
  kinds: ValueKind[];
  differs: boolean;
  durationMs: number;
}

export function validBaseline(sample: ExampleBaseline, cases:ModuleCase[], revision:string) {
  return sample.revision===revision && sample.command===exampleCommand(cases) &&
    typeof sample.differs==='boolean' && Array.isArray(sample.kinds) &&
    sample.kinds.length===cases.length && sample.kinds.every(kind=>valueKinds.includes(kind));
}

function suite(cases: ModuleCase[], marker: string, baseline: boolean, bridge=false) {
  if(cases[0]?.file.endsWith('.py'))return pythonSuite(cases,marker,baseline);
  return [
    "const test = require('node:test'), assert = require('node:assert/strict');",
    'const rows = JSON.parse(' + JSON.stringify(JSON.stringify(cases)) + ');',
    "test('independent module examples', async () => {",
    '  const kinds=[], failures=[];',
    ...(bridge?['  let produced;']:[]),
    '  for (const [i,row] of rows.entries()) {',
    '    console.log(' +
      JSON.stringify(marker + '-case-') +
      '+i, row.file, row.fn, JSON.stringify(row.args));',
    "    const mod = await import('./'+row.file);",
    '    const owner = Object.hasOwn(mod,row.fn) ? mod : mod.default;',
    "    assert.ok(owner && Object.hasOwn(owner,row.fn) && typeof owner[row.fn]==='function', 'missing export '+row.fn);",
    ...(bridge?['    if(i===1)row.args[0]=produced;']:[]),
    '    const call = async () => owner[row.fn](...row.args);',
    '    const before = row.unchangedInputs ? structuredClone(row.args) : undefined;',
    '    const actual = row.throws ? undefined : await call();',
    ...(bridge?['    if(i===0)produced=actual;']:[]),
    '    kinds.push(Array.isArray(actual) ? "array" : actual === null ? "null" : ["string","number","boolean","object"].includes(typeof actual) ? typeof actual : "other");',
    '    try {',
    '      if (row.throws) await assert.rejects(call,{name:row.throws});',
    '      else assert.deepStrictEqual(actual,row.equals);',
    "      if (before) assert.deepStrictEqual(row.args,before,'changed input arguments');",
    '    } catch (error) {',
    baseline ? "      if (error?.code !== 'ERR_ASSERTION') throw error; failures.push(error);" : '      throw error;',
    '    }',
    '  }',
    ...(baseline ? ['  console.log('+JSON.stringify(marker+'-baseline-')+'+JSON.stringify([kinds,failures.length]));',
      '  if (failures.length) throw failures[0];'] : []),
    '  console.log(' + JSON.stringify(marker + '-complete') + ');',
    '});',
  ].join('\n');
}

function pythonSuite(cases:ModuleCase[],marker:string,baseline:boolean) {
  // The only interpolated data is a base64-encoded JSON value and a host
  // marker. No expressions, import names or Python code come from the model.
  const encoded=Buffer.from(JSON.stringify(cases)).toString('base64');
  return [
    'import base64, importlib.util, json, sys, unittest',
    'rows=json.loads(base64.b64decode("'+encoded+'"))',
    'class Examples(unittest.TestCase):',
    '    def test_contract(self):',
    '        spec=importlib.util.spec_from_file_location("tested_module",rows[0]["file"])',
    '        module=importlib.util.module_from_spec(spec)',
    '        sys.modules[spec.name]=module',
    '        spec.loader.exec_module(module)',
    '        kinds, failures = [], []',
    '        def snapshot(v): return json.dumps(v,sort_keys=True,allow_nan=False)',
    '        for i,row in enumerate(rows):',
    '            fn=vars(module).get(row["fn"])',
    '            self.assertTrue(callable(fn),"missing export "+row["fn"])',
    '            print("'+marker+'-case-"+str(i),row["fn"],row["args"],flush=True)',
    '            before=snapshot(row["args"]) if row.get("unchangedInputs") else None',
    '            result=fn(*row["args"]) if "equals" in row else None',
    '            kinds.append({list:"array",dict:"object",str:"string",bool:"boolean",int:"number",float:"number",type(None):"null"}.get(type(result),"other") if "equals" in row else "other")',
    '            try:',
    '                if "throws" in row:',
    '                    with self.assertRaises(Exception) as raised: fn(*row["args"])',
    '                    self.assertEqual(type(raised.exception).__name__,row["throws"])',
    '                else:',
    '                    self.assertIs(type(result),type(row["equals"]))',
    '                    self.assertEqual(result,row["equals"])',
    '                if before is not None: self.assertEqual(snapshot(row["args"]),before,"changed input arguments")',
    '            except AssertionError as error:',
    baseline ? '                failures.append(error)' : '                raise',
    ...(baseline ? ['        print("'+marker+'-baseline-"+json.dumps([kinds,len(failures)],separators=(",",":")),flush=True)',
      '        if failures: raise failures[0]'] : []),
    '        print("'+marker+'-complete",flush=True)',
  ].join('\n');
}

export async function runModuleCases(
  cases: ModuleCase[],
  pool: Snapshots,
  dir: string | undefined,
  ctx: ToolExecutionContext,
  documented: boolean|'derived'|'baseline'|'bridge' = false,
): Promise<Omit<Evidence, 'id'> & {baseline?: ExampleBaseline}> {
  ctx.signal.throwIfAborted();
  const copy = pool.fork(dir);
  const observe = documented==='baseline' && dir===undefined;
  const label = (observe?'旧版接口复现':documented==='derived'?'需求推导 · 临时验证':documented?'文档示例 · 临时验证':'独立模块验证') + ' · ' + cases.length + ' 个用例';
  const py=cases[0]?.file.endsWith('.py');
  if (
    !cases.length ||
    !parseModuleCases(cases,[...new Set(cases.map(c=>c.file))]) ||
    cases.some(
      (row) =>
        !(py?pythonFile:jsFile).test(row.file) ||
        !safePath(copy, row.file) ||
        !fs.statSync(path.join(copy, row.file), { throwIfNoEntry: false })?.isFile(),
    )
  ) {
    return { kind: 'command', label, ok: false, log: '缺少独立检查所需的模块。' };
  }
  const marker = 'passed-' + randomUUID();
  const file = documented||py ? exampleFile(cases) : 'frank-examples-' + randomUUID() + '.test.cjs';
  fs.writeFileSync(path.join(copy, file), suite(cases, marker, observe,documented==='bridge'), { flag: 'wx' });
  const command = (py?'python3 -m unittest ':'node --test ') + file;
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
  let baseline:ExampleBaseline|undefined;
  if(observe && !blockedBy && output && (ok||output.exitCode===1)){
    const tag=marker+'-baseline-';
    const lines=output.lines.filter(line=>line.includes(tag));
    if(lines.length===1){
      try {
        const [kinds,count]=JSON.parse(lines[0].split(tag)[1]);
        const sample={revision:pool.revision,command,kinds,differs:count>0,durationMs:result.durationMs};
        if(Number.isInteger(count)&&count>=0&&count<=cases.length&&
          (ok ? count===0 : count>0&&!complete) && validBaseline(sample,cases,pool.revision))baseline=sample;
      } catch { /* Interrupted or truncated output cannot establish a baseline. */ }
    }
  }
  return {
    ...(baseline && {baseline}),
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
