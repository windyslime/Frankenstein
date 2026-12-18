import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { catalog, root } from './catalog';
import { report } from './report';

// Read-only checks, independent of the frozen runner. Reconcile test counts
// before reporting how much results fluctuate across attempts and repositories.
export function verifyGrade(log: string, score: number) {
  const field = (pattern: RegExp) => {
    const matches = Array.from(log.matchAll(pattern));
    if (matches.length !== 1) throw new Error('判分日志缺失或重复');
    return matches[0][1];
  };
  const required = Number(field(/^Required tests: (\d+)$/gm));
  const passed = Number(field(/^Required tests that passed: (\d+)$/gm));
  const verdict = field(/^RESULT: (PASSED|FAILED)$/gm);
  if (required <= 0 || passed > required || Number(passed === required) !== score ||
      Number(verdict === 'PASSED') !== score) throw new Error('必测项数量与判分不一致');
  return { required, passed };
}

export function repeatability(rows: Map<string, number[]>, known: Set<string>) {
  const passesPerTask = Array<number>(6).fill(0);
  const groups = new Map<string, { tasks: number; graded: number; passed: number }>();
  let graded = 0, passed = 0, knownCount = 0, knownPassed = 0;
  for (const [id, scores] of rows) {
    const repository = id.split('__')[0].replace(/^instance_/, '');
    const totals = groups.get(repository) ?? { tasks: 0, graded: 0, passed: 0 };
    const wins = scores.reduce((a, b) => a + b, 0);
    if (scores.length === 5) passesPerTask[wins]++;
    totals.tasks++;
    totals.graded += scores.length;
    totals.passed += wins;
    groups.set(repository, totals);
    graded += scores.length;
    passed += wins;
    if (known.has(id)) {
      knownCount += scores.length;
      knownPassed += wins;
    }
  }
  function without(count: number, wins: number) {
    return graded === count ? null : (passed - wins) / (graded - count);
  }
  return {
    passesPerTask, byRepository: Object.fromEntries(groups),
    sensitivity: graded === rows.size * 5 ? {
      excludingKnownTasks: without(knownCount, knownPassed),
      excludingRepository: Object.fromEntries(Array.from(groups, ([repository, stats]) =>
        [repository, without(stats.graded, stats.passed)])),
    } : null,
  };
}

function audit(name: string, comparisons: string[]) {
  if (!name || [name, ...comparisons].some(s => !/^[a-z0-9][a-z0-9_-]*$/.test(s)) || comparisons.includes(name)) {
    throw new Error('需要当前系列名，后面可附其他试跑系列名');
  }
  const { ids, verify } = catalog();
  const base = join(root, 'runs', name);
  const summary = report(base, ids);
  if (summary.invalid) throw new Error('存在未确认的模型调用');
  const seen = new Set(comparisons.flatMap(other => readdirSync(join(root, 'runs', other))));
  const known = new Set(ids.filter(id => seen.has(id) || existsSync(join(root, 'controls', id))));
  const rows = new Map<string, number[]>();
  let checked = 0;
  for (const id of ids) {
    const scores: number[] = [];
    rows.set(id, scores);
    if (!existsSync(join(base, id))) continue;
    verify(id);
    let required: number | undefined;
    for (let r = 1; r <= 5; r++) {
      const dir = join(base, id, String(r));
      if (!existsSync(join(dir, 'result.json'))) continue;
      const read = (file: string) => readFileSync(join(dir, file), 'utf8');
      const { score, ...graded } = JSON.parse(read('result.json'));
      if (!isDeepStrictEqual(graded, JSON.parse(read('attempt.json')))) throw new Error('作答记录不一致 ' + dir);
      const tests = verifyGrade(read('verifier.log'), score);
      if (required !== undefined && tests.required !== required) throw new Error('同题必测项数量变化 ' + dir);
      required = tests.required;
      scores.push(score);
      checked++;
    }
  }
  if (checked !== summary.graded) throw new Error('审计期间新增了判分记录，请重新读取');
  return { ...summary, checked, comparisons, knownTasks: [...known], ...repeatability(rows, known) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(audit(process.argv[2], process.argv.slice(3)), null, 2));
}
