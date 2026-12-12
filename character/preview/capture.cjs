// 无头渲染：Electron 打开预览页，按 JSON 规格导出联系表或逐帧 PNG。
// 用法：env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron --no-sandbox character/preview/capture.cjs -- spec.json
//
// spec.json:
//   { "kind": "sheet", "out": "/tmp/sheet.png", "views": [...], "cellW": 640, "cellH": 800, "cols": 3 }
//   { "kind": "frames", "outDir": "/tmp/frames", "spec": { width, height, fps, duration, steps } }

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

app.commandLine.appendSwitch('ignore-gpu-blocklist');

const root = path.resolve(__dirname, '..', '..');
const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const specPath = sep >= 0 ? argv[sep + 1] : argv[0];
if (!specPath) {
  console.error('缺少规格文件');
  process.exit(1);
}
const job = JSON.parse(fs.readFileSync(specPath, 'utf8'));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  const file = path.join(root, urlPath);
  if (!file.startsWith(root)) {
    res.writeHead(403);
    res.end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const savePng = (file, dataUrl) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
};

app.whenReady().then(async () => {
  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    });
    win.webContents.on('console-message', (...args) => {
      // 兼容两种签名：(event, level, message, line, source) 与 (details)
      if (args.length >= 3 && typeof args[1] === 'number') {
        console.error(`[page:${args[1]}]`, args[2]);
      } else {
        const d = args[args.length - 1];
        console.error('[page]', d?.message ?? JSON.stringify(d));
      }
    });
    const pr = job.pr ?? 2;
    const modelParam = job.model ? `&model=${encodeURIComponent(job.model)}` : '';
    await win.loadURL(`http://127.0.0.1:${port}/character/preview/preview.html?capture=1&pr=${pr}${modelParam}`);
    let ready = false;
    for (let i = 0; i < 300 && !ready; i++) {
      ready = await win.webContents.executeJavaScript('window.__ready === true');
      if (!ready) await sleep(100);
    }
    if (!ready) throw new Error('预览页未就绪');

    if (job.kind === 'eval') {
      const value = await win.webContents.executeJavaScript(job.code);
      console.log(JSON.stringify(value, null, 2));
    } else if (job.kind === 'sheet') {
      const dataUrl = await win.webContents.executeJavaScript(
        `window.__preview.sheet(${JSON.stringify(job.views)}, ${job.cellW ?? 640}, ${job.cellH ?? 800}, ${job.cols ?? 3})`,
      );
      savePng(job.out, dataUrl);
      console.log(`sheet → ${job.out}`);
    } else if (job.kind === 'frames') {
      const total = await win.webContents.executeJavaScript(
        `window.__preview.framesBegin(${JSON.stringify(job.spec)})`,
      );
      fs.mkdirSync(job.outDir, { recursive: true });
      const batch = job.batch ?? 12;
      let done = 0;
      const t0 = Date.now();
      while (done < total) {
        const urls = await win.webContents.executeJavaScript(`window.__preview.framesNext(${batch})`);
        if (!urls.length) break;
        urls.forEach((u, i) => savePng(path.join(job.outDir, `f_${String(done + i).padStart(5, '0')}.png`), u));
        done += urls.length;
      }
      console.log(`frames → ${job.outDir} (${done}/${total}, ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    } else {
      throw new Error(`未知任务 ${job.kind}`);
    }
  } catch (err) {
    console.error('capture failed:', err);
    process.exitCode = 1;
  } finally {
    app.quit();
  }
});
