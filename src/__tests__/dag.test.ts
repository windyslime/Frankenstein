// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { RunFailure } from '../../server/failures';
import { compileGraph, reviseGraph, runGraph, type NodeContext } from '../../server/dag';
import { Snapshots, workspaceRevision } from '../../server/snapshots';
import { Budget, parsePreferences } from '../../server/budget';
import { newBoard } from '../../server/lifecycle';
import { tournament, type Candidate } from '../../server/tournament';
import type { Delivery,TaskRecord } from '../types/domain';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';

let root: string;
const specs = [
  { id:'api', owner:'right_arm', dependencies:[], files:['api.ts'], acceptance:['C1'] },
  { id:'client', owner:'left_arm', dependencies:[], files:['client.ts'], acceptance:['C2'] },
  { id:'join', owner:'right_arm', dependencies:['api','client'], files:['main.ts'], acceptance:['C1','C2'] },
].map(n => ({ ...n, input:'request', output:n.files[0], contract:'shared function signature',
  retries:1, timeoutMs:5000, budgetCny:1 }));
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(),'dag-test-')); });
afterEach(() => fs.rmSync(root,{ recursive:true,force:true }));
const build = (raw:unknown = specs) => compileGraph(raw,root,3,['C1','C2']);

it('refuses cycles, missing prerequisites, overlapping paths, incomplete coverage and invalid quotas', () => {
  for (const invalid of [{ dependencies:['unknown'] }, { dependencies:['join'] }, { files:['CLIENT.ts'] },
    { files:['.env'] }, { files:['../escape.ts'] }, { files:['client.ts/file'] }, { budgetCny:2 }, { retries:30 },
    { timeoutMs:1 }, { owner:'head' }, { acceptance:['C3'] }])
    expect(() => build([{ ...specs[0], ...invalid },...specs.slice(1)])).toThrow(/依赖图/);
  expect(() => build([specs[0]])).toThrow();
  expect(() => build([{...specs[0],id:'client'},...specs.slice(1)])).toThrow();
});

async function executeGraph(execute:(dir:string,ctx:NodeContext)=>Promise<Candidate>) {
  const nodes = build();
  const pool = new Snapshots(root);
  try {
    const outcome = await runGraph({ nodes, pool, base:pool.fork(), signal:new AbortController().signal,
      progress:()=>{}, checkpoint: async()=>{}, wave:1, redact:String, execute });
    return { nodes, files: fs.readdirSync(outcome.dir).sort() };
  } catch(error) { return { nodes, error:String(error) }; }
  finally { pool.close(); }
}

it('starts independent writers together then unlocks the consumer, retrying just the failed writer', async () => {
  const starts:string[] = [];
  const result = await executeGraph(async (dir,{node,attempt}) => {
    starts.push(node.id);
    if (node.id === 'api' && attempt === 1) { await delay(10); throw new RunFailure('implementation','权限 预算 操作结果未知',true); }
    if (node.id === 'join') expect(fs.readdirSync(dir).sort()).toEqual(['api.ts','client.ts']);
    else expect(fs.readdirSync(dir)).toEqual([]);
    fs.writeFileSync(path.join(dir,node.output),node.id);
    return { dir, authors:[node.id] };
  });
  expect(starts).toEqual(['api','client','api','join']);
  expect(result.files).toEqual(['api.ts','client.ts','main.ts']);
  expect(result.nodes.map(n => n.attempts)).toEqual([2,1,1]);
  expect(result.nodes.every(n=>n.status==='done')).toBe(true);
  expect(fs.readdirSync(root)).toEqual([]);
});

it('invalidates consumers without writing outside the declared scope',async () => {
  const result = await executeGraph(async (dir,{node})=>{
    fs.writeFileSync(path.join(dir,node.id === 'api' ? 'not-allowed.ts' : node.output),node.id);
    return {dir,authors:[]};
  });
  expect(result.nodes.map(n=>n.status)).toEqual(['failed','done','invalidated']);
  expect(fs.readdirSync(root)).toEqual([]);
});

