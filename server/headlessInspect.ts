import { exampleProbe } from './publicSurface';
import { replaySession } from './replayChecks';
import { isBeta } from '../src/data/beta';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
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
  /** A single host-defined local handler. Never passed to page JavaScript. */
  service?: {
    route:string;
    handle(method:'GET'|'POST',body:string,reopened:boolean,signal:AbortSignal):Promise<{status:number;body:string}>;
  };
  clearBeforeReopen?:boolean;
  /** A documented, zero-argument method, observed after actual input and capture. */
  readout?: { method: string; allowed: string[] };
  /** Host-built sequential playback. All shots in a segment share one page. */
  replayCapture?: { index: number; ratios: number[]; requireEnd?: boolean; fps?: number };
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
  loaded?:string[];
  accessibility?:{role:string;name:string;focused?:boolean;disabled?:boolean}[];
  network?:{kind:string;status?:number;blocked?:boolean;error?:string}[];
  exports?:{blocked:true;file:string;mime:string;bytes:number;preview?:string;truncated?:boolean;json?:boolean;keys?:string[]}[];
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
  readout?: unknown;
  evalError?: string | null;
  screenshotSaved?: string | null;
  reviewPreview?: true;
  moments?: import('../src/types/domain').Evidence['moments'];
  replayFrames?: Pick<WebpageInspectResult, 'image' | 'visualCheck' | 'evalResult' | 'screenshotSaved' |
    'reviewPreview' | 'screenshotTiming'>[];
  playback?: {frames: number; steps: number; ended: boolean; requestedFps: number};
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

function localElectron():string {
  // Resolve only the host's installed runtime. Its shell shim depends on a
  // global node on PATH, which GUI launchers do not supply.
  try {
    const runtime:unknown=createRequire(import.meta.url)(path.join(HOST_ROOT,'node_modules','electron'));
    return typeof runtime==='string'&&path.isAbsolute(runtime)?runtime:'';
  } catch { return '' }
}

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

// Sequential export processes every frame, even after the last screenshot.
// Keep a host ceiling for a stalled iterator. The task signal can end any
// probe earlier, and ordinary interactions keep their existing timeout.
export function inspectionTimeout(opts: Pick<WebpageInspectOptions,'timeoutMs'|'replayCapture'>) {
  const segment=opts.replayCapture;
  const fallback=segment?Math.max(60000,Math.ceil((segment.fps??3)*3000)):40000;
  return Math.max(8000,Math.min(segment?300000:60000,opts.timeoutMs??fallback));
}

