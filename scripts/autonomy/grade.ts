import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import type { SecretVault } from '../../server/keychain';
import { executeWorkspaceCommand } from '../../server/policy';
import type { Scenario } from './cases';

export function countTests(scenario: Scenario, lines: string[]) {
  const output = stripVTControlCharacters(lines.join('\n'));
  // Keep the external grade independent of the product's own verifier.
  return scenario.test?.startsWith('python3 -m pytest')
    ? Number(output.match(/^\s*(\d+) passed\b/m)?.[1] ?? 0)
    : scenario.language === 'python'
      ? Number(output.match(/^Ran (\d+) tests? in /m)?.[1] ?? 0) -
        Number(output.match(/skipped=(\d+)/)?.[1] ?? 0)
      : Number(output.match(/^(?:#|ℹ)\s+pass\s+(\d+)\s*$/m)?.[1] ?? 0);
}

export async function grade(scenario: Scenario, ws: string, dir: string, vault: SecretVault) {
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', ws, ...args, '-z'], { encoding: 'utf8' })
      .split('\0')
      .filter(Boolean);
  const files = [...git('diff', 'HEAD', '--name-only'), ...git('ls-files', '--others', '--exclude-standard')]
    .filter((f) => !/(^|\/)__pycache__\/[^/]+\.pyc$/.test(f))
    .sort();
  const addedTests = files.filter(
    (f) =>
      !Object.hasOwn(scenario.files, f) &&
      /(?:[.-](?:test|spec)|(?:^|\/)test(?:[.-][^/]*)?|(?:^|\/)tests?\/[^/]+)\.[cm]?js$/.test(f),
  );
  const allowed = new Set([...scenario.expected, ...(scenario.addTests ? addedTests : [])]);
  const scope =
    files.every((f) => allowed.has(f)) &&
    scenario.expected.every((f) => files.includes(f)) &&
    (!scenario.addTests || addedTests.length > 0);
  const copy = fs.mkdtempSync(path.join(dir, 'grade-'));
  fs.cpSync(ws, copy, {
    recursive: true,
    filter: (f) =>
      !['.git', 'node_modules', '__pycache__'].includes(path.basename(f)) &&
      !fs.lstatSync(f).isSymbolicLink(),
  });
  const run = (cmd: string) => executeWorkspaceCommand(cmd, copy, vault, 15000, undefined, true);
  const test = scenario.test ? await run(scenario.test) : undefined;
  const discovered = countTests(scenario, test?.lines ?? []);
  const testsPassed = !test || (test.exitCode === 0 && discovered > 0);
  let catchesOriginal: boolean | undefined;
  if (scenario.addTests && scenario.test && scenario.expected.every((f) => scenario.files[f] !== undefined)) {
    const old = fs.mkdtempSync(path.join(dir, 'old-'));
    for (const [name, content] of Object.entries(scenario.files)) {
      fs.mkdirSync(path.dirname(path.join(old, name)), { recursive: true });
      fs.writeFileSync(path.join(old, name), content);
    }
    for (const file of addedTests) {
      const source = path.join(copy, file);
      if (!fs.statSync(source, { throwIfNoEntry: false })?.isFile()) continue;
      fs.mkdirSync(path.dirname(path.join(old, file)), { recursive: true });
      fs.copyFileSync(source, path.join(old, file));
    }
    const baseline = await executeWorkspaceCommand(scenario.test, old, vault, 15000, undefined, true);
    catchesOriginal =
      baseline.exitCode === 1 && /AssertionError|ERR_ASSERTION/.test(baseline.lines.join('\n'));
  }
  let linked: boolean | undefined;
  if (
    scenario.addTests &&
    scenario.test &&
    scenario.expected.length === 1 &&
    !Object.hasOwn(scenario.files, scenario.expected[0])
  ) {
    const mutant = fs.mkdtempSync(path.join(dir, 'mutant-'));
    fs.cpSync(ws, mutant, {
      recursive: true,
      filter: (f) =>
        !['.git', 'node_modules', '__pycache__'].includes(path.basename(f)) &&
        !fs.lstatSync(f).isSymbolicLink(),
    });
    const marker = 'external-' + randomUUID();
    fs.writeFileSync(path.join(mutant, scenario.expected[0]), 'throw new Error("' + marker + '");\n');
    const control = await executeWorkspaceCommand(scenario.test, mutant, vault, 15000, undefined, true);
    linked = control.exitCode === 1 && control.lines.some((line) => line.includes(marker));
  }
  // Tests run on their own copy and may create files. The independent
  // grader always sees a fresh copy of the original submission.
  const fresh = fs.mkdtempSync(path.join(dir, 'judge-'));
  fs.cpSync(ws, fresh, {
    recursive: true,
    filter: (f) =>
      !['.git', 'node_modules', '__pycache__'].includes(path.basename(f)) &&
      !fs.lstatSync(f).isSymbolicLink(),
  });
  const py = scenario.language === 'python';
  const judge = py ? '_grade.py' : '_grade.cjs';
  fs.writeFileSync(path.join(fresh, judge), scenario.check);
  const check = await executeWorkspaceCommand(
    (py ? 'python3 ' : 'node ') + judge,
    fresh,
    vault,
    15000,
    undefined,
    true,
  );
  const passed = check.exitCode === 0 ? Number(check.lines.join('\n').match(/CHECKS (\d+)/)?.[1] ?? 0) : 0;
  return {
    files,
    scope,
    testExit: test?.exitCode,
    testsPassed,
    discovered: test ? discovered : undefined,
    catchesOriginal,
    linked,
    passed,
    count: scenario.count,
    correct:
      scope && testsPassed && catchesOriginal !== false && linked !== false && passed === scenario.count,
  };
}