it('reserves separate candidate and review costs, enforces token bounds and rejects invented options', () => {
  const task = {...structuredClone(INITIAL_TASKS[0]),budgetCny:1,spentCny:0,ledger:[]};
  task.runtime = newBoard(task, 'request', root, workspaceRevision(root));
  task.preferences = parsePreferences({ mode:'compete',strategy:'parallel',tokenLimit:2000 });
  const model = {...INITIAL_MODELS[0],inputPricePer1M:1000,outputPricePer1M:1000};
  const budget = new Budget(task);
  budget.split(2);
  const a = budget.reserve('right_arm',model,100,1000);
  const b = budget.reserve('left_arm',model,100,1000);
  expect(a.maxOutputTokens).toBe(300);
  expect(b.maxOutputTokens).toBe(300);
  a.release(400,0.4);
  b.release(400,0.4);
  expect(() => budget.reserve('right_arm',model,1,100)).toThrow();
  budget.split(0);
  expect(budget.reserve('torso',model,40,100).maxOutputTokens).toBe(100);
  expect(() => parsePreferences({ mode:'unsafe', skipReview:true })).toThrow();
});

it.each(['parallel','elimination'] as const)('runs %s on a common baseline, fuses disjoint changes and retests from scratch', async strategy => {
  const delivery: Delivery = {mode:'compete',tier:'auto',maxWaves:3,strategy,fusion:true,candidates:[]};
  let started=0;
  const verified:string[][]=[];
  const best=await tournament({workspace:root,delivery,criteria:[{id:'C1',text:'both files',met:false}],
    signal:new AbortController().signal,exhausted:()=>false,progress:()=>{},checkpoint:async()=>{},redact:String,
    work:async(dir,side)=>{
      expect(fs.readdirSync(dir)).toEqual([]);
      started++;
      await delay(5);
      expect(started).toBe(2);
      fs.writeFileSync(path.join(dir,side),side);
      return { dir, authors:[side] };
    },
    verify:async(_pool,dir,files)=>{
      verified.push(files.map(f=>f.path));
      return files.map((f,i)=>({id:'E'+i,kind:'diff',label:f.path,log:fs.readFileSync(path.join(dir.dir,f.path),'utf8'),ok:true}));
    },
    review:async(_candidate,evidence)=>{
      const passed = evidence.length===2;
      return {passed,score:passed ? 1 : 99,blockers:passed ? [] : ['missing file'],checks:[
        {id:'C1',text:'both files',met:passed,status:passed?'passed':'failed',evidence:evidence.map(e=>e.id)},
      ]};
    },
    replan:async()=>{throw new Error('unnecessary')},
  });
  expect(verified).toEqual([['main'],['secondary'],['main','secondary']]);
  expect(best?.report.kind).toBe('fusion');
  expect(best?.report.parents).toHaveLength(2);
  expect(best?.report.evidence.every(e=>e.candidateId===best.report.id)).toBe(true);
  expect(fs.readdirSync(root).sort()).toEqual(['main','secondary']);
});

it('does not extrapolate the previous model’s small input to a large, unaffordable request',()=>{
  const task=structuredClone(INITIAL_TASKS[0]);
  task.budgetCny=1;
  task.spentCny=0;
  task.runtime=newBoard(task,'test',root,workspaceRevision(root));
  task.ledger=[{type:'usage',runId:task.runtime.runId,seq:1,model:'old',actor:'head',time:'',detail:'',
    inputTokens:1,tokens:1,costCny:0.001}];
  const budget=new Budget(task);
  const model={...INITIAL_MODELS[0],inputPricePer1M:1000,outputPricePer1M:1000};
  expect(()=>budget.reserve('right_arm',model,10_000,1_000)).toThrow(/预算/);
});

it('keeps the verified upstream and only repeats the failed node and its downstream consumers',async()=>{
  const pool=new Snapshots(root);
  try {
    const base=pool.fork();
    fs.writeFileSync(path.join(base,'api.ts'),'original');
    const calls:string[]=[];
    const result=await runGraph({nodes:build(),pool,base,wave:2,signal:new AbortController().signal,
      progress:()=>{},checkpoint:async()=>{},redact:String,
      original:{dir:base,authors:['api'],files:[],report:{id:'prior',wave:1,score:0,passed:false,
        checks:[{id:'C1',text:'API',met:true},{id:'C2',text:'client',met:false}],evidence:[],blockers:[]}},
      async execute(dir,{node}) {
        calls.push(node.id);
        fs.writeFileSync(path.join(dir,node.output),node.id);
        return {dir,authors:[node.id]};
      }});
    expect(calls).toEqual(['client','join']);
    expect(fs.readFileSync(path.join(result.dir,'api.ts'),'utf8')).toBe('original');
  } finally { pool.close(); }
});

