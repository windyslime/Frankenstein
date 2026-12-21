// @vitest-environment node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createFrankensteinServer } from '../../server/index';
import { SecretVault } from '../../server/keychain';
import {
  formatCommandOutputLines,
  resolveWorkspaceContainerBinding,
} from '../../server/policy';
import {
  createRepoArenaSandbox,
  getRepoUnifiedDiff,
  parseTestFailureCount,
  promoteSandboxPatchToWorkspace,
  scrubRepoSandboxArtifacts,
} from '../../server/repoArena';
import { executeAgentTool } from '../../server/tools';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SWE-bench Verified kernel upgrades', () => {
  it('resolves .git/frankenstein-container.json from nested dirs and keeps complete ordinary command results', () => {
    const repo = makeTempDir('frank-binding-');
    const nested = path.join(repo, 'pkg', 'sub', 'deep');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(
      path.join(repo, '.git', 'frankenstein-container.json'),
      JSON.stringify({
        containerId: 'cid-offline-123',
        image: 'swebench/sweb.eval.arm64.demo:latest',
        workdir: '/testbed',
        envPrefix: 'source /opt/miniconda3/bin/activate testbed',
      }),
      'utf8',
    );

    const binding = resolveWorkspaceContainerBinding(nested);
    expect(binding).toMatchObject({
      containerId: 'cid-offline-123',
      workdir: '/testbed',
      rootDir: path.resolve(repo),
    });

    const longLines = Array.from({ length: 200 }, (_, i) => `line-${i + 1}`);
    const formatted = formatCommandOutputLines(longLines.join('\n'), false);
    expect(formatted).toEqual(longLines);
  });

  it('shows up to 2000 final command lines or 50 KiB, preserving UTF-8 and the end of long diagnostics',()=>{
    const many=Array.from({length:2138},(_,i)=>'a'+i);
    const output=formatCommandOutputLines(many.join('\n'),false);
    expect(output.slice(-2000)).toEqual(many.slice(-2000));
    expect(output).not.toContain('a137');
    expect(output[0]).toContain('138');
    const long='💻'.repeat(16517)+' failure reason';
    const terminal=formatCommandOutputLines('noise\n'+long,false);
    const last=terminal.at(-1)!;
    expect(terminal).not.toContain('noise');
    expect(last).not.toContain('�');
    expect(last.endsWith(' failure reason')).toBe(true);
    expect(Buffer.byteLength(last)).toBeLessThanOrEqual(51200);
    expect(Buffer.byteLength(last)).toBeGreaterThan(51194);
    expect(formatCommandOutputLines('',true).join('')).toContain('超时');
  });

  it('finds matches in deep paths (depth > 5) and large text files (> 256KB)', async () => {
    const root = makeTempDir('frank-search-');
    const deepDir = path.join(root, 'a', 'b', 'c', 'd', 'e', 'f', 'g');
    fs.mkdirSync(deepDir, { recursive: true });
    const bigHeader = '# padding line\n'.repeat(22000); // > 330 KB
    fs.writeFileSync(
      path.join(deepDir, 'big_module.py'),
      `${bigHeader}\ndef target_needle_fn():\n    return 42\n`,
      'utf8',
    );
    fs.mkdirSync(path.join(root, '__pycache__'), { recursive: true });
    fs.writeFileSync(
      path.join(root, '__pycache__', 'ignored.py'),
      'def target_needle_fn(): pass\n',
      'utf8',
    );

    const out = await executeAgentTool(
      {
        id: 'search-1',
        name: 'search_files',
        arguments: { pattern: 'target_needle_fn' },
      },
      {
        workspacePath: root,
        mode: 'frankenstein',
        roleTitle: '规划',
        modelName: 'mock',
        activeTier: 'turbo',
        rules: [],
        taskApprovedResources: new Set(),
        touchedFiles: new Set(),
        vault: new SecretVault(root),
        signal: new AbortController().signal,
        requestPermission: async () => true,
      },
    );

    expect(out.status).toBe('done');
    expect(out.outputForModel).toContain('a/b/c/d/e/f/g/big_module.py');
    expect(out.outputForModel).not.toContain('__pycache__');
  });

  it('isolates Dual-Surgeon Arena sandboxes, scrubs scratch artifacts, and promotes winning Candidate B cleanly', () => {
    const repo = makeTempDir('frank-arena-');
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init', '-q');
    fs.writeFileSync(path.join(repo, 'calc.py'), 'def add(a, b):\n    return a - b\n', 'utf8');
    git('add', '.');
    git(
      '-c',
      'user.name=test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'initial',
    );

    const sandboxB = createRepoArenaSandbox(repo, 'unit-arena-b');
    try {
      // Surgeon A writes wrong patch in main workspace
      fs.writeFileSync(path.join(repo, 'calc.py'), 'def add(a, b):\n    return a * b\n', 'utf8');
      // Surgeon B writes correct patch + stray scratch files in isolated sandbox
      fs.writeFileSync(
        path.join(sandboxB.sandboxDir, 'calc.py'),
        'def add(a, b):\n    return a + b\n',
        'utf8',
      );
      fs.writeFileSync(
        path.join(sandboxB.sandboxDir, 'repro_bug.py'),
        'print("temporary")\n',
        'utf8',
      );
      fs.mkdirSync(path.join(sandboxB.sandboxDir, '__pycache__'), { recursive: true });
      fs.writeFileSync(path.join(sandboxB.sandboxDir, '__pycache__', 'calc.pyc'), 'bin', 'utf8');

      scrubRepoSandboxArtifacts(sandboxB.sandboxDir);
      expect(fs.existsSync(path.join(sandboxB.sandboxDir, 'repro_bug.py'))).toBe(false);
      expect(fs.existsSync(path.join(sandboxB.sandboxDir, '__pycache__'))).toBe(false);

      const diffB = getRepoUnifiedDiff(sandboxB.sandboxDir);
      expect(diffB).toContain('+    return a + b');
      expect(diffB).not.toContain('repro_bug.py');

      const promoted = promoteSandboxPatchToWorkspace(sandboxB.sandboxDir, repo);
      expect(promoted.ok).toBe(true);
      expect(fs.readFileSync(path.join(repo, 'calc.py'), 'utf8')).toBe(
        'def add(a, b):\n    return a + b\n',
      );
    } finally {
      sandboxB.cleanup();
    }
  });

  it('persists and serves real benchmark rows via PUT/GET /api/benchmarks', async () => {
    const dataDir = makeTempDir('frank-bench-db-');
    const { server, close } = createFrankensteinServer({ dataDir });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const sampleRows = [
        {
          id: 'swebench-verified-frankenstein-combined',
          strategy: 'SWE-bench Verified · 弗兰肯斯坦全系统 (N=50)',
          passRatePct: 98.0,
          firstPassPct: 92.0,
          avgReworkRounds: 0.24,
          reviewPrecisionPct: 96.0,
          reviewRecallPct: 94.0,
          avgDurationSec: 118,
          avgCostCny: 0.42,
        },
      ];
      const putRes = await fetch(`http://127.0.0.1:${port}/api/benchmarks`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ benchmarks: sampleRows }),
      });
      expect(putRes.status).toBe(200);
      const getRes = await fetch(`http://127.0.0.1:${port}/api/benchmarks`);
      const data = (await getRes.json()) as { ok: boolean; benchmarks: typeof sampleRows };
      expect(data.ok).toBe(true);
      expect(data.benchmarks).toHaveLength(1);
      expect(data.benchmarks[0].passRatePct).toBe(98.0);
    } finally {
      await close();
    }
  });

  it('parses objective failure counts across pytest, unittest/Django, and exit-code fallbacks', () => {
    expect(parseTestFailureCount('=== 2 failed, 730 passed in 4.12s ===', 1)).toBe(2);
    expect(parseTestFailureCount('=== 1 failed, 3 errors, 50 passed in 1.2s ===', 1)).toBe(4);
    expect(parseTestFailureCount('Ran 42 tests in 0.8s\n\nFAILED (failures=3, errors=1)', 1)).toBe(4);
    expect(parseTestFailureCount('=== 732 passed in 3.90s ===', 0)).toBe(0);
    expect(parseTestFailureCount('AssertionError: mismatch', 1)).toBe(1);
  });
});

