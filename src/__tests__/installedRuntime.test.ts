// @vitest-environment node
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {expect,it} from 'vitest';

it.runIf(process.platform==='darwin'&&process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE==='1')(
  'checks installed primitives offline without opening the configured task database',async()=>{
    const home=fs.mkdtempSync(path.join(os.tmpdir(),'frank-install-check-'));
    const dir=path.join(home,'no-database');
    try{
      const {stdout}=await promisify(execFile)(process.execPath,['--import','tsx','bin/frankenstein.ts','doctor'],{
        env:{HOME:home,PATH:'/usr/bin:/bin',TMPDIR:home,FRANKENSTEIN_DATA_DIR:dir,
          FRANKENSTEIN_DISABLE_KEYCHAIN:'1',LANG:'en_US.UTF-8'},timeout:35000,
      });
      expect(stdout).not.toMatch(/Users\/|KEYCHAIN|ENV:\/\/|private-value/);
      expect(JSON.parse(stdout)).toMatchObject({scope:'offline',complete:true,checks:{
        node:'passed',skill:'passed',mcp:'passed',motion:'passed',browser:'passed',storage:'passed'
      }});
      expect(fs.existsSync(dir)).toBe(false);
      expect(fs.readdirSync(home).filter(s=>s.startsWith('frank-'))).toEqual([]);
    }finally{fs.rmSync(home,{recursive:true,force:true})}
  },45000,
);

it('reads local billing conditions before setup without creating a database, querying a model or exposing paths',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'frank-rate-status-'));
  const dir=path.join(home,'absent');
  try{
    const {stdout}=await promisify(execFile)(process.execPath,['--import','tsx','bin/frankenstein.ts','channel','status'],{
      env:{HOME:home,PATH:process.env.PATH,TMPDIR:home,FRANKENSTEIN_DATA_DIR:dir,FRANKENSTEIN_DISABLE_KEYCHAIN:'1'},
      timeout:15000});
    expect(stdout).not.toMatch(/Users\/|KEYCHAIN|ENV:\/\/|private-value/);
    expect(JSON.parse(stdout)).toMatchObject({scope:'local-billing',eligible:false,reason:'rate',requests:0});
    expect(fs.existsSync(dir)).toBe(false);
  }finally{fs.rmSync(home,{recursive:true,force:true})}
},18000);
