import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface SweVerifiedInstance {
  instance_id: string;
  repo: string;
  base_commit: string;
  problem_statement: string;
  image: string;
  patch: string;
  test_patch: string;
  eval_script: string;
  log_parser: string;
  eval_type: string;
  difficulty?: string;
  version: string;
  FAIL_TO_PASS: string | string[];
  PASS_TO_PASS: string | string[];
}

export interface GradeSummary {
  instance_id: string;
  image: string;
  patch_exists: boolean;
  patch_successfully_applied: boolean;
  resolved: boolean;
  score: 0 | 1;
  f2p_pass: number;
  f2p_fail: number;
  p2p_pass: number;
  p2p_fail: number;
}

export const DATASET_PATH = path.resolve('.swe-verified/dataset/swe_bench_verified_v5.json');
export const VENV_PYTHON = path.resolve('.swe-verified/venv/bin/python');
export const GRADE_SCRIPT = path.resolve('scripts/swe-verified/grade_instance.py');

export function dockerExec(...args: string[]): string {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 300_000,
  });
}

export function getFreeDiskBytes(targetPath = '/'): number {
  const st = fs.statfsSync(targetPath);
  return Number(st.bavail) * Number(st.bsize);
}

export function candidateImagesForInstance(instance: SweVerifiedInstance): string[] {
  const armImage = instance.image.replace('.x86_64.', '.arm64.');
  const ghcrArm = `ghcr.io/epoch-research/swe-bench.eval.arm64.${instance.instance_id}:latest`;
  const list = [armImage, ghcrArm, instance.image];
  return [...new Set(list)];
}

let cachedPulledImage: string | null = null;

/**
 * Removes the 1-slot cached task image pulled during this runner session.
 * Never removes any pre-existing user Docker image.
 */
export function releaseCachedTaskImages(): void {
  if (cachedPulledImage) {
    spawnSync('docker', ['image', 'rm', '-f', cachedPulledImage], { timeout: 60_000 });
    cachedPulledImage = null;
  }
}

/**
 * Pulls at most ONE new image for an instance while keeping a 1-slot LRU cache of
 * the previous `swebench` image during the pull (when >= 5.0 GiB free) so Docker
 * reuses ~900 MB of shared Ubuntu/Miniconda/conda layers in 10-25 seconds instead
 * of re-downloading 1 GB per task. Deletes the previous image right after the new
 * pull completes.
 */
export async function withTaskImage<T>(
  instance: SweVerifiedInstance,
  fn: (imageTag: string) => Promise<T>,
  minFreeGiB = 4,
): Promise<T> {
  const candidates = candidateImagesForInstance(instance);
  let chosen: string | null = null;
  let pulledByUs = false;

  for (const img of candidates) {
    const inspect = spawnSync('docker', ['image', 'inspect', '-f', '{{.Id}}', img], {
      encoding: 'utf8',
    });
    if (inspect.status === 0 && inspect.stdout.trim()) {
      chosen = img;
      pulledByUs = img === cachedPulledImage;
      break;
    }
  }

  if (!chosen) {
    if (cachedPulledImage && getFreeDiskBytes('/') / 1024 ** 3 < 5.0) {
      releaseCachedTaskImages();
    }
    const freeBytes = getFreeDiskBytes('/');
    const freeGiB = freeBytes / 1024 ** 3;
    if (freeGiB < minFreeGiB) {
      throw new Error(
        `Insufficient disk space (${freeGiB.toFixed(2)} GiB free < ${minFreeGiB} GiB required) before pulling ${instance.instance_id}`,
      );
    }
    let lastErr = '';
    for (const img of candidates) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const pull = spawnSync('docker', ['pull', img], {
          encoding: 'utf8',
          timeout: 900_000,
        });
        if (pull.status === 0) {
          chosen = img;
          pulledByUs = true;
          break;
        }
        lastErr = (pull.stderr || pull.stdout || '').trim().slice(0, 300);
      }
      if (chosen) break;
    }
    if (!chosen) {
      throw new Error(`Failed to pull any Docker image for ${instance.instance_id}: ${lastErr}`);
    }
    // Evict previous 1-slot LRU image now that shared base layers are anchored by `chosen`
    if (cachedPulledImage && cachedPulledImage !== chosen) {
      spawnSync('docker', ['image', 'rm', '-f', cachedPulledImage], { timeout: 60_000 });
    }
    cachedPulledImage = chosen;
  }

  try {
    return await fn(chosen);
  } finally {
    // If disk drops low during run, release immediately instead of holding 1-slot cache
    if (pulledByUs && chosen && getFreeDiskBytes('/') / 1024 ** 3 < 5.0) {
      releaseCachedTaskImages();
    }
  }
}

