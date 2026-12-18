import { existsSync, statfsSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { root, sha256 } from './catalog';
import { docker } from './docker';

export function queue(ids: string[], base: string) {
  // Spread each repository across the series and keep all five attempts,
  // even on a task solved on the first try.
  const key = (id: string) => sha256('frankenstein-v2-1:' + id);
  return [...ids].sort((a, b) => key(a).localeCompare(key(b))).flatMap(id =>
    Array.from({ length: 5 }, (_, i) => {
      const repetition = String(i + 1);
      const path = join(base, id, repetition);
      if (existsSync(join(path, 'result.json'))) return [];
      const mode = existsSync(join(path, 'attempt.json')) ? 'regrade' : 'run';
      return [{ id, repetition, mode }];
    }).flat());
}

export function withImage(image: string, run: (imageId: string) => Promise<void>) {
  const inspect = () => spawnSync('docker', ['image', 'inspect', '-f', '{{.Id}}', image], { encoding: 'utf8' });
  const local = inspect();
  if (local.status === 0) return run(local.stdout.trim());
  if (!local.stderr?.includes('No such image')) throw new Error('无法检查 Docker 镜像');
  const disk = statfsSync(root);
  if (disk.bavail * disk.bsize < 12 * 1024 ** 3) throw new Error('本机剩余空间不足，保留进度');
  for (let i = 0; ; i++) {
    try {
      execFileSync('docker', ['pull', '--platform', 'linux/amd64', image], { stdio: 'inherit', timeout: 1800000 });
      break;
    } catch (e) { if (i >= 2) throw e; }
  }
  const imageId = docker('image', 'inspect', '-f', '{{.Id}}', image).trim();
  // Only release images acquired by this run. Never prune a user's Docker cache.
  return run(imageId).finally(() => {
    if (inspect().stdout?.trim() === imageId) spawnSync('docker', ['image', 'rm', image], { timeout: 60000 });
  });
}
