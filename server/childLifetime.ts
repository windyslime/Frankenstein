import { execFileSync, type ChildProcess } from 'node:child_process';
import path from 'node:path';

// dyld resolves Electron Framework from a sibling directory of MacOS.
// Do not grant access to Resources, profiles or the containing project.
export function runtimeLibraries(executable:string) {
  const bin=path.dirname(executable);
  return process.platform==='darwin'&&process.versions.electron&&path.basename(bin)==='MacOS'
    ? [path.join(path.dirname(bin),'Frameworks')] : [];
}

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
    // A shell can exit while a grandchild ignores SIGTERM and has already
    // closed stdout. Finish the entire owned group before reporting exit.
    if (separateProcessGroup && child.pid) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group has exited */ }
    }
    signal?.removeEventListener('abort', terminate);
  });
  if (signal?.aborted) terminate();
  else signal?.addEventListener('abort', terminate, { once: true });
}
