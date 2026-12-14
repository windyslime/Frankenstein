import { execFileSync, type ChildProcess } from 'node:child_process';

// On POSIX each executor gets a separate process group so that stopping the
// shell also stops the command it launched. Callers await 'close' for exit.
export const separateProcessGroup = process.platform !== 'win32';

export function bindChildLifetime(child: ChildProcess, signal: AbortSignal | undefined, timeoutMs: number, onTimeout?: () => void) {
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const terminate = () => {
    if (!child.pid || escalation) return;
    const pid = child.pid;
    if (!separateProcessGroup) {
      try {
        execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } catch {
        child.kill();
      }
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
      escalation = setTimeout(() => {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* already exited */ }
      }, 1000);
    } catch {
      child.kill();
    }
  };
  const timer = setTimeout(() => {
    onTimeout?.();
    terminate();
  }, timeoutMs);
  child.once('close', () => {
    clearTimeout(timer);
    clearTimeout(escalation);
    signal?.removeEventListener('abort', terminate);
  });
  if (signal?.aborted) terminate();
  else signal?.addEventListener('abort', terminate, { once: true });
}