it('counts the node ledger on resume across waves without charging an unrelated node',()=>{
  const task=structuredClone(INITIAL_TASKS[0]);
  task.runtime=newBoard(task,'request',root,workspaceRevision(root));
  task.budgetCny=5;
  task.spentCny=0.5;
  task.ledger=[{seq:1,type:'usage',time:'',detail:'',actor:'',model:'',tokens:500,costCny:0.5,
    runId:task.runtime.runId,operation:'execute/1/main/api/1/0'}];
  const budget=new Budget(task);
  const m={...INITIAL_MODELS[0],inputPricePer1M:1000,outputPricePer1M:1000};
  budget.limitNode('right_arm',0.5,'api');
  expect(()=>budget.reserve('right_arm',m,1,50)).toThrow(/预算/);
  budget.limitNode('right_arm',0.5,'api-two');
  expect(budget.reserve('right_arm',m,1,50).maxOutputTokens).toBe(50);
});

it('never interpolates a single model’s billing blocks onto a new sibling or its new version',()=>{
  const task=structuredClone(INITIAL_TASKS[0]);
  task.runtime=newBoard(task,'request',root,workspaceRevision(root));
  const m={...INITIAL_MODELS[0],version:'current',inputPricePer1M:1000,outputPricePer1M:1000};
  task.budgetCny=1.1;
  task.spentCny=0;
  task.ledger=[1000,2500,10000].map((estimatedInput,i)=>({
    seq:i+1,type:'usage',time:'',detail:'',actor:'',model:'',tokens:120,costCny:0.12,
    providerId:m.providerId,modelId:'previous',inputTokens:120,estimatedInput,runId:task.runtime!.runId,
  }));
  expect(()=>new Budget(task).reserve('right_arm',m,9000,200)).toThrow(/预算/);
  for(const e of task.ledger) {e.modelId=m.id;e.modelVersion='previous';}
  expect(()=>new Budget(task).reserve('right_arm',m,9000,200)).toThrow(/预算/);
});

it.each(['sequential','parallel','elimination'] as const)('keeps the winning lane isolated during %s repairs', async strategy => {
  const delivery: Delivery = { mode:'compete', tier:'auto', maxWaves:3, strategy, candidates:[] };
  const ids: string[] = [];
  const starts: [string,string[],string|undefined,string][] = [];
  const criteria = [{ id:'C1', text:'two parts', met:false }];
  const best = await tournament({ workspace:root, delivery, criteria, signal:new AbortController().signal,
    exhausted:()=>false, progress:()=>{}, checkpoint:async()=>{}, redact:String,
    work:async(dir,side,feedback,document,wave,id)=>{
      starts.push([side,fs.readdirSync(dir),document,feedback]);
      ids.push(id);
      fs.writeFileSync(path.join(dir,side),String(wave));
      return {dir,document:side,authors:[side]};
    },
    verify:async(_pool,candidate)=>[{id:'E1',kind:'diff',label:'contents',ok:true,
      log:fs.readFileSync(path.join(candidate.dir,candidate.document!),'utf8')}],
    review:async(candidate,evidence)=>{
      const passed = evidence[0].log === '2';
      return {passed,score:candidate.document==='secondary'?90:15,
        blockers:passed?[]:[candidate.document+'-only'],checks:criteria.map(c=>({...c,met:passed,
          status:passed?'passed':'failed',evidence:['E1']}))};
    },
    replan:async feedback=>{expect(feedback).not.toContain('main-only');return 'finish';},
  });
  expect(starts.map(([side,files,doc])=>[side,files,doc])).toEqual([
    ['main',[],undefined],['secondary',[],undefined],['secondary',['secondary'],'secondary'],
  ]);
  expect(starts.at(-1)?.[3]).toContain('secondary-only');
  expect(starts.at(-1)?.[3]).not.toContain('main-only');
  expect(delivery.candidates.map(r=>r.id)).toEqual(ids);
  expect(new Set(ids).size).toBe(3);
  expect(best?.report).toMatchObject({lane:'secondary',authors:['secondary'],parents:[ids[1]],passed:true});
  if(strategy==='elimination') expect(delivery.candidates[0].eliminatedBy).toBe(ids[1]);
  expect(fs.readdirSync(root)).toEqual(['secondary']);
});

