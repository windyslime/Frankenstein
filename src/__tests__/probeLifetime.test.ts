// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { expect, it } from 'vitest';

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'stops an isolated browser when its workbench exits during navigation',
  async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-browser-owner-'));
    const owner = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    const ownerExit = once(owner, 'exit');
    const electron = createRequire(import.meta.url)('electron') as string;
    const file = path.join(dir, 'spec.json');
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><body>Waiting</body></html>');
    fs.writeFileSync(file, JSON.stringify({ workspacePath: dir, waitMs: 10000 }));
    const child = spawn(electron, [path.resolve('server/electronPageProbe.cjs'), '--', file], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 7800,
      env: {
        HOME: dir,
        PATH: process.env.PATH,
        TMPDIR: os.tmpdir(),
        LANG: process.env.LANG,
        SystemRoot: process.env.SystemRoot,
        DISPLAY: process.env.DISPLAY,
        WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        FRANKENSTEIN_PROBE_OWNER: String(owner.pid),
      },
    });
    const stopped = once(child, 'close');
    let output = '';
    child.stdout.on('data', (x) => (output += x));
    child.stderr.resume();
    try {
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(child.exitCode).toBeNull();
      owner.stdin.end();
      await ownerExit;
      const [code] = await stopped;
      expect(code).toBe(3);
      expect(output).not.toMatch(/PROBE_RESULT_JSON/);
    } finally {
      if (owner.exitCode === null) owner.kill();
      if (child.exitCode === null) child.kill();
      await Promise.allSettled([stopped, ownerExit]);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  },
  14000,
);

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1').each(['pipe','directory'])(
  'exits without a modal or a success receipt on lost %s',async fault=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'frank-probe-loss-'));
    const file=path.join(dir,'spec.json');
    fs.writeFileSync(path.join(dir,'index.html'),'<html><body>Pending</body></html>');
    fs.writeFileSync(file,JSON.stringify({workspacePath:fault==='pipe'?dir:path.join(dir,'gone'),
      waitMs:10000,service:{pipeId:'fixture',route:'/api/save'}}));
    const child=spawn(createRequire(import.meta.url)('electron'),[path.resolve('server/electronPageProbe.cjs'),'--',file],{
      stdio:['pipe','pipe','pipe'],timeout:5500,killSignal:'SIGKILL',
      env:{HOME:dir,LANG:process.env.LANG,TMPDIR:os.tmpdir(),PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,
        DISPLAY:process.env.DISPLAY,WAYLAND_DISPLAY:process.env.WAYLAND_DISPLAY,XDG_RUNTIME_DIR:process.env.XDG_RUNTIME_DIR,
        FRANKENSTEIN_PROBE_PROFILE:dir,FRANKENSTEIN_PROBE_OWNER:String(process.pid)}});
    const stopped=once(child,'close');
    let text='';
    child.stdout.on('data',b=>text+=b);
    child.stderr.resume();
    child.stdin.on('error',()=>{});
    if(fault==='pipe')child.stdin.end();
    try{
      expect(await stopped).toEqual([3,null]);
      expect(text).not.toContain('PROBE_RESULT_JSON');
    }finally{
      if(child.exitCode===null&&!child.signalCode)child.kill('SIGKILL');
      await Promise.allSettled([stopped]);
      fs.rmSync(dir,{force:true,recursive:true,maxRetries:2});
    }
  },12000,
);
