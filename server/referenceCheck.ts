import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { availableChecks, isolatedCheck } from './agentChecks';
import { exampleCommand, exampleFile, parseModuleCases, type ModuleCase } from './moduleChecks';
import { evaluateFilePolicy } from './policy';
import { exampleValue } from './protocol';
import type { ToolExecutionContext } from './tools';

// The runner owns all filenames, loading and serialization. The independent
// source is a separate untrusted program, never interpolated into a test.
function harness(python: boolean, tag: string, fn: string) {
  if (python)
    return [
      'import json, unittest',
      'from pathlib import Path',
      'import reference',
      'solve = vars(reference).get(' + JSON.stringify(fn) + ', vars(reference).get("solve"))',
      'class Probe(unittest.TestCase):',
      ' def test_run(self):',
      '  results = [solve(*args) for args in json.loads(Path("inputs.json").read_text())]',
      '  print(' + JSON.stringify(tag) + ' + json.dumps(results, allow_nan=False, ensure_ascii=False))',
    ].join('\n');
  return [
    "const ref = require('./reference.cjs');",
    'const fn = ' + JSON.stringify(fn) + ';',
    'const solve = typeof ref === "function" ? ref : Object.hasOwn(ref,fn) ? ref[fn] : undefined;',
    "const test = require('node:test');",
    "const assert = require('node:assert/strict');",
    "test('reference', async () => {",
    '  const results = [];',
    "  for (const args of require('./inputs.json')) results.push(await solve(...args));",
    '  const encoded = JSON.stringify(results);',
    '  assert.deepStrictEqual(JSON.parse(encoded), results);',
    '  console.log(' + JSON.stringify(tag) + ' + encoded);',
    '});',
  ].join('\n');
}

export function permitsReference(rows: ModuleCase[], ctx: ToolExecutionContext) {
  if (!rows.length || !parseModuleCases(rows, [rows[0].file]) || rows.some((r) => r.throws || r.fn !== rows[0].fn))
    return false;
  return (
    availableChecks([exampleCommand(rows)], ctx).length > 0 &&
    evaluateFilePolicy(
      rows[0].file,
      'write',
      ctx.workspacePath,
      ctx.activeTier,
      ctx.rules,
      ctx.taskApprovedResources,
    ).verdict === 'allow'
  );
}

export async function referenceOutputs(rows: ModuleCase[], source: string, ctx: ToolExecutionContext) {
  ctx.signal.throwIfAborted();
  if (!source.trim() || !permitsReference(rows, ctx)) return;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-reference-'));
  try {
    if (!path.relative(ctx.workspacePath, scratch).startsWith('..' + path.sep)) return;
    const tag = 'reference-' + randomUUID() + '-';
    const python = rows[0].file.endsWith('.py');
    const write = (name: string, data: string) => fs.writeFileSync(path.join(scratch, name), data, { flag: 'wx' });
    const inputs = rows.map((r) => r.args);
    write(python ? 'reference.py' : 'reference.cjs', source);
    write('inputs.json', JSON.stringify([...inputs, ...inputs.slice().reverse()]));
    write(exampleFile(rows), harness(python, tag, rows[0].fn));
    // The scratch directory is also the origin: no project, node_modules or
    // test files are linked into the verifier. No unsandboxed fallback.
    const result = await isolatedCheck(exampleCommand(rows), scratch, {
      ...ctx,
      workspacePath: scratch,
      originWorkspacePath: scratch,
      onCommandResult: undefined,
      requestPermission: async () => false,
    });
    ctx.signal.throwIfAborted();
    if (result.status !== 'done' || result.commandResult?.exitCode !== 0 || result.commandResult.truncated) return;
    const lines = result.commandResult.lines.filter((line) => line.includes(tag));
    if (lines.length !== 1) return;
    try {
      const outputs: unknown = JSON.parse(lines[0].split(tag)[1]);
      if (!Array.isArray(outputs) || outputs.length !== rows.length * 2 || !outputs.every(exampleValue)) return;
      const values: unknown[] = outputs.slice(0, rows.length);
      if (!isDeepStrictEqual(values, outputs.slice(rows.length).reverse())) return;
      return values;
    } catch {
      return;
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
