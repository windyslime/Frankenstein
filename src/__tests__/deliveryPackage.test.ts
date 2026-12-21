// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { beforeEach,afterEach,it,expect } from 'vitest';
import { Snapshots,workspaceRevision } from '../../server/snapshots';
import { preparePackage,packageCheck,checkPackage } from '../../server/deliveryPackage';
import { isolatedCheck } from '../../server/agentChecks';
import type { ToolExecutionContext } from '../../server/tools';

let root:string,pool:Snapshots;
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'clean-package-'));
  fs.writeFileSync(path.join(root,'local.js'),'module.exports = 4;');
  fs.writeFileSync(path.join(root,'.env'),'NEVER_READ=private');
  fs.mkdirSync(path.join(root,'node_modules','local'),{recursive:true});
  fs.writeFileSync(path.join(root,'node_modules','local','index.js'),'module.exports = 6');
  pool=new Snapshots(root);
});
afterEach(()=>{pool.close();fs.rmSync(root,{recursive:true,force:true});});
const write=(dir:string,file:string,data:string)=>fs.writeFileSync(path.join(dir,file),data);

it('rebuilds a new delivery from its patch plus declared resources and catches a broken local resource before publishing',()=>{
  const dir=pool.fork();
  write(dir,'index.html','<script src="local.js"></script><img src="./mark.svg">');
  const release=preparePackage(pool,dir,['index.html']);
  expect(fs.readdirSync(release.dir)).toEqual(['index.html']);
  expect(release.issues.join(' ')).toMatch(/local.js.*mark.svg/);
  expect(packageCheck(release,[],'bare').ok).toBe(false);
  write(dir,'mark.svg','<svg/>');
  const corrected=preparePackage(pool,dir,['index.html','local.js','mark.svg']);
  expect(corrected.issues).toEqual([]);
  expect(corrected.manifest.tree).toBe(workspaceRevision(corrected.dir));
  const check=packageCheck(corrected,[],'bare');
  expect(check.ok).toBe(true);
  expect(checkPackage(check,workspaceRevision(dir))).toBe(true);
  expect(checkPackage(check,workspaceRevision(release.dir))).toBe(false);
  write(corrected.dir,'mark.svg','changed after validation');
  expect(()=>packageCheck(corrected,[],'bare')).toThrow(/变更/);
  expect(fs.existsSync(path.join(root,'index.html'))).toBe(false);
});

it.runIf(process.platform==='darwin')('actually exposes a workstation-only dependency, then runs the repaired package without the host environment',async()=>{
  const dir=pool.fork();
  const ctx={workspacePath:root,roleTitle:'检查',modelName:'local',activeTier:'turbo',rules:[],mode:'frankenstein',
    taskApprovedResources:new Set(),signal:new AbortController().signal,vault:{redact:(s:string)=>s},
    touchedFiles:new Set(),requestPermission:async()=>false} as unknown as ToolExecutionContext;
  write(dir,'run.test.js','require("node:assert/strict").equal(require("local"),6)');
  const dev=await isolatedCheck('node --test',pool.fork(dir),ctx);
  expect(dev.status,dev.outputForModel).toBe('done');
  const release=preparePackage(pool,dir);
  const cold={...ctx,cleanPackage:true};
  const broken=await isolatedCheck('node --test',pool.fork(release.dir),cold);
  expect(broken.status).toBe('error');
  expect(broken.outputForModel).toMatch(/Cannot find module/);
  write(dir,'run.test.js','const a=require("node:assert/strict");a.equal(require("./local"),4);a.equal(process.env.HOME,process.cwd());a(!require("node:fs").existsSync(".env"));a.equal(process.env.FRANKENSTEIN_DATA_DIR,undefined)');
  const fixed=preparePackage(pool,dir);
  const verified=await isolatedCheck('node --test',pool.fork(fixed.dir),cold);
  expect(verified.status,verified.outputForModel).toBe('done');
  expect(fixed.manifest.tree).not.toBe(release.manifest.tree);
  expect(fs.readdirSync(root).sort()).toEqual(['.env','local.js','node_modules']);
});

