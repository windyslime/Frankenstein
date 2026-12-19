import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { IsolatedCommand } from '../../server/tools';
import type { CommandExecutionResult } from '../../server/policy';
import { formatCommandOutputLines } from '../../server/policy';

const exec = promisify(execFile);
export function localImage(tag: string) {
  if (!/^[\w][\w./:@-]+$/.test(tag)) throw new Error('非法镜像名称');
  const id = execFileSync('docker', ['image', 'inspect', '--format={{.Id}}', tag],
    { encoding: 'utf8', timeout: 15_000 }).trim();
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw new Error('本地镜像标识无效');
  return id;
}

export interface VerifyRequest {
  directory: string;
  command: string;
  timeoutMs: number;
  workdir: '/app' | '/testbed';
}

export function validateVerifyRequest(value: unknown): value is VerifyRequest {
  const req = value as Partial<VerifyRequest> | undefined;
  return !!req && (req.workdir === '/app' || req.workdir === '/testbed') &&
    typeof req.directory === 'string' && /^\/tmp\/frankenstein-[A-Za-z0-9]{6}\/[0-9a-f-]{36}$/.test(req.directory) &&
    typeof req.command === 'string' && !req.command.includes('\0') && req.command.length > 0 &&
    req.command.length <= 8192 && Number.isSafeInteger(req.timeoutMs) && req.timeoutMs! >= 1 && req.timeoutMs! <= 300_000;
}

// The caller supplies a disposable snapshot. Never mount the checkout, secrets,
// Docker socket, evaluation data or any other candidate in the test process.
export function containerVerifier(image: string, options: {
  workdir?: '/app' | '/testbed'; conda?: boolean; shell?: '/bin/sh' | '/bin/bash';
  platform?: 'linux/amd64';
} = {}): IsolatedCommand {
  const id = localImage(image);
  const target = options.workdir ?? '/testbed';
  return async (command, cwd, timeoutMs, signal) => {
    signal.throwIfAborted();
    const folder = realpathSync(cwd);
    if (folder.includes(',') || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000)
      throw new Error('无法创建隔离测试环境');
    const name = 'frank-check-' + randomUUID();
    const start = Date.now();
    const activate = options.conda
      ? 'source /opt/miniconda3/bin/activate testbed >/dev/null 2>&1 || export PATH=/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:$PATH\n'
      : '';
    const args = ['run', '--pull=never', '--rm', '--name', name, '--network=none', '--cap-drop=ALL',
      '--security-opt=no-new-privileges', '--memory=4g', '--cpus=2', '--pids-limit=512', '--init',
      ...(options.platform ? ['--platform', options.platform] : []),
      '--mount', 'type=bind,src=' + folder + ',dst=' + target, '--workdir', target,
      '--entrypoint', options.shell ?? '/bin/bash', id, '-c', activate + command];
    let text: string;
    let exitCode = 0;
    try {
      const out = await exec('docker', args, { signal, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 << 20 });
      text = out.stdout + out.stderr;
    } catch (error) {
      const err = error as { killed?: boolean; code?: number | string; stdout?: string; stderr?: string };
      exitCode = signal.aborted ? 130 : err.killed ? 124 : typeof err.code === 'number' ? err.code : 126;
      text = (err.stdout ?? '') + (err.stderr ?? '') || '隔离命令异常退出';
      if (exitCode === 125) exitCode = 126;
    } finally {
      // Killing the Docker client alone would leave the test running.
      spawnSync('docker', ['rm', '-f', name], { timeout: 15_000, stdio: 'ignore' });
    }
    return { command, exitCode, durationMs: Date.now() - start, lines: formatCommandOutputLines(text.trimEnd(), exitCode === 124) };
  };
}

export async function verifyWorkerCopy(container: string, image: string, request: unknown,
  signal: AbortSignal, options:{shell?:'/bin/sh' | '/bin/bash'}={}): Promise<CommandExecutionResult> {
  if (!/^[a-f0-9]{12,64}$/.test(container) || !validateVerifyRequest(request)) throw new Error('隔离任务请求不合法');
  const scratch = mkdtempSync(join(tmpdir(), 'frank-verify-'));
  try {
    await exec('docker', ['cp', container + ':' + request.directory + '/.', scratch], { signal, timeout: 60_000 });
    return await containerVerifier(image, { workdir: request.workdir, shell:options.shell, platform:options.shell ? undefined : 'linux/amd64' })(
      request.command, scratch, request.timeoutMs, signal);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
