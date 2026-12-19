// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { compileGraph, runGraph, type NodeContext } from '../../server/dag';
import { Snapshots, workspaceRevision } from '../../server/snapshots';
import { Budget, parsePreferences } from '../../server/budget';
import { newBoard } from '../../server/lifecycle';
import { tournament, type Candidate } from '../../server/tournament';
import type { Delivery } from '../types/domain';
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
    if (node.id === 'api' && attempt === 1) { await delay(10); throw new Error('local problem'); }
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