it('does not leak machine paths into evidence, ignores baseline text and rejects omitted modified files',()=>{
  const dir=pool.fork();
  write(dir,'client.js','fetch("http://localhost:5173/asset");const file="/tmp/private-root/key.txt"');
  expect(()=>preparePackage(pool,dir,['local.js'])).toThrow(/范围/);
  const prepared=preparePackage(pool,dir);
  expect(prepared.issues.length).toBeGreaterThan(0);
  expect(JSON.stringify(packageCheck(prepared,[],'env'))).not.toContain('private-root');
});

it.runIf(process.platform==='darwin')('installs a locked vendored package offline in a disposable tree with lifecycle scripts disabled',async()=>{
  const {execFileSync}=await import('node:child_process');
  const {createHash}=await import('node:crypto');
  const dir=pool.fork();
  fs.mkdirSync(path.join(root,'package'));
  write(root,'package/package.json',JSON.stringify({name:'fixture-unit',version:'1.0.0',main:'index.js',
    scripts:{postinstall:'node -e "process.exit(13)"'}}));
  write(root,'package/index.js','module.exports=35');
  execFileSync('/usr/bin/tar',['czf',path.join(dir,'unit.tgz'),'package'],{cwd:root,env:{COPYFILE_DISABLE:'1'}});
  const integrity='sha512-'+createHash('sha512').update(fs.readFileSync(path.join(dir,'unit.tgz'))).digest('base64');
  const pkg={name:'verify',version:'1.0.0',dependencies:{'fixture-unit':'file:unit.tgz'}};
  write(dir,'package.json',JSON.stringify(pkg));
  write(dir,'package-lock.json',JSON.stringify({...pkg,lockfileVersion:3,packages:{'':pkg,
    'node_modules/fixture-unit':{version:'1.0.0',resolved:'file:unit.tgz',integrity}}}));
  write(dir,'run.test.js','require("node:assert/strict").equal(require("fixture-unit"),35)');
  const release=preparePackage(pool,dir);
  const ctx={workspacePath:root,cleanPackage:true,activeTier:'turbo',rules:[],taskApprovedResources:new Set(),
    signal:new AbortController().signal,vault:{redact:(s:string)=>s},touchedFiles:new Set(),requestPermission:async()=>false} as unknown as ToolExecutionContext;
  const result=await isolatedCheck('node --test',pool.fork(release.dir),ctx);
  expect(result.status,result.outputForModel).toBe('done');
  expect(result.commandResult?.install).toContain('--ignore-scripts');
  expect(fs.existsSync(path.join(release.dir,'node_modules'))).toBe(false);
  expect(fs.existsSync(path.join(root,'node_modules','fixture-unit'))).toBe(false);
});

it.runIf(process.platform==='darwin')('reports empty discovery separately from an actual test success on the same allowed command',async()=>{
  const { tryCheck }=await import('../../server/agentChecks');
  const dir=pool.fork(),ctx={workspacePath:dir,roleTitle:'检查',modelName:'local',activeTier:'turbo',rules:[],mode:'frankenstein',
    taskApprovedResources:new Set(),signal:new AbortController().signal,vault:{redact:(s:string)=>s},
    touchedFiles:new Set(),requestPermission:async()=>false} as unknown as ToolExecutionContext;
  const empty=await tryCheck('node --test',ctx);
  expect(empty.status).toBe('error');
  expect(empty.outputForModel).toContain('未运行任何测试');
  write(dir,'proof.test.cjs','require("node:assert/strict").equal(require("./local.js"),4)');
  expect((await tryCheck('node --test',ctx)).status).toBe('done');
});

it.runIf(process.platform==='darwin')('runs the actual node suite when started without a login PATH',async()=>{
  const {executeWorkspaceCommand}=await import('../../server/policy');
  const dir=pool.fork();
  fs.writeFileSync(path.join(dir,'shipping.test.cjs'),"require('node:assert/strict').equal(require('./local.js'),4);console.log('shipping-ok')");
  const shell=process.env.PATH;
  try{
    process.env.PATH='/usr/bin:/bin';
    const vault={redact:(s:string)=>s} as ToolExecutionContext['vault'];
    const result=await executeWorkspaceCommand('node --test shipping.test.cjs',dir,vault,5000,undefined,true);
    expect(result.exitCode,result.lines.join(' ')).toBe(0);
    expect(result.lines.join(' ')).toContain('shipping-ok');
  }finally{process.env.PATH=shell}
});
