// Offscreen Electron Chromium + WebGL verification probe for Frankenstein's inspect_webpage tool.
// Usage: env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron server/electronPageProbe.cjs -- <spec.json>

const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const http = require('node:http');
const path = require('node:path');

// This executable is an unattended, disposable process. The default
// Electron exception dialog blocks timers (including the owner watchdog)
// after the parent disappears. Never publish evidence after a fatal error.
function stopProbe(){
  if(app.isReady())app.exit(3);
  else process.exit(3);
}
process.once('uncaughtException',stopProbe);
process.once('unhandledRejection',stopProbe);
process.stdout.on('error',stopProbe);
process.stderr.on('error',stopProbe);
const profile=process.env.FRANKENSTEIN_PROBE_PROFILE;
if(profile){
  app.setPath('userData',profile);
  app.setPath('sessionData',profile);
  delete process.env.FRANKENSTEIN_PROBE_PROFILE;
}
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-webgl');

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const specPath = sep >= 0 ? argv[sep + 1] : argv[0];
if (!specPath || !fs.existsSync(specPath)) {
  console.error('PROBE_ERROR: missing spec file');
  process.exit(1);
}

// The Electron launcher may itself be a child of the workbench. A detached
// browser cannot rely on process.ppid or on a timer in the workbench after
// an interrupted run. Signal 0 only checks existence, it sends no signal.
const ownerPid = Number(process.env.FRANKENSTEIN_PROBE_OWNER);
if (Number.isSafeInteger(ownerPid) && ownerPid > 0) {
  delete process.env.FRANKENSTEIN_PROBE_OWNER;
  const started = performance.now();
  const limit=Number(process.env.FRANKENSTEIN_PROBE_LIMIT);
  delete process.env.FRANKENSTEIN_PROBE_LIMIT;
  const watchdog=Number.isSafeInteger(limit)&&limit>=8000&&limit<=300000 ? limit+5000 : 65000;
  setInterval(() => {
    // Sequential replay can take longer than ordinary interaction.
    if (performance.now() - started > watchdog) return stopProbe();
    try {
      process.kill(ownerPid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') stopProbe();
    }
  }, 750).unref();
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

const loaded = new Set();
const notFoundPaths = [];
const consoleErrors = [];
const consoleWarnings = [];
const consoleLogs = [];
const loadErrors = [];

// Browser requests stay on this origin. Only this isolated session receives
// the short-lived transport header. The host runs the handler in a separate
// sandbox and returns JSON. It never executes in this Electron process.
const service=spec.service;
const ticket=randomUUID();
let reopened=false,sequence=0;
const replies=new Map();
if(service){
  // Unlike a static page, the handler requires its parent for every
  // request. A lost IPC pipe invalidates the entire observation.
  process.stdin.on('error',stopProbe);
  const lines=require('node:readline').createInterface({input:process.stdin});
  lines.once('close',stopProbe);
  lines.once('error',stopProbe);
  lines.on('line',line=>{
    try {
      const response=JSON.parse(line);
      replies.get(response.id)?.(response);
    } catch { /* invalid frames time out */ }
  });
}
async function forward(req,res){
  const id=++sequence;
  let timer;
  try{
    if(id>10||req.headers['x-frank-session']!==ticket||!['POST','GET'].includes(req.method))
      throw Error();
    let size=0;
    const chunks=[];
    for await(const part of req){
      if((size+=part.length)>8192)throw Error();
      chunks.push(part);
    }
    const frame={id,method:req.method,body:Buffer.concat(chunks).toString('utf8'),reopened};
    const reply=new Promise((resolve,reject)=>{
      replies.set(id,resolve);
      timer=setTimeout(reject,8000);
    });
    process.stdout.write('\n'+service.pipeId+JSON.stringify(frame)+'\n');
    const {status,body}=await reply;
    res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'});
    res.end(body);
  }catch{
    res.writeHead(502);
    res.end();
  }finally{clearTimeout(timer);replies.delete(id)}
}

const server = http.createServer((req, res) => {
  try {
    if(service&&req.url===service.route){void forward(req,res);return}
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
    const asset=path.relative(workspaceRoot,target).split(path.sep).join('/');
    res.once('finish',()=>{
      if (req.method==='GET' && loaded.size<64 && asset.length<=200) loaded.add(asset);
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
async function drivePage(contents, code, recordFrame, memory, prior) {
  const evaluate = code => contents.executeJavaScriptInIsolatedWorld(990, [{code}]);
  const channel = contents.debugger;
  const attach=!channel.isAttached();
  if (attach) channel.attach('1.3');
  try {
    await channel.sendCommand('Page.enable');
    await channel.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
    await channel.sendCommand('Page.setInterceptFileChooserDialog',{enabled:true});
    if(prior)await evaluate('void (globalThis.__frankPrior='+JSON.stringify(prior)+')');
    let [width,height]=BrowserWindow.fromWebContents(contents).getContentSize();
    const inside = p => Array.isArray(p) && p.length === 2 &&
      p.every((v,i)=>Number.isFinite(v) && v >= 0 && v < (i ? height : width));
    let next=await evaluate(code);
    for (let i=0; !next.done; i++) {
      if (i >= 12) throw Error('Too many input steps');
      const {act, value, from, to, dy, holdMs, button='left', modifiers=[]}=next.value;
      if(holdMs!==undefined&&(act!=='key'||!Number.isInteger(holdMs)||holdMs<50||holdMs>2500||
        typeof value!=='string'||!/^(?:Arrow(?:Left|Right|Up|Down)| |[A-Za-z0-9])$/.test(value)))
        throw Error('Unsupported key hold');
      // The page driver supplies names only. Restrict modifiers to this
      // mouse gesture, without dispatching OS or browser keyboard shortcuts.
      const mask={Alt:1,Control:2,Meta:4,Shift:8};
      const buttons={left:1,right:2,middle:4};
      if(typeof button!=='string'||!Object.hasOwn(buttons,button)||
        !Array.isArray(modifiers)||modifiers.length>4||
        !modifiers.every(k=>typeof k==='string'&&Object.hasOwn(mask,k))||
        new Set(modifiers).size!==modifiers.length||
        ((button!=='left'||modifiers.length)&&!['click','drag'].includes(act)))
        throw Error('Unsupported pointer options');
      const mouse = (type,[x,y],pressed) => channel.sendCommand('Input.dispatchMouseEvent',{
        type,x,y,modifiers:modifiers.reduce((bits,k)=>bits|mask[k],0),
        buttons:pressed?buttons[button]:0,button:type==='mouseMoved'&&!pressed?'none':button,
        clickCount:type==='mouseMoved'?0:1,
      });
      if(act==='reopen'){
        const trace=next.value.trace;
        if(prior||!Array.isArray(trace)||trace.length>12)throw Error('Invalid reopen point');
        const fresh=await memory.reopen();
        return drivePage(fresh,code,recordFrame,memory,trace);
      }
      if(act==='resize'){
        const w=next.value.width,h=next.value.height;
        if(!Number.isInteger(w)||!Number.isInteger(h)||w<320||w>1920||h<240||h>1200)throw Error('Invalid size');
        BrowserWindow.fromWebContents(contents).setContentSize(w,h);
        width=w;height=h;
        next=await evaluate('globalThis.__frankWalk.next()');
        continue;
      }
      if (act === 'restoreExport') {
        // Only fixed-format data from this probe. Never forward the URL,
        // filenames, or the preview in place of the complete blob.
        const fixture = await memory.restore();
        next=await evaluate('globalThis.__frankWalk.next('+JSON.stringify(fixture)+')');
        continue;
      }
      if (['click','doubleClick','key'].includes(act)) memory.started=true;
      if (act==='motion') {
        if(memory.sampled)throw Error('Duplicate motion interval');
        memory.sampled=true;
        const clip=await require('./motionProbe.cjs').observeMotion(contents,next.value.box,next.value.ms);
        next=await evaluate('globalThis.__frankWalk.next('+JSON.stringify(clip)+')');
        continue;
      }
      if (act === 'capture') {
        await recordFrame(next.value.step);
      } else if (act === 'insertText' && typeof value === 'string' && value.length <= 320 && !value.includes('\0')) {
        await channel.sendCommand('Input.insertText',{text:value});
      } else if (act === 'key' && typeof value === 'string' &&
          /^(?:(?:Control|Meta)\+(?:Shift\+)?z|Control\+y)$/.test(value)) {
        const letter=value.slice(-1);
        const modifiers=(value.startsWith('Control+')?2:4) | (value.includes('Shift+')?8:0);
        const key={key:letter,code:'Key'+letter.toUpperCase(),modifiers,windowsVirtualKeyCode:letter.toUpperCase().charCodeAt(0)};
        for(const type of ['rawKeyDown','keyUp'])await channel.sendCommand('Input.dispatchKeyEvent',{type,...key});
      } else if (act === 'key' && typeof value === 'string' &&
          /^(?:Enter|Escape|Backspace|Tab|Delete|Arrow(?:Left|Right|Up|Down)| |[A-Za-z0-9])$/.test(value)) {
        const names = {Enter:13,Escape:27,Backspace:8,Tab:9,Delete:46,ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,' ':32};
        const windowsVirtualKeyCode=names[value] || value.toUpperCase().charCodeAt(0);
        const code=value === ' ' ? 'Space' : /^[a-z]$/i.test(value) ? 'Key'+value.toUpperCase() :
          /^[0-9]$/.test(value) ? 'Digit'+value : value;
        const key={key:value, code, windowsVirtualKeyCode};
        await channel.sendCommand('Input.dispatchKeyEvent',{type:'keyDown',...key,
          ...(value.length===1 ? {text:value} : value==='Enter' ? {text:'\r'} : {})});
        try {
          if(holdMs)await sleep(holdMs);
        } finally {
          await channel.sendCommand('Input.dispatchKeyEvent',{type:'keyUp',...key});
        }
      } else if (act==='wheel' && inside(from) && Number.isInteger(dy) && dy!==0 && Math.abs(dy)<=1200) {
        await mouse('mouseMoved',from,false);
        await channel.sendCommand('Input.dispatchMouseEvent',{
          type:'mouseWheel',x:from[0],y:from[1],deltaX:0,deltaY:dy,
        });
      } else if (['click','doubleClick','drag','hover'].includes(act) && inside(from) && (act!=='drag'||inside(to))) {
        await mouse('mouseMoved',from,false);
        await sleep(45);
        if (act!=='hover') {
          await mouse('mousePressed',from,true);
          if (act==='drag') for (let j=1; j<=10; j++) {
            await mouse('mouseMoved',from.map((v,k)=>v+(to[k]-v)*j/10),true);
            await sleep(22);
          }
          await mouse('mouseReleased',act==='drag'?to:from,false);
          if (act==='doubleClick') {
            for (const type of ['mousePressed','mouseReleased'])
              await channel.sendCommand('Input.dispatchMouseEvent',{
                type,x:from[0],y:from[1],button:'left',buttons:type==='mousePressed'?1:0,clickCount:2
              });
          }
        }
      } else throw Error('Unsupported input step');
      next=await evaluate('globalThis.__frankWalk.next()');
    }
    return next.value;
  } finally {
    if (attach && channel.isAttached()) channel.detach();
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

    const openWindow = () => new BrowserWindow({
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
    let win=openWindow();
    const session = win.webContents.session;
    if(service)session.webRequest.onBeforeSendHeaders((details,reply)=>{
      const headers=details.requestHeaders;
      if(details.url===allowed+service.route&&details.webContentsId===win.webContents.id)
        headers['x-frank-session']=ticket;
      reply({requestHeaders:headers});
    });
    session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    session.setPermissionCheckHandler(() => false);
    const previews = [];
    const exports = [];
    let savedText = null;
    const memory = {
      started:false,
      async restore() {
        if(previews.length)await Promise.race([Promise.all(previews),sleep(1000)]);
        return savedText;
      }
    };
    session.on('will-download', (event,item) => {
      event.preventDefault();
      if(!spec.driveInput||exports.length>=3)return;
      const record={blocked:true,file:item.getFilename().slice(0,160),mime:item.getMimeType().slice(0,120),bytes:item.getTotalBytes()};
      exports.push(record);
      // No path, redirect, page script or external address can be supplied.
      // Expired blobs stay unverified. Never allow a download to complete.
      const url=item.getURL();
      const prefix='blob:'+allowed+'/';
      if(exports.length>1||!url.startsWith(prefix)||!/^[\da-f-]{36}$/i.test(url.slice(prefix.length))||
         record.bytes<=0||record.bytes>262144||!/^application\/json\b|^text\/(?:plain|csv)\b/i.test(record.mime))return;
      const replayable=memory.started;
      previews.push((async()=>{
        const code='fetch('+JSON.stringify(url)+',{redirect:"error"}).then(r=>r.ok?r.text():null).catch(()=>null)';
        const raw=await win.webContents.executeJavaScriptInIsolatedWorld(991,[{code}]);
        if(typeof raw!=='string'||Buffer.byteLength(raw)!==record.bytes)return;
        const mime=record.mime.split(';')[0].trim().toLowerCase();
        const format=mime==='application/json'?'json':mime==='text/csv'?'csv':mime==='text/plain'?'txt':null;
        if(replayable&&format)savedText={format,value:raw};
        record.preview=raw.slice(0,1200);
        record.truncated=raw.length>1200;
        if(/^application\/json\b/i.test(record.mime)){
          try {
            const json=JSON.parse(raw);
            record.json=true;
            if(json&&typeof json==='object')record.keys=Object.keys(json).slice(0,16).map(k=>k.slice(0,60));
          } catch {record.json=false;}
        }
      })().catch(()=>{}));
    });
    const network=[];
    session.webRequest.onBeforeRequest((details, reply) => {
      const target = new URL(details.url);
      const cancel=target.origin !== allowed && !['data:', 'blob:', 'about:'].includes(target.protocol);
      if(cancel&&network.length<60)network.push({kind:details.resourceType,blocked:true});
      reply({cancel});
    });
    session.webRequest.onCompleted(details=>{
      if(network.length<60)network.push({kind:details.resourceType,status:details.statusCode});
    });
    session.webRequest.onErrorOccurred(details=>{
      if(network.length<60)network.push({kind:details.resourceType,error:String(details.error).slice(0,64)});
    });
    const exceptions=new Map();
    let channel,documents=0;
    async function loadWindow() {
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', event => event.preventDefault());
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

      // Observe the runtime before loading any document scripts. Page code
      // cannot replace the host's error collection or clear it on startup.
      // A fresh hidden window may have no renderer yet. Runtime.enable waits
      // for one. Create that context without loading the candidate.
      await win.loadURL('about:blank');
      channel=win.webContents.debugger;
      const doc=++documents;
      channel.attach('1.3');
      channel.on('message',(_event,method,params)=>{
        if (method==='Runtime.exceptionRevoked') exceptions.delete(doc+"-"+params.exceptionId);
        if (method!=='Runtime.exceptionThrown'||exceptions.size>=30) return;
        const info=params.exceptionDetails;
        const message=info.exception?.description ?? info.exception?.value ?? info.text;
        exceptions.set(doc+"-"+info.exceptionId,String(message||'Uncaught exception').slice(0,400));
      });
      await channel.sendCommand('Runtime.enable');

      await win.loadURL(`http://127.0.0.1:${port}/${entryPath}`);
      await sleep(waitMs);
    }
    memory.reopen=async()=>{
      const previous=win;
      win=openWindow();
      win.setContentSize(...previous.getContentSize());
      if(channel.isAttached())channel.detach();
      previous.destroy();
      if(spec.clearBeforeReopen===true)await session.clearStorageData({origin:allowed});
      reopened=true;
      await loadWindow();
      return win.webContents;
    };
    await loadWindow();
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

    // The isolated script can request a frame by step number only. The
    // renderer never receives file paths or a handle to the host capture.
    const recordFrame = async step => {
      const frames = result.moments ??= [];
      if (!spec.screenshotAbsPath || !Number.isInteger(step) || step < 2 || step >= 12 ||
          frames.length >= 2 || step <= (frames.at(-1)?.step ?? 0)) throw Error('Invalid capture step');
      const shot = {};
      await capture(shot, path.join(path.dirname(spec.screenshotAbsPath),randomUUID()+'.png'));
      frames.push({step, screenshot:shot.screenshotSaved, reviewPreview:shot.reviewPreview, image:shot.image});
    };
    // Determine which global names belong to the browser in a separate
    // JS world. Getters and scripts from the tested page never run there.
    const runInPage = async (script,userGesture=false) => {
      const keys = await win.webContents.executeJavaScriptInIsolatedWorld(992,[{
        code: '(() => {const keys=new Set(); for(let o=window;o;o=Object.getPrototypeOf(o)) ' +
          'for(const key of Object.getOwnPropertyNames(o)) keys.add(key);return [...keys]})()'
      }]);
      return win.webContents.executeJavaScript('(async (hostBrowserKeys) => { ' + script + ' })(' + JSON.stringify(keys) + ')', userGesture);
    };
    if (spec.evalScript && typeof spec.evalScript === 'string') {
      try {
        const code = '(async () => { '+spec.evalScript+' })()';
        const evalPromise = spec.driveInput && spec.isolatedWorld ? drivePage(win.webContents,code,recordFrame,memory)
          : spec.isolatedWorld
          ? win.webContents.executeJavaScriptInIsolatedWorld(990, [{ code }], true)
          : runInPage(spec.evalScript,true);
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
    async function capture(shot, filename) {
      const nativeImage = await win.webContents.capturePage();
      shot.screenshotTiming = shot.evalError ? 'after-eval-error'
        : spec.evalScript || spec.replay ? 'after-eval' : 'after-load';
      shot.visualCheck = sampleBitmapDiversity(nativeImage);

      if (filename) {
        fs.mkdirSync(path.dirname(filename), { recursive: true });
        const png = nativeImage.toPNG();
        shot.image = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
        fs.writeFileSync(filename, png);
        shot.screenshotSaved = filename;
        // Optional review copy only in the host's private evidence directory.
        // The original PNG remains authoritative at the measured resolution.
        if (spec.reviewPreview && (png.length > 524288 || Math.max(shot.image.width, shot.image.height) > 4096)) {
          const size = nativeImage.getSize();
          const scale = Math.min(1, 1600 / Math.max(size.width, size.height));
          const preview = scale < 1 ? nativeImage.resize({width: Math.round(size.width * scale),
            height: Math.round(size.height * scale), quality: 'best'}) : nativeImage;
          const bytes = preview.toJPEG(90);
          if (bytes.length && (bytes.length < png.length || scale < 1)) {
            fs.writeFileSync(filename + '.review.jpg', bytes, {flag:'wx', mode:0o600});
            shot.reviewPreview = true;
          }
        }
      }
    }

    if (spec.replay) {
      // A CDP handle keeps the iterator out of window and the capture
      // destinations out of the page. Only the host chooses file paths.
      result.replayFrames = [];
      try {
        const unwrap = ({result, exceptionDetails}) => {
          if (exceptionDetails) throw Error(exceptionDetails.exception?.description ||
            exceptionDetails.exception?.value || exceptionDetails.text);
          return result;
        };
        const handle = unwrap(await channel.sendCommand('Runtime.evaluate', {
          expression: spec.replay.iterator, returnByValue: false,
        }));
        if (!handle?.objectId) throw Error('无法启动回放');
        const next = async () => unwrap(await channel.sendCommand('Runtime.callFunctionOn', {
          objectId: handle.objectId, functionDeclaration: 'function(){return this.next()}',
          awaitPromise: true, returnByValue: true,
        })).value;
        for (let i = 0; i < spec.replay.count; i++) {
          const sample = await next();
          if (sample?.done !== false) throw Error('回放提前结束');
          await sleep(40);
          const shot = {evalResult: sample.value};
          await capture(shot, i ? path.join(path.dirname(spec.screenshotAbsPath), randomUUID() + '.png')
            : spec.screenshotAbsPath);
          result.replayFrames.push(shot);
        }
        const tail = await next();
        if (tail?.done !== true) throw Error('回放未正常结束');
        result.playback = tail.value;
        await sleep(40);
      } catch (err) {
        result.evalError = String(err).slice(0, 600);
      }
    } else {
      await capture(result, spec.screenshotAbsPath);
      // Only observe the app after the isolated input trace and screenshot
      // have been collected. Reading app state cannot certify the UI check.
      if (spec.driveInput && spec.isolatedWorld && spec.afterInput && result.evalResult?.complete) {
        const {method, script} = spec.afterInput;
        try {
          const rows = await Promise.race([
            runInPage(script),
            sleep(3000).then(() => { throw Error('state read timed out'); }),
          ]);
          if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.method !== method ||
              typeof rows[0].ok !== 'boolean' || JSON.stringify(rows[0]).length > 4000)
            throw Error('invalid state reading');
          result.readout = rows[0];
        } catch (error) {
          result.readout = {method, ok:false, error:String(error).slice(0,240)};
        }
      }
    }
    if(previews.length)await Promise.race([Promise.all(previews),sleep(1000)]);
    if(exports.length)result.exports=exports;
    result.loaded=[...loaded];
    if(network.length)result.network=network;
    if(spec.isolatedWorld)try{
      const tree=await channel.sendCommand('Accessibility.getFullAXTree',{depth:12});
      const roles=new Set(['button','link','textbox','heading','checkbox','radio','tab','combobox','slider','switch','dialog','menuitem','alert','status']);
      result.accessibility=tree.nodes.filter(n=>!n.ignored&&roles.has(n.role?.value)).slice(0,64).map(n=>({
        role:n.role.value,name:String(n.name?.value??'').slice(0,100),
        focused:n.properties?.find(p=>p.name==='focused')?.value?.value||undefined,
        disabled:n.properties?.find(p=>p.name==='disabled')?.value?.value||undefined,
      }));
    }catch{ /* Accessibility can be unavailable in an older runtime. */ }
    result.pageErrors = [...exceptions.values()];
    if (channel.isAttached()) channel.detach();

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
    // Give the pipe time to flush large observations before shutting down.
    process.stdout.write('\nPROBE_RESULT_JSON:' + JSON.stringify(result) + '\n', () => app.quit());
  }
});
