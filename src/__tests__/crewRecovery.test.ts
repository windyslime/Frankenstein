// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runGraph, compileGraph, type NodeContext } from '../../server/dag';
import { TeamBoard, type Lease } from '../../server/teamBoard';
import { FrankensteinDatabase } from '../../server/db';
import { RunFailure } from '../../server/failures';
import { Snapshots, workspaceRevision } from '../../server/snapshots';
import { execFileSync } from 'node:child_process';

let root:string, db:FrankensteinDatabase, pool:Snapshots;
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'crew-recovery-'));
  fs.mkdirSync(path.join(root,'work'));
  db=new FrankensteinDatabase(path.join(root,'records'),root);
  pool=new Snapshots(path.join(root,'work'));
});
afterEach(()=>{pool.close();db.close();fs.rmSync(root,{force:true,recursive:true});});

function setup() {
  const nodes=compileGraph(['write','entry'].map((id,i)=>({id,owner:i?'left_arm':'right_arm',
    input:'value',output:id+'.cjs',files:[id+'.cjs'],contract:'double(n)',dependencies:i?['write']:[],
    acceptance:['D'],budgetCny:1,retries:0,timeoutMs:3000})),root,2,['D']);
  const team=new TeamBoard(db.runs,'r',1,1,nodes);
  return {team,nodes,pool,base:pool.fork(),wave:1,signal:new AbortController().signal,
    progress:()=>{},checkpoint:async()=>{},redact:String};
}

it('transfers a partial patch and evidence to the lead, fences the first worker and continues from the merged tree',async()=>{
  const opts=setup();
  let writer:Lease|undefined;
  const called:string[]=[];
  const result=await runGraph({...opts,async execute(dir,{node,seat}) {
    called.push(node.id);
    if(node.id==='write'){
      writer=seat!.lease;
      fs.writeFileSync(path.join(dir,node.output),'module.exports = n => n');
      throw new RunFailure('implementation','expected 6, got 3');
    }
    fs.writeFileSync(path.join(dir,node.output),'console.log(require("./write.cjs")(3))');
    return {dir,authors:['entry']};
  },async takeover(dir,ctx:NodeContext) {
    called.push('lead');
    expect(ctx.handoff?.hypothesis).toContain('expected 6');
    expect(ctx.handoff?.evidence.length).toBeGreaterThan(0);
    expect(ctx.seat?.lease.worker).toContain('@lead');
    expect(()=>opts.team.assertWriter(writer!)).toThrow(/失效/);
    const file=path.join(dir,ctx.node.output);
    expect(fs.readFileSync(file,'utf8')).toBe('module.exports = n => n');
    fs.appendFileSync(file,' * 2');
    return {dir,authors:['lead']};
  }});
  expect(called).toEqual(['write','lead','entry']);
  expect(execFileSync(process.execPath,['entry.cjs'],{cwd:result.dir,encoding:'utf8'})).toBe('6\n');
  expect(opts.team.snapshot().tasks[0]).toMatchObject({state:'submitted',epoch:2});
  expect(fs.readdirSync(path.join(root,'work'))).toEqual([]);
});

it('recovers a lead handoff committed before the prior owner crashed without repeating the first action',async()=>{
  const opts=setup();
  const {team,base}=opts;
  const old=team.claim('write','author',workspaceRevision(base),3000)!;
  const tmp=pool.fork(base);
  fs.writeFileSync(path.join(tmp,'write.cjs'),'draft');
  team.handoff(old,'@lead/write/2',{hypothesis:'error',remaining:'finish',next:'read',evidence:['log'],
    revision:workspaceRevision(tmp),attempt:2,lead:true},pool.archive(tmp),3000);
  team.recover(1);
  let lead=0;
  await runGraph({...opts,async execute(dir,{node}){
    expect(node.id).toBe('entry');
    fs.writeFileSync(path.join(dir,node.output),'entry');
    return {dir,authors:[node.id]};
  },async takeover(dir,{node,attempt}){
    expect(attempt).toBe(2);
    expect(fs.readFileSync(path.join(dir,node.output),'utf8')).toBe('draft');
    lead++;
    fs.appendFileSync(path.join(dir,node.output),' finished');
    return {dir,authors:['lead']};
  }});
  expect(lead).toBe(1);
});

it.each(['permission','environment','model','budget','unknown','conflict'] as const)('does not reissue %s as a takeover',async cause=>{
  const opts=setup();
  let count=0;
  await expect(runGraph({...opts,async execute(){throw new RunFailure(cause,'stop')},
    async takeover(dir){count++;return {dir,authors:[]}}})).rejects.toThrow(/stop/);
  expect(count).toBe(0);
});

it('reserves one unattended, dependency-ready node and dispatches it in the claiming lane, never widening the active write set',async()=>{
  // Exercise reservation while reader is still pending. Without an explicit
  // priority its longer dependency chain would legitimately run first.
  const focus={criterion:'D',action:'render alpha',expected:'first frame',risk:'missing data',
    impact:'blocks display',experiment:'render sample'};
  const nodes=compileGraph(['alpha','reader','optional','late'].map((id,i)=>({id,owner:i?'left_arm':'right_arm',
    input:'data',output:id+'.mjs',files:[id+'.mjs'],contract:'render(value)',dependencies:i===3?['reader']:[],
    ...(id==='alpha'?{focus}:{}),
    acceptance:['D'],budgetCny:1,retries:0,timeoutMs:5000})),root,4,['D']);
  const team=new TeamBoard(db.runs,'team',1,1,nodes);
  const receivers:string[]=[];
  const {teamTool}=await import('../../server/teamTools');
  const result=await runGraph({team,nodes,workers:1,pool,base:pool.fork(),wave:1,signal:new AbortController().signal,
    progress:()=>{},checkpoint:async()=>{},redact:String,async execute(dir,{node,seat}){
      receivers.push(node.id+'/'+seat!.lease.worker.split('/')[0]);
      const claim=(target:string)=>teamTool(seat!,{id:target,name:'team_claim',arguments:{target}},
        'reserve-'+target,dir,value=>value);
      if(node.id==='alpha'){
        expect(team.snapshot().tasks.find(t=>t.id==='late')?.state).toBe('waiting');
        expect(claim('late').status).toBe('error');
        expect(claim('optional').status).toBe('done');
        expect(claim('optional').status).toBe('done');
        expect(claim('reader').status).toBe('error');
        expect(team.snapshot().tasks[0].files).toEqual(['alpha.mjs']);
        expect(team.claim('optional','left_arm/optional/1','any',1000)).toBeUndefined();
      }
      fs.writeFileSync(path.join(dir,node.output),'// '+node.id);
      return {dir,authors:[node.id]};
    }});
  expect(receivers).toEqual(['alpha/right_arm','optional/right_arm','reader/left_arm','late/left_arm']);
  expect(fs.readdirSync(result.dir)).toHaveLength(4);
});
