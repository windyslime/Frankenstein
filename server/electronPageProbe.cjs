// Offscreen Electron Chromium + WebGL verification probe for Frankenstein's inspect_webpage tool.
// Usage: env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron server/electronPageProbe.cjs -- <spec.json>

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-webgl');

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const specPath = sep >= 0 ? argv[sep + 1] : argv[0];
if (!specPath || !fs.existsSync(specPath)) {
  console.error('PROBE_ERROR: missing spec file');
  process.exit(1);
}

const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
const workspaceRoot = fs.realpathSync(spec.workspacePath);
const entryPath = (spec.entryPath || 'index.html').replace(/^\/+/, '');
const viewportWidth = Math.max(320, Math.min(3840, Number(spec.viewportWidth) || 1280));
const viewportHeight = Math.max(240, Math.min(2160, Number(spec.viewportHeight) || 720));
const waitMs = Math.max(200, Math.min(10000, Number(spec.waitMs) || 1500));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const notFoundPaths = [];
const consoleErrors = [];
const consoleWarnings = [];
const consoleLogs = [];
const loadErrors = [];

const server = http.createServer((req, res) => {
  try {
    const rawUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const decoded = decodeURIComponent(rawUrl.pathname).replace(/^\/+/, '') || 'index.html';
    const full = path.resolve(workspaceRoot, decoded);
    if ((full !== workspaceRoot && !full.startsWith(workspaceRoot + path.sep)) ||
        decoded.split('/').some(p => /^(\.git|\.env(?:\..*)?|secrets\.json|\.ssh|\.frankenstein)$/i.test(p))) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    let target = full;
    if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
      target = path.join(target, 'index.html');
    }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      notFoundPaths.push(`/${decoded}`);
      res.writeHead(404);
      res.end('not found');
      return;
    }
    if (!fs.realpathSync(target).startsWith(workspaceRoot + path.sep)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    const ext = path.extname(target).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    fs.createReadStream(target).pipe(res);
  } catch (err) {
    res.writeHead(500);
    res.end(String(err));
  }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sampleBitmapDiversity(nativeImage) {
  const size = nativeImage.getSize();
  const bitmap = nativeImage.toBitmap();
  if (!size.width || !size.height || !bitmap.length) {
    return { width: size.width, height: size.height, uniqueColorsSampled: 0, nonBlank: false };
  }
  const colors = new Set();
  // Capture sparse controls in the header too. A coarse grid can sample
  // only the background on wide viewports with a single line of text.
  const cols = Math.min(size.width, 128);
  const rows = Math.min(size.height, 128);
  for (let r = 0; r < rows; r += 1) {
    const y = Math.min(size.height - 1, Math.floor(((r + 0.5) / rows) * size.height));
    for (let c = 0; c < cols; c += 1) {
      const x = Math.min(size.width - 1, Math.floor(((c + 0.5) / cols) * size.width));
      const idx = (y * size.width + x) * 4;
      if (idx + 2 < bitmap.length) {
        const b = bitmap[idx] >> 4;
        const g = bitmap[idx + 1] >> 4;
        const red = bitmap[idx + 2] >> 4;
        colors.add(`${red},${g},${b}`);
      }
    }
  }
  // A sparse page (a single heading, for example) can fall between grid
  // points. Confirm a suspected blank frame against the actual pixels.
  if (colors.size < 4) {
    for (let i = 0; i + 2 < bitmap.length && colors.size < 4; i += 4) {
      colors.add((bitmap[i + 2] >> 4) + ',' + (bitmap[i + 1] >> 4) + ',' + (bitmap[i] >> 4));
    }
  }
  return {
    width: size.width,
    height: size.height,
    uniqueColorsSampled: colors.size,
    nonBlank: colors.size >= 4,
  };
}

// Only the isolated host script can yield actions. The hidden page never
// receives a bridge, a debugging endpoint or access to the user's desktop.
async function drivePage(contents, code) {
  const evaluate = code => contents.executeJavaScriptInIsolatedWorld(990, [{code}]);
  const channel = contents.debugger;
  channel.attach('1.3');
  try {
    await channel.sendCommand('Page.enable');
    await channel.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
    await channel.sendCommand('Page.setInterceptFileChooserDialog',{enabled:true});
    const inside = p => Array.isArray(p) && p.length === 2 &&
      p.every((v,i)=>Number.isFinite(v) && v >= 0 && v < (i ? viewportHeight : viewportWidth));
    const mouse = (type,[x,y],pressed) => channel.sendCommand('Input.dispatchMouseEvent',{
      type, x, y, buttons: pressed ? 1 : 0, button: type === 'mouseMoved' && !pressed ? 'none' : 'left',
      clickCount: type === 'mouseMoved' ? 0 : 1,
    });
    let next=await evaluate(code);
    for (let i=0; !next.done; i++) {
      if (i >= 12) throw Error('Too many input steps');
      const {act, value, from, to}=next.value;
      if (act === 'key' && typeof value === 'string' &&
          /^(?:Enter|Escape|Backspace|Tab|Delete|Arrow(?:Left|Right|Up|Down)| |[A-Za-z0-9])$/.test(value)) {
        const names = {Enter:13,Escape:27,Backspace:8,Tab:9,Delete:46,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,' ':32};
        const windowsVirtualKeyCode=names[value] || value.toUpperCase().charCodeAt(0);
        const code=value === ' ' ? 'Space' : /^[a-z]$/i.test(value) ? 'Key'+value.toUpperCase() :
          /^[0-9]$/.test(value) ? 'Digit'+value : value;
        const key={key:value, code, windowsVirtualKeyCode};
        await channel.sendCommand('Input.dispatchKeyEvent',{type:'keyDown',...key,
          ...(value.length===1 ? {text:value} : value==='Enter' ? {text:'\r'} : {})});
        await channel.sendCommand('Input.dispatchKeyEvent',{type:'keyUp',...key});
      } else if (['click','drag','hover'].includes(act) && inside(from) && (act!=='drag'||inside(to))) {
        await mouse('mouseMoved',from,false);
        await sleep(45);
        if (act!=='hover') {
          await mouse('mousePressed',from,true);
          if (act==='drag') for (let j=1; j<=10; j++) {
            await mouse('mouseMoved',from.map((v,k)=>v+(to[k]-v)*j/10),true);
            await sleep(22);
          }
          await mouse('mouseReleased',act==='drag'?to:from,false);
        }
      } else throw Error('Unsupported input step');
      next=await evaluate('globalThis.__frankWalk.next()');
    }
    return next.value;
  } finally {
    if (channel.isAttached()) channel.detach();
  }
}

app.whenReady().then(async () => {
  let result = {
    ok: false,
    entryPath,
    consoleErrors,
    consoleWarnings,
    consoleLogs,
    notFoundPaths,
    loadErrors,
    pageErrors: [],
    canvasInfo: null,
    visualCheck: null,
    evalResult: null,
    evalError: null,
    screenshotSaved: null,
    screenshotTiming: null,
  };

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const win = new BrowserWindow({
      show: false,
      width: viewportWidth,
      height: viewportHeight,
      useContentSize: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        partition: 'probe-' + process.pid,
        backgroundThrottling: false,
      },
    });

    const allowed = 'http://127.0.0.1:' + port;
    const session = win.webContents.session;
    session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    session.setPermissionCheckHandler(() => false);
    session.on('will-download', event => event.preventDefault());
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    session.webRequest.onBeforeRequest((details, reply) => {
      const target = new URL(details.url);
      reply({ cancel: target.origin !== allowed && !['data:', 'blob:', 'about:'].includes(target.protocol) });
    });
    win.webContents.on('console-message', (...args) => {
      let level = 0;
      let message = '';
      if (args.length >= 3 && typeof args[1] === 'number') {
        level = args[1];
        message = String(args[2] || '');
      } else {
        const d = args[args.length - 1] || {};
        level = d.level === 'error' ? 3 : d.level === 'warning' ? 2 : 0;
        message = String(d.message || '');
      }
      if (level >= 3) {
        if (consoleErrors.length < 30) consoleErrors.push(message.slice(0, 400));
      } else if (level === 2) {
        if (consoleWarnings.length < 20) consoleWarnings.push(message.slice(0, 300));
      } else if (consoleLogs.length < 20) {
        consoleLogs.push(message.slice(0, 200));
      }
    });

    win.webContents.on('did-fail-load', (_ev, code, desc, url) => {
      loadErrors.push(`code=${code} ${desc} (${url})`);
    });

    win.webContents.on('dom-ready', () => {
      void win.webContents
        .executeJavaScript(
          `window.__probeErrors = window.__probeErrors || [];
           window.addEventListener('error', (e) => window.__probeErrors.push(e.message || String(e.error || 'error')));
           window.addEventListener('unhandledrejection', (e) => window.__probeErrors.push(String(e.reason || 'unhandledrejection')));`,
        )
        .catch(() => {});
    });

    await win.loadURL(`http://127.0.0.1:${port}/${entryPath}`);
    await sleep(waitMs);

    result.canvasInfo = await win.webContents.executeJavaScript(`(() => {
      const canvases = Array.from(document.querySelectorAll('canvas'));
      const c = canvases[0];
      return {
        title: document.title,
        canvasCount: canvases.length,
        width: c ? c.width : 0,
        height: c ? c.height : 0,
        hasVideoExport: Boolean(window.videoExport),
        videoExportRuns: window.videoExport?.runs ?? null,
        bodyTextLen: (document.body?.innerText || '').trim().length,
      };
    })()`);

    if (spec.evalScript && typeof spec.evalScript === 'string') {
      try {
        const code = '(async () => { '+spec.evalScript+' })()';
        const evalPromise = spec.driveInput && spec.isolatedWorld ? drivePage(win.webContents,code)
          : spec.isolatedWorld
          ? win.webContents.executeJavaScriptInIsolatedWorld(990, [{ code }], true)
          : win.webContents.executeJavaScript(code, true);
        const timeoutPromise = new Promise((_, reject) =>
          setTimeout(() => reject(new Error('evalScript timed out after 20s')), 20000),
        );
        result.evalResult = await Promise.race([evalPromise, timeoutPromise]);
      } catch (err) {
        result.evalError = err instanceof Error ? err.message : String(err);
      }
      await sleep(40);
    }

    result.viewport = await win.webContents.executeJavaScriptInIsolatedWorld(990, [{
      code: '({width:window.innerWidth,height:window.innerHeight})',
    }]);
    const nativeImage = await win.webContents.capturePage();
    result.screenshotTiming = result.evalError ? 'after-eval-error'
      : spec.evalScript ? 'after-eval' : 'after-load';
    result.visualCheck = sampleBitmapDiversity(nativeImage);

    if (spec.screenshotAbsPath) {
      fs.mkdirSync(path.dirname(spec.screenshotAbsPath), { recursive: true });
      const png = nativeImage.toPNG();
      result.image = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
      fs.writeFileSync(spec.screenshotAbsPath, png);
      result.screenshotSaved = spec.screenshotAbsPath;
      // Optional review copy only in the host's private evidence directory.
      // The original PNG remains authoritative at the measured resolution.
      if (spec.reviewPreview && (png.length > 524288 || Math.max(result.image.width, result.image.height) > 4096)) {
        const size = nativeImage.getSize();
        const scale = Math.min(1, 1600 / Math.max(size.width, size.height));
        const preview = scale < 1 ? nativeImage.resize({width: Math.round(size.width * scale),
          height: Math.round(size.height * scale), quality: 'best'}) : nativeImage;
        const bytes = preview.toJPEG(90);
        if (bytes.length && (bytes.length < png.length || scale < 1)) {
          fs.writeFileSync(spec.screenshotAbsPath + '.review.jpg', bytes, {flag:'wx', mode:0o600});
          result.reviewPreview = true;
        }
      }
    }

    result.pageErrors = await win.webContents
      .executeJavaScript('window.__probeErrors || []')
      .catch(() => []);

    result.ok =
      loadErrors.length === 0 &&
      consoleErrors.length === 0 &&
      result.pageErrors.length === 0 &&
      notFoundPaths.length === 0 &&
      !result.evalError;
  } catch (err) {
    loadErrors.push(err instanceof Error ? err.message : String(err));
  } finally {
    server.close();
    console.log(`PROBE_RESULT_JSON:${JSON.stringify(result)}`);
    app.quit();
  }
});
