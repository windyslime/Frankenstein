// @vitest-environment node
import {afterEach,beforeEach,expect,it} from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {FrankensteinDatabase} from '../../server/db';
import {newBoard} from '../../server/lifecycle';
import {recordTrials} from '../../server/engineeringEvidence';
import {workspaceRevision} from '../../server/snapshots';
import {WorkContext} from '../../server/workContext';
import {SecretVault} from '../../server/keychain';
import {executeWorkspaceCommand} from '../../server/policy';
import {digest} from '../../server/runStore';
import type {TaskRecord} from '../types/domain';
import {INITIAL_TASKS} from './initialTasks';

let dir:string,db:FrankensteinDatabase,vault:SecretVault;
beforeEach(()=>{
  dir=fs.mkdtempSync(path.join(os.tmpdir(),'diagnostic-retest-'));
  db=new FrankensteinDatabase(path.join(dir,'db'),dir);
  vault=new SecretVault(db.dataDir);
});
afterEach(()=>{db.close();fs.rmSync(dir,{force:true,recursive:true})});

function fresh(repo:string,goal=repo,base=repo){
  const root=path.join(dir,repo);
  fs.mkdirSync(root,{recursive:true});
  fs.writeFileSync(path.join(root,'entry.mjs'),"console.log(resolvePrice('point'))\n// "+base);
  fs.writeFileSync(path.join(root,'list.mjs'),"export function resolvePrice(){return 12} // PRIVATE-"+base);
  const task:TaskRecord={...structuredClone(INITIAL_TASKS[0]),workspacePath:root,roleMemories:{}};
  task.runtime=newBoard(task,goal,root,workspaceRevision(root));
  task.runtime.tier='turbo';
  return task;
}
function observation(task:TaskRecord,success=true,log='ReferenceError: originName is not defined at PRIVATE-abc'){
  const b=task.runtime!;
  const revised=digest([b.workspaceRevision,'changed']);
  const evidence={kind:'command' as const,id:'E1',command:'node --test',label:'verify',ok:false,exitCode:1,log};
  recordTrials(b,b.workspaceRevision,'baseline',[evidence],'engine');
  recordTrials(b,revised,'acceptance',[success?{...evidence,ok:true,exitCode:0,log:'ok'}:evidence],'engine');
  task.delivery={mode:'standard',tier:'auto',maxWaves:2,selected:'chosen',published:success,candidates:[{
    id:'chosen',wave:1,kind:'original',score:0,passed:success,blockers:[],checks:[],authors:[],tokens:3,costCny:0,durationMs:3,
    workspaceRevision:revised,evidence:[],confidence:0,
  }]};
  if(success)b.publishedRevision=revised;
  db.knowledge.record(task,[],vault);
}
function start(task:TaskRecord){
  db.knowledge.freezeRecall(task,db.runs,[]);
  return task.runtime!.diagnostics;
}
function diagnose(task:TaskRecord,log:string,scope?:string[]){
  const ctx=new WorkContext(db.runs,task,'build',task.workspacePath!,scope,[],v=>v);
  return db.knowledge.diagnose(task,ctx,log);
}
const failing='ReferenceError: resolvePrice is not defined';
it('transfers only a generic probe after distinct projects, bases and families, and runs it on the target only',async()=>{
  const first=fresh('permits','Load an address index');
  observation(first);observation(first);
  observation(fresh('copy','Load an address index','permits'));
  const cold=fresh('cold');
  expect(start(cold)?.enabled).toEqual([]);
  observation(fresh('accounts','Rebuild an invoice report'));
  const next=fresh('calendar','Join calendar events');
  expect(start(next)?.enabled).toContain('unbound');
  const actual=await executeWorkspaceCommand('node entry.mjs',next.workspacePath!,vault,15000,undefined,true);
  expect(actual.exitCode).toBe(1);
  const log=actual.lines.join('\n');
  expect(log).toContain(failing);
  expect(diagnose(cold,log)).toBe('');
  expect(diagnose(next,log,['entry.mjs'])).not.toContain('list.mjs');
  const extra=diagnose(next,log);
  expect(extra).toContain('list.mjs:1');
  expect(extra).not.toMatch(/PRIVATE|originName|permits|accounts|calendar|invoice/);
  expect(next.runtime!.diagnostics?.used).toEqual(['unbound']);
  const rows=db.knowledge.diagnostics.report();
  expect(JSON.stringify(rows)).not.toMatch(/PRIVATE|resolvePrice|originName|invoice|permits/);
  expect(rows.find(s=>s.id==='unbound')).toMatchObject({state:'verified',successes:2,failures:0});
});
it('invalidates previously frozen tactics on fresh counterevidence, expiry and explicit revocation',()=>{
  observation(fresh('ledger'));observation(fresh('inventory'));
  const t=fresh('editor');start(t);
  expect(db.knowledge.diagnostics.report(Date.now()+91*86400000).find(r=>r.id==='unbound')?.state).toBe('expired');
  const broken=fresh('maps');start(broken);
  expect(diagnose(broken,failing)).toContain('list.mjs');
  observation(broken,false,failing);
  expect(db.knowledge.diagnostics.report().find(r=>r.id==='unbound')?.state).toBe('degraded');
  expect(()=>db.knowledge.restoreRecall(t,db.runs)).toThrow('记忆');
  expect(diagnose(t,failing)).toBe('');
  db.knowledge.diagnostics.revoke('unbound');
  expect(db.knowledge.diagnostics.report().find(r=>r.id==='unbound')?.state).toBe('revoked');
});
it('does not learn from an unshipped repair, an identical revision, or an isolated run with memory off',()=>{
  const t=fresh('original');t.runtime!.strategyProfile={version:'trial',models:[],settings:{recall:'off'}};
  expect(start(t)?.enabled).toEqual([]);
  observation(t);
  expect(db.knowledge.entries(t.workspacePath!)).toEqual([]);
  const u=fresh('aborted');observation(u,false);
  const v=fresh('partial');db.knowledge.setEnabled(v.workspacePath!,false);observation(v);
  const w=fresh('stale');observation(w,false);w.delivery!.published=true;
  w.delivery!.candidates[0].passed=true;
  w.runtime!.publishedRevision=w.runtime!.workspaceRevision;
  db.knowledge.record(w,[],vault);
  expect(db.knowledge.diagnostics.report().find(r=>r.id==='unbound')?.successes).toEqual(0);
  expect(start(v)?.enabled).toEqual([]);
});