/**
 * Extracts `/testbed` from the task image into a clean host workspace directory,
 * verifies HEAD === base_commit, and strips remotes/tags/non-HEAD branches/reflogs
 * so zero post-base_commit history or hints can ever leak.
 */
export function extractZeroLeakageWorkspace(
  imageTag: string,
  baseCommit: string,
  destDir: string,
): void {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });

  const cid = dockerExec(
    'run',
    '-d',
    '--pull=never',
    '--network',
    'none',
    '--rm',
    '--entrypoint=/bin/bash',
    imageTag,
    '-c',
    'exec sleep 600',
  ).trim();

  try {
    const res = spawnSync(
      '/bin/bash',
      ['-lc', `docker exec ${cid} tar -C /testbed -cf - . | tar -C ${JSON.stringify(destDir)} -xf -`],
      { encoding: 'utf8', timeout: 180_000 },
    );
    if (res.status !== 0) {
      throw new Error(`Failed to extract /testbed from ${imageTag}: ${res.stderr}`);
    }
  } finally {
    spawnSync('docker', ['rm', '-f', cid], { timeout: 30_000 });
  }

  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: destDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  // Ensure HEAD is at base_commit and strip any future commits/refs/remotes/tags/reflogs
  const head = git('rev-parse', 'HEAD');
  if (head !== baseCommit) {
    git('checkout', '-f', baseCommit);
  }
  const remotes = git('remote').split('\n').filter(Boolean);
  for (const r of remotes) {
    try {
      git('remote', 'remove', r);
    } catch {
      // ignore
    }
  }
  // Delete all tags and non-HEAD branches
  const tags = git('tag', '-l').split('\n').filter(Boolean);
  if (tags.length > 0) {
    spawnSync('git', ['tag', '-d', ...tags], { cwd: destDir });
  }
  git('checkout', '--detach', baseCommit);
  const branches = git('for-each-ref', '--format=%(refname:short)', 'refs/heads')
    .split('\n')
    .filter(Boolean);
  for (const b of branches) {
    spawnSync('git', ['branch', '-D', b], { cwd: destDir });
  }
  fs.rmSync(path.join(destDir, '.git', 'logs'), { recursive: true, force: true });
  fs.rmSync(path.join(destDir, '.git', 'refs', 'remotes'), { recursive: true, force: true });
  fs.rmSync(path.join(destDir, '.git', 'refs', 'tags'), { recursive: true, force: true });
  spawnSync('git', ['reflog', 'expire', '--expire=now', '--all'], { cwd: destDir });
  spawnSync('git', ['gc', '--prune=now', '--quiet'], { cwd: destDir, timeout: 60_000 });
  git('reset', '--hard', baseCommit);
  git('clean', '-fdq');

  const finalHead = git('rev-parse', 'HEAD');
  if (finalHead !== baseCommit) {
    throw new Error(`HEAD mismatch after sanitize: ${finalHead} !== ${baseCommit}`);
  }
  const dirty = git('status', '--porcelain');
  if (dirty) {
    throw new Error(`Workspace not clean after sanitize: ${dirty.slice(0, 200)}`);
  }
}

export interface OfflineTestbedContainer {
  containerId: string;
  workspaceDir: string;
  close: () => void;
}

/**
 * Starts an air-gapped `--network none` container mounting `workspaceDir:/testbed`,
 * and writes `.git/frankenstein-container.json` so Frankenstein's executeWorkspaceCommand
 * automatically routes `run_command` inside the container's conda `testbed` environment.
 */
