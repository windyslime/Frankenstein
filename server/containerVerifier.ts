import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { IsolatedCommand } from './tools';
import type { SecretVault } from './keychain';
import { commandOutput } from './policy';

const exec = promisify(execFile);
export function localImage(tag: string) {
  if (!/^[\w][\w./:@-]+$/.test(tag)) throw new Error('非法镜像名称');
  const id = execFileSync('docker', ['image', 'inspect', '--format={{.Id}}', tag], {
    encoding: 'utf8',
    timeout: 15_000,
  }).trim();
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw new Error('本地镜像标识无效');
  return id;
}

// The caller supplies a disposable snapshot. Never mount the checkout, secrets,
// Docker socket, evaluation data or any other candidate in the test process.
export function containerVerifier(
  image: string,
  options: {
    workdir?: '/app' | '/testbed';
    conda?: boolean;
    shell?: '/bin/sh' | '/bin/bash';
    platform?: 'linux/amd64';
    cpus?: number;
    /** Optional trusted, read-only public build tools, outside the workspace. */
    toolDir?: string;
  } = {},
): IsolatedCommand {
  const id = localImage(image);
  const target = options.workdir ?? '/testbed';
  const tools = options.toolDir && realpathSync(options.toolDir);
  const cpus=options.cpus??2;
  if(!Number.isSafeInteger(cpus)||cpus<1||cpus>256)throw new Error('检查 CPU 配额无效');
  if (tools?.includes(',')) throw new Error('检查工具路径不合法');
  return async (command, cwd, timeoutMs, signal) => {
    signal.throwIfAborted();
    const folder = realpathSync(cwd);
    if (folder.includes(',') || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > (tools?600_000:300_000))
      throw new Error('无法创建隔离测试环境');
    const name = 'frank-check-' + randomUUID();
    const start = Date.now();
    const activate = options.conda
      ? 'source /opt/miniconda3/bin/activate testbed >/dev/null 2>&1 || export PATH=/opt/miniconda3/envs/testbed/bin:/opt/miniconda3/bin:$PATH\n'
      : '';
    const args = [
      'run',
      '--pull=never',
      '--rm',
      '--name',
      name,
      '--network=none',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--memory=4g',
      '--cpus='+cpus,
      '--pids-limit=512',
      '--init',
      ...(tools ? ['--mount','type=bind,src='+tools+',dst=/opt/project-check,readonly',
        '--read-only','--tmpfs','/tmp:rw,exec,nosuid,nodev,size=512m','--env','HOME=/tmp',
        '--env','LANG=C.UTF-8','--env','LC_ALL=C.UTF-8'] : []),
      ...(options.platform ? ['--platform', options.platform] : []),
      '--mount',
      'type=bind,src=' + folder + ',dst=' + target,
      '--workdir',
      target,
      '--entrypoint',
      options.shell ?? '/bin/bash',
      id,
      '-c',
      activate + command,
    ];
    let text: string;
    let exitCode = 0;
    try {
      const out = await exec('docker', args, {
        signal,
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 4 << 20,
      });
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
    return {
      command,
      exitCode,
      durationMs: Date.now() - start,
      ...commandOutput(text.trimEnd(), exitCode === 124),
    };
  };
}

// Desktop and CLI opt in via the host environment. A workspace cannot
// select an image. Resolve a preinstalled image only when first needed,
// then keep its immutable id for all candidates and final verification.
export function configuredVerifier(vault: SecretVault): IsolatedCommand | undefined {
  const tag = process.env.FRANKENSTEIN_VERIFY_IMAGE?.trim();
  if (!tag) return;
  let verify: IsolatedCommand | undefined;
  return async (command, cwd, timeoutMs, signal) => {
    signal.throwIfAborted();
    try {
      verify ??= containerVerifier(tag, { shell: '/bin/sh', workdir: '/app' });
      const result = await verify(command, cwd, timeoutMs, signal);
      return { ...result, lines: result.lines.map((line) => vault.redact(line)) };
    } catch {
      signal.throwIfAborted();
      return {
        command,
        exitCode: 126,
        durationMs: 0,
        lines: ['无法使用指定的本地隔离镜像。请检查 Docker 和 FRANKENSTEIN_VERIFY_IMAGE，未在宿主机执行。'],
      };
    }
  };
}
