// @vitest-environment node
import {expect,it} from 'vitest';
import {reviewPlan} from '../../server/governance';
import {compileGraph} from '../../server/dag';
import type {DeliveryInput} from '../../server/deliveryEngine';
import type {RunStore} from '../../server/runStore';
import {createEmptyRig} from '../data/anatomicalSlots';
import {INITIAL_MODELS} from './models';

function fixture(outputs:unknown[]){
  const workspace=process.cwd();
  const models=INITIAL_MODELS.slice(0,2);
  const m=models[1];
  const nodes=()=>compileGraph([{id:'alpha',files:['app.js'],input:'read',output:'display',contract:'open(a)',owner:'right_arm',
    dependencies:[],acceptance:['C1'],timeoutMs:45000,retries:1,budgetCny:2}],workspace,5,['C1']);
  const board={runId:'one',workspace,nodes:nodes(),assignments:{chest:m.id},requirement:{acceptance:[{id:'C1'}]}};
  const issued:{op:string;payload:string}[]=[];
  const saved=new Map<string,unknown>([['codingProject',true]]);
  const runs={get:(_:string,k:string)=>saved.get(k),put:(_:string,k:string,v:unknown)=>saved.set(k,v),
    record:(_:unknown,_e:string,_note:string,opts:{commit?:()=>void})=>opts.commit?.()} as unknown as RunStore;
  const input={headModelUsed:models[0],originalSlots:createEmptyRig(),providers:[],executionBrief:'API',plan:{executionBrief:'API'},
    task:{runtime:board},inference:async(...args:unknown[])=>{
      issued.push({op:String(args[7]),payload:String(args[4])});
      return JSON.stringify(outputs.shift()??{approved:false,issues:['unresolved']});
    }
  } as unknown as DeliveryInput;
  const review=(failure?:string)=>reviewPlan(input,runs,models,failure);
  return {review,input,issued,board,nodes,saved};
}
const ok={approved:true,issues:[]};
const concern={approved:false,issues:[{node:'alpha',problem:'incorrect return type',required_fix:'use an event'}]};
const correction={instruction:'use an event',revisions:[{id:'alpha',contract:'open(event)'}]};
it('carries structured criticism through the coordinator, rechecks actual changes, and restores them without replay',async()=>{
  const f=fixture([concern,correction,ok]);
  await f.review();
  expect(f.issued).toHaveLength(3);
  expect(f.issued[1].payload).toContain('incorrect return type');
  expect(f.issued[2].payload).toContain('open(event)');
  expect(f.input.executionBrief).toContain('use an event');
  expect(f.board.nodes[0].contract).toBe('open(event)');
  f.board.nodes=f.nodes();
  await f.review();
  expect(f.board.nodes[0].contract).toBe('open(event)');
  expect(f.issued).toHaveLength(3);
});
it('does not dispatch on a failed second opinion and assigns distinct, replayable correction keys',async()=>{
  const f=fixture([concern,correction,concern,{instruction:'use a typed event',revisions:[]},ok]);
  await f.review();
  expect(f.issued).toHaveLength(5);
  expect(new Set(f.issued.map(v=>v.op)).size).toBe(5);
  expect(f.input.executionBrief).toContain('typed event');
  f.board.nodes=f.nodes();
  await f.review();
  expect(f.board.nodes[0].contract).toBe('open(event)');
});
it('never treats a list of issue objects or a malformed instruction as approval',async()=>{
  const f=fixture([{...concern,approved:true},correction,concern,correction,concern,correction,concern]);
  await expect(f.review()).rejects.toThrow();
  expect(f.saved.has('review-plan')).toBe(false);
  expect(f.board.nodes).toEqual(f.nodes());
});
it('does not allow a correction to change ownership or authorized files',async()=>{
  const f=fixture([concern,{instruction:'unsafe',revisions:[{id:'alpha',files:['extra.js']}]},ok]);
  await expect(f.review()).rejects.toThrow();
  expect(f.saved.has('review-plan')).toBe(false);
  expect(f.board.nodes).toEqual(f.nodes());
});

it.each(['project','named','none'])('carries authorized local facts through plan review and correction, access %s',async access=>{
  const f=fixture([concern,correction,ok]);
  f.saved.set('nativeIntake',true);
  f.saved.set('workspaceAction',{access,inputs:access==='named'?['guide.md']:[],targets:[]});
  f.saved.set('referenceFiles',[
    {source:'tool/read_file/guide.md',text:'Headers must include the weekday'},
    {source:'tool/read_file/list.json',text:'fixture value 702133'},
    {source:'wrong',text:'anonymous assertion'},
    {source:'tool/read_file/large.md',text:'do not clip a line. '.repeat(500000)},
  ]);
  await f.review();
  expect(f.issued).toHaveLength(3);
  for(const {payload} of f.issued){
    expect(payload.includes('weekday')).toBe(access!=='none');
    expect(payload.includes('702133')).toBe(access==='project');
    expect(payload).not.toContain('anonymous assertion');
    expect(payload).not.toContain('do not clip');
    expect(JSON.parse(payload)).toHaveProperty('checks');
  }
});

