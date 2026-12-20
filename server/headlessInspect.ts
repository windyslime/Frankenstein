import { isBeta } from '../src/data/beta';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { bindChildLifetime, separateProcessGroup } from './childLifetime';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface WebpageInspectOptions {
  workspacePath: string;
  entryPath?: string;
  viewportWidth?: number;
  viewportHeight?: number;
  waitMs?: number;
  evalScript?: string;
  isolatedWorld?: boolean;
  /** Only for the host-defined, isolated interaction generator. */
  driveInput?: boolean;
  screenshotAbsPath?: string;
  reviewPreview?: boolean;
  timeoutMs?: number;
  signal: AbortSignal;
}

export interface WebpageInspectResult {
  unavailable?: boolean;
  ok: boolean;
  mode: 'electron-webgl' | 'static-fallback';
  entryPath: string;
  viewport?: { width: number; height: number };
  image?: { width: number; height: number };
  consoleErrors: string[];
  consoleWarnings: string[];
  notFoundPaths: string[];
  loadErrors: string[];
  pageErrors: string[];
  canvasInfo?: {
    title?: string;
    canvasCount?: number;
    width?: number;
    height?: number;
    hasVideoExport?: boolean;
    videoExportRuns?: unknown;
    bodyTextLen?: number;
  } | null;
  visualCheck?: {
    width: number;
    height: number;
    uniqueColorsSampled: number;
    nonBlank: boolean;
  } | null;
  evalResult?: unknown;
  evalError?: string | null;
  screenshotSaved?: string | null;
  reviewPreview?: true;
  screenshotTiming?: 'after-eval' | 'after-eval-error' | 'after-load' | null;
}

// The live validator, specialist probes and isolated recipe trials use the
// same renderer requirements. A missing visual observation is inconclusive.
export function renderedPage(probe: WebpageInspectResult) {
  return probe.ok && probe.mode === 'electron-webgl' && !!probe.screenshotSaved &&
    probe.visualCheck?.nonBlank === true && !probe.evalError && !probe.consoleErrors.length &&
    !probe.pageErrors.length && !probe.notFoundPaths.length && !probe.loadErrors.length &&
    (fs.statSync(probe.screenshotSaved,{throwIfNoEntry:false})?.size ?? 0) > 0;
}

