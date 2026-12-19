import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safePath, Snapshots, skipSnapshotEntry } from './snapshots';
import { resolveWorkspaceContainerBinding } from './policy';

export interface IsolatedRepoSandbox {
  sandboxDir: string;
  strategy: 'worktree' | 'clonefile';
  containerId?: string;
  cleanup: () => void;
}

const SCRUB_DIRS = new Set([
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.hypothesis',
  'scratch',
]);

// Only disposable copies created here may be scrubbed. Keep every pre-existing
// file, including a tracked repro script or user-owned scratch directory.
const owned = new Map<string, { initial: Set<string>; source: string }>();
function fileNames(root: string, includeDirs = false) {
  const paths: string[] = [];
  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(file);
        if (includeDirs) paths.push(path.relative(root, file));
      }
      else if (entry.isFile()) paths.push(path.relative(root, file));
    }
  }
  walk(root);
  return paths;
}

export function scrubRepoSandboxArtifacts(repoDir: string): void {
  const sandbox = owned.get(repoDir);
  if (!sandbox) return;
  for (const file of fileNames(repoDir, true)) {
    if (sandbox.initial.has(file)) continue;
    const parts = file.split(path.sep);
    const full = path.join(repoDir, file);
    if (fs.lstatSync(full).isDirectory()) {
      if (parts.some(p => SCRUB_DIRS.has(p)) && !fs.readdirSync(full).length) fs.rmdirSync(full);
      continue;
    }
    if (parts.some(p => SCRUB_DIRS.has(p)) || /\.(?:py[co]|orig|rej)$|\.DS_Store$/.test(file) ||
        (parts.length === 1 && /^(?:repro|reproduce|debug|verify|check|tmp|temp|test_repro|test_fix|test_tmp|frank_).*\.py$/i.test(file))) {
      fs.unlinkSync(path.join(repoDir, file));
    }
  }
}

/**
 * Creates an isolated sandbox copy of `workspacePath` for a Dual-Surgeon Arena contender.
 * Uses `git worktree` when no container binding is present and the repo is clean;
 * falls back to APFS copy-on-write (`COPYFILE_FICLONE`) + ephemeral `--network none`
 * container mount when container-backed (preserving precompiled `.so` extensions in `/testbed`).
 */
