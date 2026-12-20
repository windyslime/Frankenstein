import { skipSnapshotEntry } from './fileScope';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { DiffFileEvidence, WorkspaceInspection } from '../src/types/domain';

const IGNORED_DIRS = new Set([
  '.git',
  '.swe-pro',
  '.swe-verified',
  'node_modules',
  'dist',
  '.next',
  '.turbo',
  'target',
  'coverage',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
]);

const SNAPSHOT_IGNORED_DIRS = new Set([...IGNORED_DIRS, 'scratch']);
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;
const MAX_HUNK_LINES = 120;

function runGit(args: string[], cwd: string): string | null {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 4000,
      maxBuffer: 2 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function readTextFileIfSafe(absPath: string, maxBytes = MAX_PREVIEW_BYTES): string | null {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buf = fs.readFileSync(absPath);
    const probeLen = Math.min(buf.length, 4096);
    for (let i = 0; i < probeLen; i += 1) {
      if (buf[i] === 0) return null;
    }
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

function isIgnoredRelPath(relPath: string): boolean {
  const parts = relPath.split(/[\\/]+/);
  return parts.some((p) => skipSnapshotEntry(p) || IGNORED_DIRS.has(p));
}

export function parseUnifiedDiff(rawDiff: string, maxFiles = 16): DiffFileEvidence[] {
  if (!rawDiff.trim()) return [];
  const files: DiffFileEvidence[] = [];
  const sections = rawDiff.split(/^diff --git /m).filter(Boolean);

  for (const sec of sections.slice(0, maxFiles)) {
    const lines = sec.split('\n');
    const headerMatch = lines[0]?.match(/a\/(.+?)\s+b\/(.+)/);
    const filePath = headerMatch?.[2] ?? 'unknown';

    let additions = 0;
    let deletions = 0;
    const hunks: { type: 'ctx' | 'add' | 'del'; line: string }[] = [];

    for (const line of lines.slice(1)) {
      if (
        line.startsWith('index ') ||
        line.startsWith('--- ') ||
        line.startsWith('+++ ') ||
        line.startsWith('new file mode') ||
        line.startsWith('deleted file mode')
      ) {
        continue;
      }
      if (line.startsWith('@@')) {
        if (hunks.length < MAX_HUNK_LINES) {
          hunks.push({ type: 'ctx', line });
        }
        continue;
      }
      if (line.startsWith('+')) {
        additions += 1;
        if (hunks.length < MAX_HUNK_LINES) {
          hunks.push({ type: 'add', line: line.slice(1) });
        }
      } else if (line.startsWith('-')) {
        deletions += 1;
        if (hunks.length < MAX_HUNK_LINES) {
          hunks.push({ type: 'del', line: line.slice(1) });
        }
      } else if (line.startsWith(' ')) {
        if (hunks.length < MAX_HUNK_LINES) {
          hunks.push({ type: 'ctx', line: line.slice(1) });
        }
      }
    }

    files.push({
      path: filePath,
      additions,
      deletions,
      hunks:
        hunks.length > 0
          ? hunks
          : [{ type: 'ctx', line: '(文件元数据或二进制变更)' }],
    });
  }

  return files;
}

// A UI preview has a depth limit and cannot prove a filename is unique.
// Capture visible paths during the revision walk, without a second scan or
// persisting the list in the task. Explicit paths still work past this cap.
export class WorkspaceInventory {
  readonly files: string[] = [];
  readonly rules: string[] = [];
  truncated = false;

  record = (relative: string) => {
    const parts = relative.split(path.sep);
    if (parts.some(p => p.startsWith('.') || IGNORED_DIRS.has(p))) return;
    const name = parts.join('/');
    if (parts.at(-1)?.toLowerCase() === 'agents.md') this.rules.push(name);
    if (this.files.length < 4096) this.files.push(name);
    else this.truncated = true;
  };
}

export function collectTopFiles(rootDir: string, limit = 48): string[] {
  const results: string[] = [];

  const walk = (dir: string, relBase: string, depth: number) => {
    if (results.length >= limit || depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => Number(a.isDirectory()) - Number(b.isDirectory()) || a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (results.length >= limit) break;
      if (IGNORED_DIRS.has(entry.name) || skipSnapshotEntry(entry.name) || entry.isSymbolicLink()) {
        continue;
      }
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel, depth + 1);
      } else {
        results.push(rel);
      }
    }
  };

  walk(rootDir, '', 0);
  return results;
}