it('reconsiders the approved brief with its matching graph after a failed integration, even after restoration',async()=>{
  const f=fixture([concern,correction,ok,ok]);
  await f.review();
  const accepted=f.input.executionBrief;
  expect(accepted).toContain('use an event');
  f.input.executionBrief='API';
  await f.review('Need a live navigation trace');
  const last=f.issued.at(-1)!;
  expect(last.op).toBe('review-after-failure');
  const current=JSON.parse(last.payload);
  expect(current.plan).toBe(accepted);
  expect(current.nodes[0].contract).toBe('open(event)');
  expect(current.priorFailures).toBe('Need a live navigation trace');
  expect(f.input.plan.executionBrief).toBe('API');
  await f.review('Need a live navigation trace');
  expect(f.issued).toHaveLength(4);
});

it('restores an accepted replacement even when the review changed no graph fields',async()=>{
  const f=fixture([{approved:false,issues:['clarify API']},{instruction:'replace API with local events'},ok]);
  f.saved.delete('codingProject');
  f.input.task.runtime!.coordinatorSwitched=true;
  f.input.task.runtime!.assignments.torso=INITIAL_MODELS[1].id;
  await f.review();
  f.input.executionBrief='API';
  await f.review();
  expect(f.input.executionBrief).toBe('replace API with local events');
  expect(f.issued).toHaveLength(3);
});

it('still stops on an unresolved hazard in the approved plan and does not overwrite the accepted correction',async()=>{
  const f=fixture([concern,correction,ok,{approved:false,issues:['unresolved public API conflict']}]);
  await f.review();
  const before=f.saved.get('corrected-brief');
  await expect(f.review('A public call still throws')).rejects.toThrow('unresolved public API conflict');
  expect(f.saved.get('corrected-brief')).toBe(before);
  expect(f.saved.get('review-after-failure')).toBeUndefined();
});

it('reviews split assignments before dispatch, restores the approved shape, preserves unaffected work and can merge it back',async()=>{
  const f=fixture([]);
  const original=f.nodes()[0];
  const seed={...original,files:['app.js','view.js']};
  const a={...original,id:'data',budgetCny:1,contract:'open(event)'};
  const b={...original,id:'view',budgetCny:1,files:['view.js'],dependencies:['data']};
  const responses=[concern,{instruction:'separate the two existing files',replacement:[a,b]},ok];
  const use=fixture(responses);
  use.board.nodes=[seed];
  await use.review();
  expect(use.board.nodes.map(n=>n.id)).toEqual(['data','view']);
  use.board.nodes=[seed];
  await use.review();
  expect(use.board.nodes.map(n=>n.id)).toEqual(['data','view']);
  expect(use.issued).toHaveLength(3);
  const {reshapeGraph}=await import('../../server/graphChange');
  const stationary={...original,id:'fixed',files:['cfg.js'],status:'done' as const};
  const merged=reshapeGraph([...use.board.nodes,stationary],[seed,stationary],process.cwd(),['C1']);
  expect(merged.retired).toEqual(['data','view']);
  expect(merged.reopened).toEqual(['alpha']);
  expect(merged.nodes[1].status).toBe('done');
  for(const bad of [[],[a,{...b,files:['oops.js']}],[a,{...b,budgetCny:8}],[a,{...b,timeoutMs:99999}],
    [a,{...b,owner:'left_arm'}],[a,{...b,retries:2}]])
    expect(()=>reshapeGraph([seed],bad,process.cwd(),['C1'])).toThrow();
  expect(()=>reshapeGraph([{...seed,status:'running'}],[a,b],process.cwd(),['C1'])).toThrow(/运行/);
});

it('schedules a scoped reopening at a wave boundary and replays the exact original planning facts after a crash',async()=>{
  const {admitGraphChange,planGraphChange}=await import('../../server/graphChange');
  const f=fixture([]);
  const board=f.input.task.runtime!;
  board.nodes=[...board.nodes,{...board.nodes[0],id:'entry',files:['index.js'],dependencies:['alpha']}];
  const journal={get:(_:string,k:string)=>structuredClone(f.saved.get(k)),
    put:(_:string,k:string,v:unknown)=>f.saved.set(k,structuredClone(v))} as unknown as RunStore;
  const before=planGraphChange(board,journal,2);
  const update={reopen:['alpha'],instruction:'dependency failed a regression'};
  admitGraphChange(board,journal,2,update);
  expect(board.graphChanges?.[0].reopened).toEqual(['alpha','entry']);
  board.nodes[0].status='done';
  expect(planGraphChange(board,journal,2)).toEqual(before);
  admitGraphChange(board,journal,2,update);
  expect(board.graphChanges).toHaveLength(1);
  expect(()=>admitGraphChange(board,journal,3,{...update,action:'observe'})).toThrow();
});