it.each(['没有任何提示','transient error','temporary interruption'])('never retries a permission refusal based on prose %s', async message=>{
  const result=await executeGraph(async (dir,{node})=>{
    if(node.id==='api') throw new RunFailure('permission',message);
    fs.writeFileSync(path.join(dir,node.output),node.id);
    return {dir,authors:[]};
  });
  expect(result.nodes[0]).toMatchObject({attempts:1,status:'failed',failureCause:'permission'});
});

it('restores the original node reservation for an unpriced call without transferring spend from a different node',()=>{
  const task=structuredClone(INITIAL_TASKS[0]);
  task.runtime=newBoard(task,'request',root,workspaceRevision(root));
  task.budgetCny=5;
  task.spentCny=0;
  const model={...INITIAL_MODELS[0],inputPricePer1M:1000,outputPricePer1M:1000};
  const entry={seq:1,type:'usage' as const,time:'',detail:'',actor:'',model:'',tokens:500,costCny:null,
    runId:task.runtime.runId,operation:'execute/1/main/api/1/0',reservedCostCny:0.35};
  task.ledger=[entry,{...entry,seq:2,operation:'execute/1/main/other/1/0'}];
  const budget=new Budget(task);
  budget.limitNode('right_arm',0.5,'api');
  const allowed=budget.reserve('right_arm',model,10,300);
  expect(allowed.maxOutputTokens).toBeCloseTo(140,0);
  allowed.release(20,0.02);
  expect(task.ledger[0].costCny).toBeNull();
  task.ledger=[{...entry,outcomeUnknown:true}];
  budget.limitNode('right_arm',0.5,'api');
  expect(()=>budget.reserve('right_arm',model,10,300)).toThrow(/预算/);
});

it('keeps reviewers from changing owners, budgets, checks or scope during structural plan repair',()=>{
  const base=build();
  const revise=(value:unknown)=>reviseGraph(base,value,root,['C1','C2']);
  for(const patch of [{files:['other.ts']},{owner:'left_arm'},{budgetCny:4},{id:'missing'},
    {acceptance:['C2']},{dependencies:['join']},{input:''}]){
    expect(()=>revise([{id:'api',...patch}])).toThrow(RunFailure);
  }
  const next=revise([{id:'client',dependencies:['api'],input:'use the API contract'}]);
  expect(next[1].dependencies).toEqual(['api']);
  expect(base[1].dependencies).toEqual([]);
  expect(next[1].files).toEqual(base[1].files);
});

it('dispatches the first ready unit in each lane instead of popping the last one', async () => {
  const graph=build([specs[0],specs[1],{...specs[2],dependencies:[]}]);
  const pool=new Snapshots(root);
  const order:string[]=[];
  try {
    await runGraph({nodes:graph,pool,base:pool.fork(),signal:new AbortController().signal,
      checkpoint:async()=>{},wave:1,redact:String,progress:()=>{},
      async execute(dir,{node}) {
        order.push(node.id);
        fs.writeFileSync(path.join(dir,node.output),node.id);
        return {dir,authors:[node.id]};
      }});
    expect(order).toEqual(['api','client','join']);
  } finally {pool.close();}
});

it('validates a batch of 25 separate deliverables and an integrating node without relaxing ownership',()=>{
  const items=Array.from({length:25},(_,i)=>({...specs[0],id:'part-'+i,files:[i+'.json']}));
  const last={...specs[2],dependencies:items.map(n=>n.id)};
  const batch=()=>compileGraph([...items,last],root,26,['C1','C2']);
  expect(batch()).toHaveLength(26);
  items[24].files=['0.json'];
  expect(batch).toThrow(/文件范围冲突/);
});

it('releases a consumer as soon as its actual dependency finishes, without leaking unrelated files',async()=>{
  const graph=build([specs[0],specs[1],{...specs[2],dependencies:['api']}]);
  const pool=new Snapshots(root);
  let release=()=>{};
  const gate=new Promise<void>(done=>{release=done;});
  const finished:string[]=[];
  const watchdog=setTimeout(release,500);
  try {
    const result=await runGraph({nodes:graph,pool,base:pool.fork(),signal:new AbortController().signal,
      checkpoint:async()=>{},wave:1,redact:String,progress:()=>{},
      async execute(dir,{node}) {
        if(node.id==='client')await gate;
        if(node.id==='join'){
          expect(fs.readdirSync(dir)).toEqual(['api.ts']);
          release();
        }
        fs.writeFileSync(path.join(dir,node.output),node.id);
        finished.push(node.id);
        return {dir,authors:[node.id]};
      }});
    expect(finished).toEqual(['api','join','client']);
    expect(fs.readdirSync(result.dir).sort()).toEqual(['api.ts','client.ts','main.ts']);
  } finally {clearTimeout(watchdog);release();pool.close();}
});

