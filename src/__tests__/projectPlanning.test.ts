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
  const review=()=>reviewPlan(input,runs,models);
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