describe('Verified dispatch bounds', () => {
  it('keeps inline limits and mode flags effective, including repeat counts', async () => {
    const { verifiedOptions, verifiedTrials } = await import('../../scripts/swe-verified/options');
    expect(verifiedOptions([]).cmd).toBe('report');
    for (const flags of [['--limit=1', '--mode=solo-m4'], ['--mode', 'solo-m4', '--limit', '1']]) {
      expect(verifiedOptions(['shard-a', '--allow-paid', ...flags])).toEqual({
        cmd: 'shard-a', onlyMode: 'solo-m4', limit: 1, noRepeat: false,
      });
    }
    const holdout = verifiedOptions(['holdout-b', '--allow-paid', '--no-repeat', '--limit=2']);
    expect(holdout).toMatchObject({ limit: 2, noRepeat: true });
    const repeated = new Set(['in']);
    expect(verifiedTrials('in', repeated, !holdout.noRepeat)).toEqual([1]);
    expect(verifiedTrials('in', repeated, true)).toEqual([1, 2, 3]);
    expect(verifiedTrials('out', repeated, true)).toEqual([1]);
  });

  it('rejects ambiguous or unsupported restrictions before dispatch', async () => {
    const { verifiedOptions } = await import('../../scripts/swe-verified/options');
    for (const flags of ['--limit', '--limit=', '--limt 1', '--limit=0', '--limit=0x1', '--limit=1.5',
      '--limit=9007199254740992', '--limit 2 --limit=1', '--mode=bad', '--mode=solo-m4 --mode frankenstein',
      '--cap-cny 1', '--no-repeat', '--allow-paid', '--allow-paid=false', 'unexpected']) {
      expect(() => verifiedOptions(['shard-a', '--allow-paid', ...flags.split(' ')])).toThrow();
    }
    expect(() => verifiedOptions(['shard-a', '--limit=1'])).toThrow(/allow-paid/);
    expect(() => verifiedOptions(['holdout-b', '--allow-paid', '--mode=frankenstein'])).toThrow();
    expect(() => verifiedOptions(['report', '--limit=1'])).toThrow();
    expect(() => verifiedOptions(['typo'])).toThrow();
  });
});