export function attachOfflineTestbedContainer(
  imageTag: string,
  workspaceDir: string,
): OfflineTestbedContainer {
  const absDir = path.resolve(workspaceDir);
  const cid = dockerExec(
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
    `${absDir}:/testbed`,
    '-w',
    '/testbed',
    '--entrypoint=/bin/bash',
    imageTag,
    '-c',
    'exec sleep 3600',
  ).trim();

  const bindingFile = path.join(absDir, '.git', 'frankenstein-container.json');
  fs.writeFileSync(
    bindingFile,
    JSON.stringify(
      {
        containerId: cid,
        image: imageTag,
        workdir: '/testbed',
        envPrefix:
          'source /opt/miniconda3/bin/activate testbed >/dev/null 2>&1 || export PATH=/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:$PATH',
      },
      null,
      2,
    ),
    'utf8',
  );

  return {
    containerId: cid,
    workspaceDir: absDir,
    close: () => {
      try {
        fs.rmSync(bindingFile, { force: true });
      } catch {
        // ignore
      }
      spawnSync('docker', ['rm', '-f', cid], { timeout: 30_000 });
    },
  };
}

/**
 * Extracts a clean unified diff (`git diff`) from `workspaceDir` after scrubbing
 * accidental cache/scratch files, leaving only genuine tracked + source edits.
 */
export function extractCleanModelPatch(workspaceDir: string): string {
  const scrubPatterns = [
    '__pycache__',
    '.pytest_cache',
    '.mypy_cache',
    '.hypothesis',
    'scratch',
  ];
  const walkScrub = (dir: string, depth: number) => {
    if (depth > 8) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === '.git') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (scrubPatterns.includes(ent.name)) {
          fs.rmSync(full, { recursive: true, force: true });
        } else {
          walkScrub(full, depth + 1);
        }
      } else if (
        ent.name.endsWith('.pyc') ||
        ent.name.endsWith('.pyo') ||
        ent.name.endsWith('.orig') ||
        ent.name.endsWith('.rej') ||
        ent.name === '.DS_Store'
      ) {
        fs.rmSync(full, { force: true });
      }
    }
  };
  walkScrub(workspaceDir, 0);

  // Remove accidental top-level one-off repro scripts that are untracked
  const status = execFileSync('git', ['status', '--porcelain', '-uall'], {
    cwd: workspaceDir,
    encoding: 'utf8',
  });
  for (const line of status.split('\n').filter(Boolean)) {
    if (!line.startsWith('?? ')) continue;
    const rel = line.slice(3).trim().replace(/^"|"$/g, '');
    const isTopLevelScratch =
      !rel.includes('/') &&
      /^(?:repro|reproduce|debug|verify|check|tmp|temp|test_repro|test_fix|test_tmp|frank_).*\.py$/i.test(
        rel,
      );
    if (isTopLevelScratch) {
      fs.rmSync(path.join(workspaceDir, rel), { force: true });
    } else {
      // Stage intent-to-add for legitimate new source/test files so `git diff` includes them
      spawnSync('git', ['add', '-N', '--', rel], { cwd: workspaceDir });
    }
  }

  return execFileSync('git', ['diff', '--no-ext-diff', 'HEAD'], {
    cwd: workspaceDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
}

/**
 * Grades a patch strictly using the official SWE-bench 5.0.2 grading harness
 * inside a fresh clean container of `imageTag`.
 */
export function gradePatchOfficial(
  instanceId: string,
  imageTag: string,
  patchPath: string | null,
  outDir: string,
  timeoutSec = 300,
): GradeSummary {
  fs.mkdirSync(outDir, { recursive: true });
  const args = [
    GRADE_SCRIPT,
    '--dataset',
    DATASET_PATH,
    '--instance-id',
    instanceId,
    '--image',
    imageTag,
    '--out-dir',
    outDir,
    '--timeout',
    String(timeoutSec),
  ];
  if (patchPath) {
    args.push('--patch', patchPath);
  }
  const out = execFileSync(VENV_PYTHON, args, {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    timeout: (timeoutSec + 120) * 1000,
  });
  const lines = out.trim().split('\n').filter(Boolean);
  return JSON.parse(lines[lines.length - 1]) as GradeSummary;
}

export function makeTempWorkspaceRoot(prefix = 'frank-swev-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
