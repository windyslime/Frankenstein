import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import type { Evidence } from '../src/types/domain';
import type { VerificationCheck } from '../src/types/verification';
import type { ToolExecutionContext } from './tools';
import { isolatedCheck } from './agentChecks';
import { commandBlocker } from './failures';
import { exampleFile, parseModuleCases, runModuleCases, type ModuleCase } from './moduleChecks';
import { testPath } from './localInputs';
import { atPointer } from './probes';
import { safePath, type Snapshots } from './snapshots';

type Result = Omit<Evidence, 'id'>;
type Data = Extract<VerificationCheck, { kind: 'assertion' }>['probe'] & { kind: 'data' };
export type SoloGuard =
  | { kind: 'test-run'; command: string }
  | { kind: 'examples'; command: string; cases: ModuleCase[] }
  | { kind: 'tests'; source: string; test?: string; command: string; existing: boolean }
  | { kind: 'fields'; probe: Data }
  | { kind: 'literal'; file: string; before: string; after: string };

// A unique quoted substitution has an exact, mechanically checkable result.
export function literalChange(request: string) {
  const match =
    /^(?:请)?(?:把|将)\s*([\p{L}\p{N}_./-]+\.(?:md|mdx|txt|rst))\s*(?:中|里)?的?\s*(「[^」\n]+」|“[^”\n]+”|"[^"\n]+")\s*(?:改成|改为|修改为|替换为)\s*(「[^」\n]*」|“[^”\n]*”|"[^"\n]*")(?:[，,]\s*其他内容(?:和换行符)?保持不变)?[。.]?$/u.exec(
      request,
    );
  if (!match || /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI)\.md$/i.test(match[1])) return;
  const [, file, a, b] = match;
  const before = a.slice(1, -1),
    after = b.slice(1, -1);
  if (before === after || !after.trim()) return;
  return { kind: 'literal' as const, file, before, after };
}

export function substituteOnce(text: string, before: string, after: string) {
  const at = text.indexOf(before);
  if (at === -1 || at !== text.lastIndexOf(before)) return;
  return text.slice(0, at) + after + text.slice(at + before.length);
}

// Rebuild exclusively from the frozen checks, including on recovery.
export function soloGuard(checks: VerificationCheck[], request: string, examples?: unknown): SoloGuard {
  const source = checks.find((k) => k.kind === 'diff' && !testPath.test(k.target));
  const literal = literalChange(request);
  if (literal && source?.kind === 'diff' && source.target === literal.file) return literal;
  const test = checks.find((k) => k.kind === 'diff' && testPath.test(k.target));
  const command = checks.find((k) => k.kind === 'command');
  const data = checks.find((k) => k.kind === 'assertion');
  if (data?.kind === 'assertion' && data.probe.kind === 'data') return { kind: 'fields', probe: data.probe };
  if (source?.kind !== 'diff' || !command) throw new Error('单 Agent 缺少可验证的目标');
  if (
    examples !== undefined ||
    /^node --test frank-examples-[a-f0-9]{24}\.test\.cjs$/.test(command.command)
  ) {
    const cases = parseModuleCases(examples, [source.target]);
    if (!cases || cases.length < 2 || command.command !== 'node --test ' + exampleFile(cases))
      throw new Error('文档示例与验收命令不一致');
    return { kind: 'examples', cases, command: command.command };
  }
  return {
    kind: 'tests',
    source: source.target,
    command: command.command,
    existing: source.operation === 'modify',
    ...(test?.kind === 'diff' && { test: test.target }),
  };
}

