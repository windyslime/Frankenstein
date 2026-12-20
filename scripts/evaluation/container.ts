import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { CommandExecutionResult } from '../../server/policy';
import { containerVerifier } from '../../server/containerVerifier';
export { containerVerifier, localImage } from '../../server/containerVerifier';

const exec = promisify(execFile);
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
