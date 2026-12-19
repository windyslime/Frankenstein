import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';

export function docker(...args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 32 << 20, timeout: 300_000 });
}

export function verdict(exit: number | null, output: string, reward: string) {
  const score = reward.trim();
  if (/^Required tests: [1-9]\d*$/m.test(output)) {
    if (exit === 0 && score === '1' && /^RESULT: PASSED$/m.test(output)) return 1;
    if (exit === 1 && score === '0' && /^RESULT: FAILED$/m.test(output)) return 0;
  }
  throw new Error('判分器异常，保留日志并重放同一补丁');
}

export async function inContainer<T>(imageId: string, phase: 'agent' | 'verifier',
  action: (id: string) => Promise<T>) {
  const id = docker('run', '-d', '--platform', 'linux/amd64', '--pull=never',
    '--network', 'none', '--label', 'frankenstein.phase=' + phase, '--memory=4g', '--cpus=1',
    '--pids-limit=512', '--security-opt=no-new-privileges', '--init', '--rm',
    '--entrypoint=/bin/bash', imageId, '-c', 'exec sleep 3600').trim();
  try {
    return await action(id);
  } finally {
    spawnSync('docker', ['rm', '-f', id], { timeout: 30_000 });
  }
}

export function grade(imageId: string, dir: string, patch: string, out: string) {
  return inContainer(imageId, 'verifier', async id => {
    docker('cp', join(dir, 'tests'), id + ':/tests');
    if (patch) docker('cp', patch, id + ':/tmp/replay.patch');
    const command = [
      'mkdir -p /logs/verifier',
      'cd /app 2>/dev/null || cd /testbed || exit 2',
      'if [ -s /tmp/replay.patch ]; then git apply --verbose /tmp/replay.patch || git apply --3way /tmp/replay.patch || patch --fuzz=3 -p1 -i /tmp/replay.patch || exit 3; fi',
      'exec timeout 3000 bash /tests/test.sh',
    ].join('\n');
    const result = spawnSync('docker', ['exec', id, '/bin/bash', '-c', command], {
      encoding: 'utf8', timeout: 3_030_000, maxBuffer: 32 << 20,
    });
    writeFileSync(join(out, 'verifier.log'), result.stdout + '\n' + result.stderr);
    if (result.error) throw result.error;
    const reward = docker('exec', id, 'cat', '/logs/verifier/reward.txt');
    const score = verdict(result.status, result.stdout, reward);
    writeFileSync(join(out, 'reward.txt'), reward);
    return score;
  });
}