export function captureWorkspaceSnapshot(
  rootDir: string,
  maxFiles = 200,
): Map<string, string> {
  const resolved = path.resolve(rootDir);
  const snapshot = new Map<string, string>();
  if (!fs.existsSync(resolved)) return snapshot;

  const walk = (dir: string, relBase: string, depth: number) => {
    if (snapshot.size >= maxFiles || depth > 5) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (snapshot.size >= maxFiles) break;
      if (SNAPSHOT_IGNORED_DIRS.has(entry.name) || skipSnapshotEntry(entry.name) || entry.isSymbolicLink()) {
        continue;
      }
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (entry.isFile()) {
        const text = readTextFileIfSafe(full);
        if (text !== null) {
          snapshot.set(rel, text);
        }
      }
    }
  };

  walk(resolved, '', 0);
  return snapshot;
}

function diffTwoTexts(beforeText: string, afterText: string): {
  additions: number;
  deletions: number;
  hunks: { type: 'ctx' | 'add' | 'del'; line: string }[];
} {
  const beforeLines = beforeText.split('\n');
  const afterLines = afterText.split('\n');

  let prefix = 0;
  const minLen = Math.min(beforeLines.length, afterLines.length);
  while (prefix < minLen && beforeLines[prefix] === afterLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] ===
      afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
  const added = afterLines.slice(prefix, afterLines.length - suffix);
  const hunks: { type: 'ctx' | 'add' | 'del'; line: string }[] = [];

  const ctxStart = Math.max(0, prefix - 2);
  hunks.push({
    type: 'ctx',
    line: `@@ -${ctxStart + 1},${removed.length + (prefix - ctxStart)} +${ctxStart + 1},${added.length + (prefix - ctxStart)} @@`,
  });
  for (let i = ctxStart; i < prefix && hunks.length < MAX_HUNK_LINES; i += 1) {
    hunks.push({ type: 'ctx', line: beforeLines[i] });
  }
  for (const line of removed) {
    if (hunks.length < MAX_HUNK_LINES) hunks.push({ type: 'del', line });
  }
  for (const line of added) {
    if (hunks.length < MAX_HUNK_LINES) hunks.push({ type: 'add', line });
  }
  const afterSuffixStart = afterLines.length - suffix;
  for (
    let i = afterSuffixStart;
    i < Math.min(afterLines.length, afterSuffixStart + 2) && hunks.length < MAX_HUNK_LINES;
    i += 1
  ) {
    hunks.push({ type: 'ctx', line: afterLines[i] });
  }

  return {
    additions: added.length,
    deletions: removed.length,
    hunks,
  };
}

export function computeSnapshotDiff(
  before: Map<string, string>,
  after: Map<string, string>,
  maxFiles = 20,
): DiffFileEvidence[] {
  const diffs: DiffFileEvidence[] = [];
  const allPaths = Array.from(new Set([...after.keys(), ...before.keys()])).sort();

  for (const relPath of allPaths) {
    if (diffs.length >= maxFiles) break;
    const prev = before.get(relPath);
    const next = after.get(relPath);
    if (prev === next) continue;

    if (prev === undefined && next !== undefined) {
      const lines = next.split('\n');
      diffs.push({
        path: relPath,
        additions: lines.length,
        deletions: 0,
        hunks: lines.slice(0, MAX_HUNK_LINES).map((line) => ({ type: 'add', line })),
      });
    } else if (prev !== undefined && next === undefined) {
      const lines = prev.split('\n');
      diffs.push({
        path: relPath,
        additions: 0,
        deletions: lines.length,
        hunks: lines.slice(0, MAX_HUNK_LINES).map((line) => ({ type: 'del', line })),
      });
    } else if (prev !== undefined && next !== undefined) {
      const result = diffTwoTexts(prev, next);
      diffs.push({
        path: relPath,
        additions: result.additions,
        deletions: result.deletions,
        hunks: result.hunks,
      });
    }
  }

  return diffs;
}