it('schedules multiple disjoint writers of one model and merges a diamond once',async()=>{
  const pool=new Snapshots(root);
  const common={...specs[0],id:'common',files:['common.ts']};
  const rows=[common,{...specs[0],dependencies:['common']},
    {...specs[1],owner:'right_arm',dependencies:['common']},specs[2]];
  try {
    const graph=compileGraph(rows,root,4,['C1','C2']);
    let active=0,peak=0;
    const result=await runGraph({nodes:graph,pool,base:pool.fork(),signal:new AbortController().signal,
      checkpoint:async()=>{},wave:1,redact:String,progress:()=>{},parallelism:{right_arm:2},
      async execute(dir,{node}){
        active++;peak=Math.max(active,peak);
        if(node.id==='join')expect(fs.readdirSync(dir).sort()).toEqual(['api.ts','client.ts','common.ts']);
        if(node.id==='client'||node.id==='api')expect(fs.readdirSync(dir)).toEqual(['common.ts']);
        fs.writeFileSync(path.join(dir,node.files[0]),node.id);
        await delay(node.id==='api'?12:2);
        active--;
        return {dir,authors:[node.id],operations:[node.id]};
      }});
    expect(peak).toBe(2);
    expect(result.operations).toEqual(rows.map(n=>n.id));
    expect(fs.readdirSync(result.dir).sort()).toEqual(['api.ts','client.ts','common.ts','main.ts']);
  }finally{pool.close();}
});

it('keeps in-flight reservations separate for simultaneous workers using the same slot',()=>{
  const task=structuredClone(INITIAL_TASKS[0]);
  task.runtime=newBoard(task,'request',root,workspaceRevision(root));
  task.budgetCny=5;
  task.spentCny=0;
  task.ledger=[];
  const model={...INITIAL_MODELS[0],inputPricePer1M:1000,outputPricePer1M:1000};
  const b=new Budget(task);
  b.limitNode('right_arm',0.25,'a');
  b.limitNode('right_arm',0.75,'b');
  const a=b.reserve('right_arm',model,50,1000,'execute/1/main/a/1/0');
  const c=b.reserve('right_arm',model,50,1000,'execute/1/main/b/1/0');
  expect(a.maxOutputTokens).toBe(200);
  expect(c.maxOutputTokens).toBe(700);
  expect(()=>b.reserve('right_arm',model,10,10,'execute/1/main/a/1/1')).toThrow(/预算/);
  a.release(50,0.05);
  const next=b.reserve('right_arm',model,20,400,'execute/1/main/a/1/2');
  expect(next.maxOutputTokens).toBeCloseTo(180,0);
  c.release(700,0.7);
  next.release(80,0.08);
  b.limitNode('right_arm');
  expect(b.reserve('right_arm',model,1,1000).maxOutputTokens).toBe(1000);
});

it('runs the first joined interface before its consumer and isolates the trial from the immutable inputs', async () => {
  const nodes=build();
  const pool=new Snapshots(root);
  const joins:string[]=[];
  try {
    const result=await runGraph({nodes,pool,base:pool.fork(),wave:1,signal:new AbortController().signal,
      progress:()=>{},checkpoint:async()=>{},redact:String,
      async inspectMerge(dir, members) {
        joins.push(members.map(n=>n.id).join(','));
        expect(fs.readFileSync(path.join(dir,'api.ts'),'utf8')).toBe('api');
        expect(fs.readFileSync(path.join(dir,'client.ts'),'utf8')).toBe('client');
        fs.writeFileSync(path.join(dir,'api.ts'),'ignored test side effect');
        return 'client.ts:1 expected total, observed undefined';
      },
      async execute(dir, {node, mergeFeedback}) {
        if (node.id==='join') {
          expect(mergeFeedback).toContain('observed undefined');
          expect(fs.readFileSync(path.join(dir,'api.ts'),'utf8')).toBe('api');
        }
        fs.writeFileSync(path.join(dir,node.output),node.id);
        return {dir,authors:[node.id]};
      },
    });
    expect(joins).toEqual(['api,client']);
    expect(fs.readFileSync(path.join(result.dir,'api.ts'),'utf8')).toBe('api');
    expect(fs.readdirSync(root)).toEqual([]);
  } finally { pool.close(); }
});