export async function inspectWorkspaceWebpage(
  opts: WebpageInspectOptions,
): Promise<WebpageInspectResult> {
  const segment = opts.replayCapture;
  if (opts.readout && !(opts.driveInput && opts.isolatedWorld && opts.evalScript && opts.screenshotAbsPath))
    throw new Error('状态测量需要完整的页面操作与截图');
  const afterInput = opts.readout && {
    method: opts.readout.method,
    script: exampleProbe([{method: opts.readout.method, args: []}], opts.readout.allowed, 'readout'),
  };
  if (segment && (opts.evalScript || opts.isolatedWorld || opts.driveInput || !opts.screenshotAbsPath))
    throw new Error('回放采样需要独立页面和截图路径');
  const replay = segment && {
    iterator: replaySession(segment.ratios, segment.index, segment.requireEnd, segment.fps),
    count: segment.ratios.length,
  };
  const packaged = isBeta && !!process.versions.electron;
  const electronBin = packaged ? process.execPath : localElectron();
  const probeScript = path.join(HOST_ROOT, 'server', 'electronPageProbe.cjs');

  if (
    (process.env.VITEST && process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE !== '1') ||
    !fs.existsSync(electronBin) ||
    !fs.existsSync(probeScript)
  ) {
    return runStaticFallback(opts);
  }

  const service=opts.service&&opts.driveInput&&opts.isolatedWorld ? opts.service : undefined;
  const pipeId=randomUUID();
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
      ...(service&&{service:{route:service.route,pipeId}}),
      clearBeforeReopen:opts.clearBeforeReopen===true&&opts.driveInput===true&&opts.isolatedWorld===true,
      afterInput,
      replay,
      screenshotAbsPath: opts.screenshotAbsPath,
      reviewPreview: opts.reviewPreview,
    }),
    { encoding: 'utf8', mode: 0o600, flag: 'wx' },
  );

  return new Promise<WebpageInspectResult>((resolve) => {
    const cleanEnv = Object.fromEntries(['PATH','HOME','TMPDIR','LANG','DISPLAY','WAYLAND_DISPLAY',
      'XDG_RUNTIME_DIR','SystemRoot'].map(key => [key, process.env[key]]));

    const timeoutMs = inspectionTimeout(opts);
    const profile=fs.mkdtempSync(path.join(os.tmpdir(),'frank-probe-profile-'));
    const child = spawn(electronBin, [packaged ? '--frankenstein-page-probe' : probeScript, '--', specFile], {
      cwd: packaged ? os.tmpdir() : HOST_ROOT,
      env: { ...cleanEnv, HOME:profile, FRANKENSTEIN_PROBE_PROFILE:profile, FRANKENSTEIN_PROBE_OWNER: String(process.pid),
        FRANKENSTEIN_PROBE_LIMIT:String(timeoutMs) },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: separateProcessGroup,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (res: WebpageInspectResult) => {
      if (settled) return;
      settled = true;
      try {
        fs.rmSync(profile,{force:true,recursive:true,maxRetries:2});
        fs.unlinkSync(specFile);
      } catch {
        // Ignore cleanup failure
      }
      resolve(res);
    };

    let timedOut = false;
    bindChildLifetime(child, opts.signal, timeoutMs, () => { timedOut = true; });

    // A pipe can split a UTF-8 code point between reads.
    const stop=new AbortController();
    const lifetime=AbortSignal.any([opts.signal,stop.signal]);
    let pending=Promise.resolve();
    child.stdin.on('error',()=>stop.abort());
    if(!service){
      child.stdin.end();
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    }else{
      // The worker's parent pipe carries a bounded request, never a local
      // address, executable, response headers or a filesystem reference.
      const frames=createInterface({input:child.stdout,crlfDelay:Infinity});
      let count=0;
      frames.on('line',line=>{
        if(!line.startsWith(pipeId)){stdout+=line+'\n';return}
        if(++count>10||line.length>32768){stop.abort();child.stdin.end();return}
        pending=pending.then(async()=>{
          const {id,method,body,reopened}=JSON.parse(line.slice(pipeId.length));
          if(!Number.isSafeInteger(id)||typeof reopened!=='boolean'||typeof body!=='string'||
            Buffer.byteLength(body)>8192||(method!=='POST'&&method!=='GET')||(method==='GET'&&body))
            throw Error('Unexpected request frame');
          lifetime.throwIfAborted();
          const result=await service.handle(method,body,reopened,lifetime);
          if(!lifetime.aborted)child.stdin.write(JSON.stringify({id,...result})+'\n');
        }).catch(()=>{stop.abort();child.stdin.end()});
      });
    }
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });

    child.on('close', async (code) => {
      stop.abort();
      await pending;
      if (opts.signal.aborted || timedOut) {
        finish({
          ok: false, unavailable:true, mode: 'electron-webgl', entryPath: opts.entryPath || 'index.html',
          consoleErrors: [], consoleWarnings: [], notFoundPaths: [], pageErrors: [],
          loadErrors: [timedOut ? `无头浏览器检查超时（${timeoutMs}ms）` : '探测已中止'],
        });
        return;
      }
      const marker = 'PROBE_RESULT_JSON:';
      // Treat the result as a line. Marker text inside the observed DOM
      // is part of the JSON string and must not become a new frame.
      const frame = stdout.split('\n').reverse().find(line => line.startsWith(marker));
      if (code===0 && frame) {
        const jsonLine = frame.slice(marker.length);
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
          `无头浏览器未返回结构化结果：${stderr.trim().slice(0, 260) || ('exit '+String(code))}`,
        ],
        pageErrors: [],
      });
    });

    child.on('error', () => {
      finish(runStaticFallback(opts));
    });
  });
}