// The workspace preview is deliberately bounded. Always include explicit write targets
// in change detection, even outside the preview's depth, count or text-size limits.
export class WorkspaceChanges {
  private readonly tracked = new Set<string>();
  private readonly initial: Map<string, string>;
  private readonly cleanBase: string | null;
  private wave: Map<string, string>;

  constructor(private readonly root: string) {
    this.initial = this.wave = captureWorkspaceSnapshot(root);
    // A shell command can edit a deep file without going through beforeWrite.
    // Only reconstruct it from Git if HEAD really was the starting tree.
    this.cleanBase = runGit(['rev-parse', '--show-prefix'], root)?.trim() === '' &&
      runGit(['status', '--porcelain', '-uall'], root) === ''
      ? runGit(['rev-parse', '--verify', 'HEAD'], root)?.trim() ?? null : null;
  }

  private include(snapshot: Map<string, string>, rel: string) {
    if (snapshot.has(rel)) return;
    const file = path.join(this.root, rel);
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
    const text = readTextFileIfSafe(file);
    if (text !== null) {
      snapshot.set(rel, text);
    } else {
      const hash = createHash('sha256');
      const fd = fs.openSync(file, 'r');
      try {
        const chunk = Buffer.allocUnsafe(64 * 1024);
        let count: number;
        while ((count = fs.readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, count));
      } finally {
        fs.closeSync(fd);
      }
      snapshot.set(rel, `[省略大文件或二进制内容，SHA-256 ${hash.digest('hex')}]`);
    }
  }

  beforeWrite = (target: string) => {
    const rel = path.relative(this.root, target).split(path.sep).join('/');
    if (this.tracked.has(rel) || path.isAbsolute(rel) || rel.split('/').some(
      part => part === '..' || part === '.DS_Store' || SNAPSHOT_IGNORED_DIRS.has(part),
    )) return;
    this.tracked.add(rel);
    this.include(this.initial, rel);
    this.include(this.wave, rel);
  };

  private snapshot() {
    if (this.cleanBase) {
      const status = runGit(['status', '--porcelain', '--no-renames', '-z', '-uall'], this.root);
      for (const entry of (status ?? '').split('\0').filter(Boolean).slice(0, 64)) {
        const rel = entry.slice(3);
        if (this.tracked.has(rel) || rel.split('/').some(part => SNAPSHOT_IGNORED_DIRS.has(part))) continue;
        this.tracked.add(rel);
        if (!this.initial.has(rel) && !entry.startsWith('??')) {
          const original = runGit(['show', this.cleanBase + ':' + rel], this.root);
          if (original !== null) {
            const text = Buffer.byteLength(original) > MAX_PREVIEW_BYTES || original.includes('\0')
              ? `[省略大文件或二进制内容，SHA-256 ${createHash('sha256').update(original).digest('hex')}]`
              : original;
            this.initial.set(rel, text);
            if (!this.wave.has(rel)) this.wave.set(rel, text);
          }
        }
      }
    }
    const current = captureWorkspaceSnapshot(this.root);
    for (const rel of this.tracked) this.include(current, rel);
    return current;
  }

  beginRepair() {
    this.wave = this.snapshot();
  }

  compare() {
    const current = this.snapshot();
    const diffs = computeSnapshotDiff(this.initial, current);
    const changed = this.wave === this.initial ? diffs.length > 0 :
      computeSnapshotDiff(this.wave, current, 1).length > 0;
    return { diffs, changed };
  }
}