it('holds a sibling before journaling when only provisional tokens are missing and rechecks actual spend',async()=>{
  const task = {...structuredClone(INITIAL_TASKS[0]),budgetCny:1,spentCny:0,ledger:[] as TaskRecord['ledger']};
  task.runtime = newBoard(task, 'request', root, workspaceRevision(root));
  task.preferences = parsePreferences({tokenLimit:2000});
  const m={...INITIAL_MODELS[0],inputPricePer1M:0,outputPricePer1M:0};
  const budget=new Budget(task);
  const a=budget.reserve('right_arm',m,1000,900);
  const ctl=new AbortController();
  const pending=budget.pendingTokens(180,ctl.signal);
  expect(pending).toBeInstanceOf(Promise);
  expect(budget.pendingTokens(90,ctl.signal)).toBeUndefined();
  const cancelled=budget.pendingTokens(180,ctl.signal);
  ctl.abort();
  await expect(cancelled).rejects.toMatchObject({name:'AbortError'});
  await expect(pending).rejects.toMatchObject({name:'AbortError'});
  const final=budget.pendingTokens(180,new AbortController().signal);
  task.ledger.push({type:'usage',tokens:1300} as TaskRecord['ledger'][number]);
  a.release(1300,0);
  await expect(final).resolves.toBeUndefined();
  expect(budget.pendingTokens(900,new AbortController().signal)).toBeUndefined();
  expect(()=>budget.reserve('left_arm',m,900,100)).toThrow(/预算/);
  expect(budget.reserve('left_arm',m,180,900).maxOutputTokens).toBe(520);
});

const focus={criterion:'C2',action:'重开查看清单',expected:'最后一次保存仍可见',
  risk:'写入还未提交',impact:'退出后丢失内容',experiment:'写入后立即关闭再启动'};

it('freezes one owned critical workflow without admitting a new check, command or authority',()=>{
  const graph=build([specs[0],{...specs[1],focus},specs[2]]);
  expect(reviseGraph(graph,[{id:'client',input:'reload'}],root,['C1','C2'])[1]).toHaveProperty('focus',focus);
  for(const wrong of [null,{...focus,experiment:' '},{...focus,criterion:'C1'},{...focus,action:'X'.repeat(600)},
    {...focus,command:'unscheduled'}, {criterion:'C2'}]){
    expect(()=>build([specs[0],{...specs[1],focus:wrong},specs[2]])).toThrow(/关键流程/);
  }
  expect(()=>build([specs[0],{...specs[1],focus},{...specs[2],focus}])).toThrow(/关键流程/);
});

it('starts the critical dependency chain first, probes its actual result before unrelated work and reuses it downstream',async()=>{
  const raw=['labels','theme','read','write','open','report'].map((id,i)=>({...specs[0],id,
    files:[id+'.ts'],output:id+'.ts',acceptance:['C1','C2'],...(id==='open'?{focus}:{}),
    dependencies:[[],['labels'],[],['read'],['write'],['open']][i]}));
  const nodes=compileGraph(raw,root,6,['C1','C2']);
  const pool=new Snapshots(root),order:string[]=[];
  try{
    await runGraph({nodes,pool,base:pool.fork(),workers:1,wave:1,signal:new AbortController().signal,
      progress:()=>{},checkpoint:async()=>{},redact:String,
      async inspectMerge(dir, members){
        if(members.some(n=>n.id==='open')){
          expect(fs.readFileSync(path.join(dir,'open.ts'),'utf8')).toBe('open');
          fs.writeFileSync(path.join(dir,'open.ts'),'experiment');
          order.push('probe');
        }
        return 'observed';
      },
      async execute(dir,{node,mergeFeedback}){
        if(node.id==='report'){
          expect(mergeFeedback).toBe('observed');
          expect(fs.readFileSync(path.join(dir,'open.ts'),'utf8')).toBe('open');
        }
        order.push(node.id);
        fs.writeFileSync(path.join(dir,node.output),node.id);
        return {dir,authors:[node.id]};
      }});
    expect(order.slice(0,4)).toEqual(['read','write','open','probe']);
    expect(order.filter(x=>x==='probe')).toHaveLength(1);
    expect(order).toHaveLength(7);
  }finally{pool.close()}
});
