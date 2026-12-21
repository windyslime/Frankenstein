// Exercise the actual installed bytes with a fresh user profile and no credentials.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

export async function checkMac(file) {
  const exe=fs.realpathSync(file);
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'frank-installed-')));
  const profile=path.join(home,'Desktop');
  const data=path.join(home,'CLI');
  const env={HOME:home,TMPDIR:home,PATH:'/usr/bin:/bin',LANG:'en_US.UTF-8',
    FRANKENSTEIN_DATA_DIR:data,FRANKENSTEIN_DISABLE_KEYCHAIN:'1'};
  const options={env,cwd:home,timeout:45000,killSignal:'SIGKILL',encoding:'utf8',stdio:['ignore','pipe','pipe']};
  const cli=(...args)=>execFileSync(exe,['--frankenstein-cli',...args],options);
  try {
    const health=JSON.parse(cli('doctor'));
    assert.equal(health.scope,'offline');
    assert.equal(health.complete,true,JSON.stringify(health));
    assert.ok(health.electron);
    assert.ok(!fs.existsSync(data));
    assert.match(cli('--help'),/task steer/);
    assert.equal(cli('model','list').trim(),'');
    assert.ok(fs.existsSync(path.join(data,'frankenstein.db')));
    const log=path.join(profile,'Diagnostics','current.jsonl');
    const desktop=spawn(exe,['--user-data-dir='+profile,'--disable-background-networking'],{
      env,cwd:home,stdio:'ignore',
    });
    const closed=once(desktop,'close');
    let events=[];
    try {
      const deadline=Date.now()+25000;
      while(Date.now()<deadline&&desktop.exitCode===null){
        await delay(200);
        if(!fs.existsSync(log))continue;
        const lines=fs.readFileSync(log,'utf8').split('\n');
        events=lines.slice(0,-1).map(line=>JSON.parse(line));
        if(events.some(e=>e.event==='request'&&e.route==='bootstrap'&&e.status===200))break;
      }
      assert.ok(events.some(e=>e.event==='ready'));
      assert.ok(events.some(e=>e.event==='request'&&e.route==='bootstrap'&&e.status===200));
      assert.ok(!events.some(e=>e.event.endsWith('-error')));
      assert.ok(fs.existsSync(path.join(profile,'Engine','frankenstein.db')));
      // The installed CLI must be able to inspect this running desktop
      // without reading the separate source CLI database or its secrets.
      const desk=(...args)=>cli('--desktop','--user-data-dir='+profile,...args);
      assert.ok(desk('init').includes(path.join(profile,'Engine')));
      desk('provider','add','Desktop-fixture','http://127.0.0.1:9/v1','--workbuddy');
      assert.match(desk('provider','list'),/Desktop-fixture.*未配密钥/);
      assert.doesNotMatch(cli('provider','list'),/Desktop-fixture/);
      assert.equal(desk('task','list').trim(),'');
    } finally {
      desktop.kill('SIGTERM');
      const kill=setTimeout(()=>desktop.kill('SIGKILL'),3000);
      await closed;
      clearTimeout(kill);
    }
    return {health,cli:'empty-catalog',desktop:'ready',sharedProfile:true,bootstrap:200};
  } finally {fs.rmSync(home,{recursive:true,force:true,maxRetries:4})}
}

if(process.argv[1]&&fs.existsSync(process.argv[1])&&fileURLToPath(import.meta.url)===fs.realpathSync(process.argv[1])){
  if(!process.argv[2]||process.platform!=='darwin')throw Error('Pass the installed macOS executable path');
  console.log(JSON.stringify(await checkMac(process.argv[2])));
}