export function createRepoArenaSandbox(
  workspacePath: string,
  tag = 'arena-b',
): IsolatedRepoSandbox {
  const absRoot = path.resolve(workspacePath);
  const binding = resolveWorkspaceContainerBinding(absRoot);
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), `frank-${tag}-`));
  const sandboxDir = path.join(tmpBase, 'repo');

  let strategy: 'worktree' | 'clonefile' = 'clonefile';
  let containerId: string | undefined;

  if (!binding) {
    // Prefer git worktree when clean and no container-mounted compiled artifacts exist
    const dirty = spawnSync('git', ['status', '--porcelain'], {
      cwd: absRoot,
      encoding: 'utf8',
      timeout: 5000,
    });
    if (dirty.status === 0 && !dirty.stdout.trim()) {
      const wt = spawnSync('git', ['worktree', 'add', '--detach', sandboxDir, 'HEAD'], {
        cwd: absRoot,
        encoding: 'utf8',
        timeout: 15000,
      });
      if (wt.status === 0 && fs.existsSync(sandboxDir)) {
        strategy = 'worktree';
      }
    }
  }

  if (strategy === 'clonefile') {
    fs.cpSync(absRoot, sandboxDir, {
      recursive: true,
      mode: fs.constants.COPYFILE_FICLONE,
      filter: (src) => {
        const base = path.basename(src);
        return src === absRoot || (base !== 'frankenstein-container.json' &&
          (base === '.git' || !skipSnapshotEntry(base)) && !fs.lstatSync(src).isSymbolicLink());
      },
    });
  }

  if (binding && !binding.image) {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    throw new Error('缺少离线镜像，禁止回退到宿主环境');
  }
  if (binding?.image) {
    const start = spawnSync(
      'docker',
      [
        'run',
        '-d',
        '--pull=never',
        '--network',
        'none',
        '--memory=4g',
        '--cpus=2',
        '--pids-limit=512',
        '--rm',
        '-v',
        `${sandboxDir}:${binding.workdir}`,
        '-w',
        binding.workdir,
        '--entrypoint=/bin/bash',
        binding.image,
        '-c',
        'exec sleep 3600',
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    if (start.status !== 0 || !start.stdout.trim()) {
      fs.rmSync(tmpBase, { recursive: true, force: true });
      throw new Error('无法启动隔离容器，禁止回退到宿主环境');
    }
    {
      containerId = start.stdout.trim();
      const bindingPath = path.join(sandboxDir, '.git', 'frankenstein-container.json');
      fs.mkdirSync(path.dirname(bindingPath), { recursive: true });
      fs.writeFileSync(
        bindingPath,
        JSON.stringify(
          {
            containerId,
            image: binding.image,
            workdir: binding.workdir,
            envPrefix: binding.envPrefix,
          },
          null,
          2,
        ),
        'utf8',
      );
    }
  }

  owned.set(sandboxDir, { initial: new Set(fileNames(sandboxDir, true)), source: absRoot });
  return {
    sandboxDir,
    strategy,
    containerId,
    cleanup: () => {
      if (!owned.delete(sandboxDir)) return;
      if (containerId) {
        spawnSync('docker', ['rm', '-f', containerId], { timeout: 20_000 });
      }
      if (strategy === 'worktree') {
        spawnSync('git', ['worktree', 'remove', '--force', sandboxDir], {
          cwd: absRoot,
          timeout: 15_000,
        });
      }
      fs.rmSync(tmpBase, { recursive: true, force: true });
    },
  };
}

// The alternate Git index isolates intent-to-add, even if diff fails.
export function getRepoUnifiedDiff(repoDir: string): string {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-index-'));
  const git = (args: string[]) => execFileSync('git', args, {
    cwd: repoDir, encoding: 'utf8', timeout: 15000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_INDEX_FILE: path.join(temp, 'index') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    git(['read-tree', 'HEAD']);
    const paths = git(['ls-files', '-oz', '--exclude-standard']).split('\0')
      .filter(p => p && safePath(repoDir, p));
    if (paths.length) git(['--literal-pathspecs', 'add', '-N', '--', ...paths]);
    return git(['diff', '--no-ext-diff', '--no-textconv', 'HEAD']);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// Materialize only the affected HEAD blobs in a second private tree. A bad
// patch, deletion, symlink, or intervening edit can never reset the real index.
export function applyUnifiedPatchToWorkspace(
  patch: string, targetWorkspaceDir: string, expectedPatch?: string,
): { ok: boolean; error?: string } {
  if (!patch.trim()) return { ok: false, error: 'Patch is empty' };
  let pool: Snapshots | undefined;
  try {
    const cwd = targetWorkspaceDir;
    pool = new Snapshots(cwd);
    if (expectedPatch !== undefined && expectedPatch !== getRepoUnifiedDiff(cwd))
      throw new Error('工作区已变更，无法应用旧补丁');
    const dir = pool.fork();
    const options = { cwd: dir, encoding: 'utf8' as const, input: patch, timeout: 15000,
      stdio: ['pipe', 'pipe', 'pipe'] as ['pipe','pipe','pipe'] };
    const stats = execFileSync('git', ['apply', '--numstat', '-z', '-'], options).split('\0').filter(Boolean);
    if (!stats.length || /^(?:deleted file mode|(?:new file |old |new )mode 1[26]|rename |copy |GIT binary patch)/m.test(patch))
      throw new Error('不支持删除、重命名、链接或二进制补丁');
    for (const row of stats) {
      const file = row.replace(/^\d+\t\d+\t/, '');
      if (file === row || !safePath(dir, file) || !safePath(cwd, file)) throw new Error('补丁路径越界');
      const target = path.join(dir, file);
      const original = spawnSync('git', ['show', 'HEAD:' + file], { cwd, timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
      if (original.status === 0) {
        if (!fs.existsSync(target)) throw new Error('原文件已被删除 ' + file);
        fs.writeFileSync(target, original.stdout);
      } else if (fs.existsSync(target)) throw new Error('不能覆盖未跟踪文件 ' + file);
    }
    execFileSync('git', ['apply', '--whitespace=nowarn', '-'], options);
    pool.publish(dir);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally { pool?.close(); }
}

export function promoteSandboxPatchToWorkspace(
  winnerSandboxDir: string, targetWorkspaceDir: string, expectedPatch?: string,
): { ok: boolean; error?: string } {
  if (owned.get(winnerSandboxDir)?.source !== path.resolve(targetWorkspaceDir))
    return { ok: false, error: '候选与目标项目不匹配' };
  return applyUnifiedPatchToWorkspace(getRepoUnifiedDiff(winnerSandboxDir), targetWorkspaceDir, expectedPatch);
}

/**
 * Mirrors temporary test/verification scripts from `fromWorkspaceDir`'s container `/tmp`
 * into `toWorkspaceDir`'s container `/tmp` so cross-sandbox Arena replay never fails
 * with FileNotFoundError when `legs` writes helper scripts under `/tmp/*.py`.
 */
export function syncContainerTmpScripts(
  fromWorkspaceDir: string,
  toWorkspaceDir: string,
): void {
  const fromBinding = resolveWorkspaceContainerBinding(fromWorkspaceDir);
  const toBinding = resolveWorkspaceContainerBinding(toWorkspaceDir);
  if (!fromBinding?.containerId || !toBinding?.containerId) return;
  if (fromBinding.containerId === toBinding.containerId) return;
  spawnSync(
    'bash',
    [
      '-c',
      'docker exec "$1" tar -C /tmp -cf - . 2>/dev/null | docker exec -i "$2" tar -C /tmp -xf - 2>/dev/null || true',
      '--',
      fromBinding.containerId,
      toBinding.containerId,
    ],
    { timeout: 15_000 },
  );
}

/**
 * Parses objective test failure/error counts from pytest, unittest, or Django test runner output.
 * Falls back to `1` when exitCode !== 0 and no explicit failure summary line is matched.
 */
export function parseTestFailureCount(output: string, exitCode: number): number {
  let total = 0;
  let matchedSummary = false;

  // Match pytest summary lines such as "2 failed, 730 passed, 1 error in 4.2s"
  for (const line of output.split('\n')) {
    if (!/\b(?:failed|errors?)\b/i.test(line)) continue;
    const pytestFailed = line.match(/\b(\d+)\s+failed\b/i);
    const pytestErr = line.match(/\b(\d+)\s+errors?\b/i);
    if (pytestFailed || pytestErr) {
      matchedSummary = true;
      total =
        (pytestFailed ? Number(pytestFailed[1]) : 0) +
        (pytestErr ? Number(pytestErr[1]) : 0);
    }
    // Match unittest / Django runner: "FAILED (failures=2, errors=1)"
    const unittestMatch = line.match(/FAILED\s*\(([^)]+)\)/);
    if (unittestMatch) {
      const inner = unittestMatch[1];
      const f = inner.match(/failures=(\d+)/i);
      const e = inner.match(/errors=(\d+)/i);
      if (f || e) {
        matchedSummary = true;
        total = (f ? Number(f[1]) : 0) + (e ? Number(e[1]) : 0);
      }
    }
  }

  if (matchedSummary) return total;
  return exitCode !== 0 ? 1 : 0;
}
