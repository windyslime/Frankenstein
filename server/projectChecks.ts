import fs from 'node:fs';
import path from 'node:path';
import type { AgentRuntime } from './agentRuntime';
import type { TaskRun } from './taskRun';
import { readLocalInput, testPath, type LocalInput } from './localInputs';
import { safePath } from './snapshots';
import type { WorkspaceInventory } from './workspace';

// A whole utterance must be a test request. No punctuation, extra options,
// arbitrary executables or tails are forwarded from natural language.
const generic =
  /^(?:(?:请|帮我|请帮我)?(?:运行|执行|跑一下|跑下|跑|跑一遍)(?:一下)?(?:项目|现有|所有|全部|单元)?测试|run (?:the )?(?:project )?tests)[。.！!]?$/i;
const explicit =
  /^(?:(?:请帮我|请|帮我)?(?:运行|执行|跑一下|跑下|跑|[Rr]un)\s*)?\x60?((?:node --test|vitest run)(?: [\p{L}\w./-]+\.(?:[cm]?js|ts))?|(?:python3 -m (?:unittest|pytest)|pytest)(?: [\p{L}\w./-]+\.py)?|npm test|pnpm test|yarn test|cargo test|go test \.\/\.\.\.|tsc --noEmit)\x60?[。.！!]?$/u;

export function checkRequest(text: string) {
  return generic.test(text) || explicit.test(text);
}

// macOS verification permits signalling only the current process. Vitest
// can close its worker threads without signalling any child processes.
const vitestFlags = process.platform === 'darwin' ? ' --pool=threads --no-cache' : '';
export function isolatedRunner(command: string) {
  return command.replace(/^vitest run(?= |$)/, 'vitest run' + vitestFlags);
}

export function testCommand(file: string, contents = '') {
  if (!/^(?:[\p{L}\d_][\p{L}\d_.-]*\/)*[\p{L}\d_][\p{L}\d_.-]*$/u.test(file)) return;
  if (file.endsWith('.py')) {
    if (
      /\b(?:from|import)\s+pytest\b/.test(contents) ||
      (/\bdef\s+test_\w+\s*\(/.test(contents) && !/\bunittest\b/.test(contents))
    )
      return 'python3 -m pytest ' + file;
    return 'python3 -m unittest ' + file;
  }
  if (/\b(?:jest|mocha)\b/i.test(contents)) return;
  if (/\b(?:from\s*|require\(\s*|import\s*)['"]vitest['"]/.test(contents)) return 'vitest run ' + file;
  if (/\bvitest\b/i.test(contents)) return;
  return 'node --test ' + file;
}

type Check = { command: string; inputs: LocalInput[]; script?: string };

function packageCommand(name: string, script: string) {
  return script === 'vitest run' && vitestFlags
    ? name + (name === 'npm test' ? ' --' : '') + vitestFlags
    : name;
}

export async function projectCheck(
  runtime: AgentRuntime,
  run: TaskRun,
  text: string,
  index: WorkspaceInventory,
): Promise<Check | undefined> {
  const root = run.task.runtime!.workspace;
  const command = explicit.exec(text)?.[1];
  if (command) {
    const operand = command.split(' ').at(-1)!;
    if (
      /\.[\w]+$/.test(operand) &&
      (!safePath(root, operand) ||
        !testCommand(operand) ||
        !fs.statSync(path.join(root, operand), { throwIfNoEntry: false })?.isFile())
    )
      return;
    if (
      vitestFlags &&
      /^(?:pnpm|yarn|npm) test$/.test(command) &&
      fs.existsSync(path.join(root, 'package.json'))
    ) {
      const entry = await defaultProjectCheck(runtime, run, index);
      if (entry?.script) return { ...entry, command: packageCommand(command, entry.script) };
    }
    return { command: isolatedRunner(command), inputs: [] };
  }
  if (!generic.test(text)) return;
  return defaultProjectCheck(runtime, run, index);
}

export async function defaultProjectCheck(
  runtime: AgentRuntime,
  run: TaskRun,
  index: WorkspaceInventory,
): Promise<Check | undefined> {
  const root = run.task.runtime!.workspace;
  // A top-level manifest or lock can sort after thousands of nested files.
  const exists = (file: string) =>
    fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isFile() === true;
  const roots = ['package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'].filter(exists);
  if (roots.length > 1) return;
  const inputs: LocalInput[] = [];
  if (roots[0] === 'package.json') {
    const input = await readLocalInput(runtime, run, 'package.json');
    if (!input) return;
    inputs.push(input);
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      if (cfg.scripts?.test !== undefined) {
        if (
          cfg.scripts.pretest ||
          cfg.scripts.posttest ||
          typeof cfg.scripts.test !== 'string' ||
          !/^(?:node --test|vitest run|jest)$/.test(cfg.scripts.test.trim())
        )
          return;
        const lockManagers = new Set(
          ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'npm-shrinkwrap.json']
            .filter(exists)
            .map((f) => (f.startsWith('pnpm-') ? 'pnpm' : f === 'yarn.lock' ? 'yarn' : 'npm')),
        );
        if (cfg.packageManager !== undefined) {
          const declared = /^(pnpm|npm|yarn)@/.exec(cfg.packageManager)?.[1];
          if (declared !== 'pnpm' && declared !== 'npm' && declared !== 'yarn') return;
          lockManagers.add(declared);
        }
        if (lockManagers.size > 1) return;
        const manager = [...lockManagers][0] ?? 'npm';
        const script = cfg.scripts.test.trim();
        return { command: packageCommand(manager + ' test', script), inputs, script };
      }
    } catch {
      return;
    }
  }
  if (roots[0] === 'Cargo.toml') return { command: 'cargo test', inputs };
  if (roots[0] === 'go.mod') return { command: 'go test ./...', inputs };
  if (index.truncated) return;
  const tests = index.files.filter((f) => testPath.test(f));
  if (!tests.length || tests.length > 10) return;
  const commands = new Set<string>();
  for (const file of tests) {
    const input = await readLocalInput(runtime, run, file);
    if (!input) return;
    inputs.push(input);
    if (file.endsWith('.py')) {
      if (/\b(?:from|import)\s+pytest\b/.test(input.text)) commands.add('python3 -m pytest');
      else if (/\b(?:from|import)\s+unittest\b/.test(input.text) && /^test[^/]*\.py$/.test(file))
        commands.add('python3 -m unittest');
      else return;
    } else if (
      /\.test\.[cm]?js$/.test(file) &&
      /\bnode:(?:test|assert)\b/.test(input.text) &&
      !/\b(?:vitest|jest|mocha)\b/.test(input.text)
    )
      commands.add('node --test');
    else return;
  }
  if (commands.size === 1) return { command: [...commands][0], inputs };
}