// Some runners exit successfully when discovery found nothing. An unknown
// reporter is sufficient for an explicit command, never for publishing code.
function ranTests(log: string): boolean | undefined {
  log = stripVTControlCharacters(log);
  const node = log.match(/^(?:#|ℹ)?\s*pass\s+(\d+)\s*$/m);
  if (node) return Number(node[1]) > 0;
  const python = log.match(/^Ran (\d+) tests? in /m);
  if (python) return Number(python[1]) > Number(log.match(/skipped=(\d+)/)?.[1] ?? 0);
  const vitest = log.match(/^\s*Tests\s+(.+?)\s+\(\d+\)\s*$/m);
  if (vitest) return Number(vitest[1].match(/\b(\d+) passed\b/)?.[1] ?? 0) > 0;
  const pytest = log.match(
    /^(?:=+\s*)?(\d+ (?:passed|skipped|xfailed|xpassed|deselected|warnings?)(?:, \d+ \w+)*?) in [\d.]+s(?:\s*=+)?\s*$/m,
  );
  if (pytest) return Number(pytest[1].match(/\b(\d+) passed\b/)?.[1] ?? 0) > 0;
  if (/^(?:No tests? (?:found|ran|collected)\b|(?:#|ℹ)\s+tests\s+0\s*$)/im.test(log)) return false;
  return undefined;
}

export function updatedJson(text: string, probe: Data) {
  const original = JSON.parse(text);
  const at = probe.pointer.lastIndexOf('/');
  const key = probe.pointer.slice(at + 1);
  const container = atPointer(original, probe.pointer.slice(0, at));
  if (
    !container ||
    typeof container !== 'object' ||
    !Object.hasOwn(container, key) ||
    (typeof atPointer(original, probe.pointer) === 'object' && atPointer(original, probe.pointer) !== null)
  )
    throw new Error('字段不存在或不是简单值');
  Object.defineProperty(container, key, { value: probe.expected });
  return original;
}

// A green exit alone is weak evidence. For new regression tests put only
// the tests on top of the immutable baseline, keeping the passing candidate
// intact. Never count a missing interpreter or dependency as an assertion.
export async function checkSoloGuard(
  guard: SoloGuard,
  pool: Snapshots,
  dir: string,
  ctx: ToolExecutionContext,
  evidence: Evidence[],
): Promise<Result> {
  const label =
    guard.kind === 'literal'
      ? '逐字核对替换结果'
      : guard.kind === 'fields'
        ? '其他 JSON 字段保持不变'
        : '测试有效性';
  const finish = (ok: boolean, log: string, blockedBy?: Evidence['blockedBy']): Result => ({
    kind: 'workflow',
    label,
    ok,
    log,
    ...(blockedBy && { blocked: true, blockedBy }),
  });
  if (guard.kind === 'literal') {
    const base = pool.fork();
    if (
      !safePath(base, guard.file) ||
      !safePath(dir, guard.file) ||
      !fs.statSync(path.join(dir, guard.file), { throwIfNoEntry: false })?.isFile()
    )
      return finish(false, '未找到目标文件。');
    const original = fs.readFileSync(path.join(base, guard.file), 'utf8');
    const expected = substituteOnce(original, guard.before, guard.after);
    const ok = expected !== undefined && fs.readFileSync(path.join(dir, guard.file), 'utf8') === expected;
    return finish(ok, ok ? '替换结果已逐字核对。' : '仅可替换指定片段，保留其余内容和换行符。');
  }
  if (guard.kind === 'fields') {
    const { probe } = guard;
    try {
      const base = pool.fork();
      if (!safePath(base, probe.file) || !safePath(dir, probe.file))
        return finish(false, '文件路径不符合要求');
      const expected = updatedJson(fs.readFileSync(path.join(base, probe.file), 'utf8'), probe);
      const actual = JSON.parse(fs.readFileSync(path.join(dir, probe.file), 'utf8'));
      const ok = isDeepStrictEqual(actual, expected);
      return finish(ok, ok ? '已逐项核对其他字段。' : '仅可修改指定字段，必须保留原有其他字段和值。');
    } catch {
      return finish(false, 'JSON 无法解析或指定字段缺失。');
    }
  }
  const green = evidence.find((e) => e.kind === 'command' && e.command === guard.command);
  if (guard.kind === 'test-run') {
    if (!green?.ok) return finish(false, '检查命令未通过。', green?.blockedBy);
    const passed = ranTests(green.log);
    if (passed === false) return finish(false, '未发现实际通过的测试，请检查测试入口和跳过条件。');
    return finish(true, passed ? '已执行并通过测试。' : '命令成功退出，未识别到用例统计。');
  }
  if (!green?.ok) return finish(false, '候选测试未通过，请按命令日志修复。', green?.blockedBy);
  if (guard.kind === 'examples') {
    const previous = await runModuleCases(guard.cases, pool, undefined, ctx, true);
    if (previous.blocked) return finish(false, '无法在旧实现上核对文档示例。', previous.blockedBy);
    const red =
      previous.exitCode === 1 &&
      !!previous.target &&
      /AssertionError|ERR_ASSERTION/.test(previous.log) &&
      !previous.log.includes('missing export');
    return finish(
      red,
      red
        ? '文档示例在旧实现触发断言，当前候选全部通过。'
        : '文档示例未在旧实现触发有效的断言失败，无法据此证明修复。',
    );
  }
  if (!ranTests(green.log)) return finish(false, '未检测到实际通过的测试，请确认测试发现和断言。');
  if (!guard.test) return finish(true, '原有测试已执行并通过。');
  const testFile = path.join(dir, guard.test);
  if (!safePath(dir, guard.test) || !fs.statSync(testFile, { throwIfNoEntry: false })?.isFile())
    return finish(false, '未提交要求的测试文件。');
  const text = fs.readFileSync(testFile, 'utf8');
  if (!/(?:\bassert\w*\b|\bexpect\s*\(|\b(?:fail|throws|deepStrictEqual|strictEqual|equal)\s*\()/.test(text))
    return finish(false, '请为边界情况添加实际测试断言。');
  if (!guard.existing) {
    // A passing assertion can be completely unrelated to the new module.
    // Mutate a separate copy and prove the suite loads the requested source.
    const mutant = pool.fork(dir);
    if (
      !safePath(mutant, guard.source) ||
      !fs.statSync(path.join(mutant, guard.source), { throwIfNoEntry: false })?.isFile()
    )
      return finish(false, '未找到新模块。');
    const marker = 'mutation-' + randomUUID();
    fs.writeFileSync(
      path.join(mutant, guard.source),
      guard.source.endsWith('.py')
        ? 'raise RuntimeError("' + marker + '")\n'
        : 'throw new Error("' + marker + '");\n',
    );
    const out = await isolatedCheck(guard.command, mutant, { ...ctx, onCommandResult: undefined });
    const code = out.commandResult?.exitCode;
    const blocker = commandBlocker(code, out.status === 'blocked');
    if (blocker) return finish(false, '无法验证测试是否加载新模块。', blocker);
    const linked = code === 1 && out.outputForModel.includes(marker);
    return finish(
      linked,
      linked ? '测试包含断言并加载了新模块。' : '测试没有验证新模块，请直接导入目标文件并断言其行为。',
    );
  }
  const base = pool.fork();
  if (!safePath(base, guard.test)) return finish(false, '回归测试路径异常。');
  const target = path.join(base, guard.test);
  if (fs.existsSync(target)) {
    const original = fs.readFileSync(target, 'utf8').replaceAll('\r\n', '\n').trimEnd();
    const updated = text.replaceAll('\r\n', '\n');
    if (original && (!updated.startsWith(original + '\n') || !updated.slice(original.length).trim()))
      return finish(false, '补充测试时必须保留原有测试全文，只在末尾追加新用例。');
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(testFile, target);
  const out = await isolatedCheck(guard.command, base, { ...ctx, onCommandResult: undefined });
  const code = out.commandResult?.exitCode;
  const blocked = commandBlocker(code, out.status === 'blocked');
  if (blocked) return finish(false, '无法在旧实现上检查新增测试。', blocked);
  const red = code === 1 && /AssertionError|ERR_ASSERTION|failures=[1-9]/i.test(out.outputForModel);
  return finish(
    red,
    red
      ? '同一组测试在旧实现触发断言，在当前候选全部通过。'
      : '新增测试没有在旧实现触发可核对的断言失败，请覆盖实际故障。\n' + out.outputForModel.slice(-1400),
  );
}