export function inspectWorkspace(targetPath: string): WorkspaceInspection {
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`目录不存在或无法访问：${resolved}`);
  }

  const label = path.basename(resolved) || resolved;
  const topFiles = collectTopFiles(resolved);
  const inside = runGit(['rev-parse', '--is-inside-work-tree'], resolved);
  const isGitRepo = inside?.trim() === 'true';

  if (!isGitRepo) {
    const diffFiles: DiffFileEvidence[] = [];
    for (const rel of topFiles.slice(0, 12)) {
      const abs = path.join(resolved, rel);
      const text = readTextFileIfSafe(abs);
      if (text !== null) {
        const lines = text.split('\n');
        diffFiles.push({
          path: rel,
          additions: lines.length,
          deletions: 0,
          hunks: lines.slice(0, MAX_HUNK_LINES).map((line) => ({ type: 'add' as const, line })),
        });
      }
    }
    return {
      path: resolved,
      label,
      isGitRepo: false,
      branch: '非 Git 目录',
      worktreeCount: 0,
      changedFilesCount: topFiles.length,
      topFiles,
      diffFiles,
    };
  }

  const branch = (runGit(['rev-parse', '--abbrev-ref', 'HEAD'], resolved) ?? 'main').trim();
  const worktreeRaw = runGit(['worktree', 'list', '--porcelain'], resolved) ?? '';
  const worktreeCount = worktreeRaw
    .split('\n')
    .filter((l) => l.startsWith('worktree ')).length;

  const statusRaw = runGit(['status', '--porcelain', '-uall'], resolved) ?? '';
  const statusLines = statusRaw
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .filter((line) => !isIgnoredRelPath(line.slice(3).replace(/^"|"$/g, '')));

  const rawDiff = runGit(['diff', '--no-color', '-U2'], resolved) ?? '';
  const diffFiles = parseUnifiedDiff(rawDiff, 16);
  const seenPaths = new Set(diffFiles.map((f) => f.path));

  // Always surface untracked files alongside tracked diffs up to 16 total files
  for (const line of statusLines) {
    if (diffFiles.length >= 16) break;
    if (!line.startsWith('?? ')) continue;
    const fileRel = line.slice(3).replace(/^"|"$/g, '');
    if (!fileRel || seenPaths.has(fileRel)) continue;
    const abs = path.join(resolved, fileRel);
    const text = readTextFileIfSafe(abs);
    if (text !== null) {
      const lines = text.split('\n');
      seenPaths.add(fileRel);
      diffFiles.push({
        path: fileRel,
        additions: lines.length,
        deletions: 0,
        hunks: lines.slice(0, MAX_HUNK_LINES).map((l) => ({ type: 'add' as const, line: l })),
      });
    }
  }

  return {
    path: resolved,
    label,
    isGitRepo: true,
    branch,
    worktreeCount: Math.max(1, worktreeCount),
    changedFilesCount: statusLines.length,
    topFiles,
    diffFiles,
  };
}

export function createIsolatedWorktree(
  repoPath: string,
  dataDir: string,
  taskId: string,
): string | null {
  const inside = runGit(['rev-parse', '--is-inside-work-tree'], repoPath);
  if (inside?.trim() !== 'true') return null;

  const worktreesBase = path.join(dataDir, 'worktrees');
  fs.mkdirSync(worktreesBase, { recursive: true });
  const safeId = taskId.replace(/[^a-zA-Z0-9_-]/g, '');
  const wtPath = path.join(worktreesBase, safeId);
  if (fs.existsSync(wtPath)) return wtPath;

  const added = runGit(['worktree', 'add', '--detach', wtPath, 'HEAD'], repoPath);
  return added !== null ? wtPath : null;
}

export function removeIsolatedWorktree(repoPath: string, wtPath: string): void {
  if (!wtPath || !fs.existsSync(wtPath)) return;
  runGit(['worktree', 'remove', '--force', wtPath], repoPath);
}