const HOST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function runStaticFallback(opts: WebpageInspectOptions): WebpageInspectResult {
  const entry = (opts.entryPath || 'index.html').replace(/^\/+/, '');
  // Keep the original URL for diagnostics. Only the decoded pathname is a filename.
  const pathname = (value: string) => {
    const raw = value.split(/[?#]/, 1)[0];
    try { return decodeURIComponent(raw); } catch { return raw; }
  };
  const filename = pathname(entry) || 'index.html';
  const full = path.resolve(opts.workspacePath, filename);
  const relative = path.relative(path.resolve(opts.workspacePath), full);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    return {
      ok: false, mode: 'static-fallback', entryPath: entry, consoleErrors: [], consoleWarnings: [],
      notFoundPaths: [], loadErrors: ['入口文件超出工作区'], pageErrors: [],
    };
  }
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
    return {
      ok: false,
      mode: 'static-fallback',
      entryPath: entry,
      consoleErrors: [],
      consoleWarnings: [],
      notFoundPaths: [`/${filename}`],
      loadErrors: [`入口文件不存在：${filename}`],
      pageErrors: [],
    };
  }
  const html = fs.readFileSync(full, 'utf8');
  const notFoundPaths: string[] = [];
  for (const m of html.matchAll(/(?:src|href)=["'](\.\/[^"'?#]+|[^"'/:?#]+\.[a-z0-9]+)(?:[?#][^"']*)?["']/gi)) {
    const ref = pathname(m[1]);
    if (!fs.existsSync(path.resolve(path.dirname(full), ref))) {
      notFoundPaths.push(ref);
    }
  }
  return {
    ok: notFoundPaths.length === 0,
    mode: 'static-fallback',
    entryPath: entry,
    consoleErrors: [],
    consoleWarnings: [],
    notFoundPaths,
    loadErrors: [],
    pageErrors: [],
    canvasInfo: {
      title: html.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? '',
      canvasCount: (html.match(/<canvas/gi) ?? []).length,
      hasVideoExport: html.includes('videoExport'),
    },
  };
}

export async function inspectWorkspaceWebpage(
  opts: WebpageInspectOptions,
): Promise<WebpageInspectResult> {
  const packaged = isBeta && !!process.versions.electron;
  const electronBin = packaged ? process.execPath : path.join(
    HOST_ROOT,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'electron.cmd' : 'electron',
  );
  const probeScript = path.join(HOST_ROOT, 'server', 'electronPageProbe.cjs');

  if (
    (process.env.VITEST && process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE !== '1') ||
    !fs.existsSync(electronBin) ||
    !fs.existsSync(probeScript)
  ) {
    return runStaticFallback(opts);
  }

  const specFile = path.join(
    os.tmpdir(),
    `frankenstein-probe-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.json`,
  );
  fs.writeFileSync(
    specFile,
    JSON.stringify({
      workspacePath: path.resolve(opts.workspacePath),
      entryPath: opts.entryPath || 'index.html',
      viewportWidth: opts.viewportWidth ?? 1280,
      viewportHeight: opts.viewportHeight ?? 720,
      waitMs: opts.waitMs ?? 1500,
      evalScript: opts.evalScript,
      isolatedWorld: opts.isolatedWorld,
      driveInput: opts.driveInput===true&&opts.isolatedWorld===true,
      screenshotAbsPath: opts.screenshotAbsPath,
      reviewPreview: opts.reviewPreview,
    }),
    { encoding: 'utf8', mode: 0o600, flag: 'wx' },
  );

  return new Promise<WebpageInspectResult>((resolve) => {
    const cleanEnv = Object.fromEntries(['PATH','HOME','TMPDIR','LANG','DISPLAY','WAYLAND_DISPLAY',
      'XDG_RUNTIME_DIR','SystemRoot'].map(key => [key, process.env[key]]));

    const child = spawn(electronBin, [packaged ? '--frankenstein-page-probe' : probeScript, '--', specFile], {
      cwd: packaged ? os.tmpdir() : HOST_ROOT,
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: separateProcessGroup,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (res: WebpageInspectResult) => {
      if (settled) return;
      settled = true;
      try {
        fs.unlinkSync(specFile);
      } catch {
        // Ignore cleanup failure
      }
      resolve(res);
    };

    const timeoutMs = Math.max(8000, Math.min(60000, opts.timeoutMs ?? 40000));
    let timedOut = false;
    bindChildLifetime(child, opts.signal, timeoutMs, () => { timedOut = true; });

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('close', () => {
      if (opts.signal.aborted || timedOut) {
        finish({
          ok: false, unavailable:true, mode: 'electron-webgl', entryPath: opts.entryPath || 'index.html',
          consoleErrors: [], consoleWarnings: [], notFoundPaths: [], pageErrors: [],
          loadErrors: [timedOut ? `无头浏览器检查超时（${timeoutMs}ms）` : '探测已中止'],
        });
        return;
      }
      const marker = 'PROBE_RESULT_JSON:';
      const idx = stdout.lastIndexOf(marker);
      if (idx !== -1) {
        const jsonLine = stdout.slice(idx + marker.length).trim().split('\n')[0];
        try {
          const parsed = JSON.parse(jsonLine) as Omit<WebpageInspectResult, 'mode'>;
          finish({ ...parsed, mode: 'electron-webgl' });
          return;
        } catch {
          // Fall through
        }
      }
      finish({
        ok: false, unavailable:true,
        mode: 'electron-webgl',
        entryPath: opts.entryPath || 'index.html',
        consoleErrors: [],
        consoleWarnings: [],
        notFoundPaths: [],
        loadErrors: [
          `无头浏览器未返回结构化结果：${stderr.trim().slice(0, 260) || 'unknown error'}`,
        ],
        pageErrors: [],
      });
    });

    child.on('error', () => {
      finish(runStaticFallback(opts));
    });
  });
}
