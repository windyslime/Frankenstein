// @vitest-environment node
import { expect, it } from 'vitest';
import { designInputs, planPerspectives } from '../../server/projectDesign';
import type { ModelPair, Inference } from '../../server/deliveryEngine';
import type { RunStore } from '../../server/runStore';
import type { TaskRecord } from '../types/domain';
import { INITIAL_MODELS } from './models';

it('prefers explicitly named local interfaces without pulling in unrelated, hidden or bulk files',()=>{
  const inventory=['backend/schedule.hpp','API.md','src/old.ts','data/rules.h','data/mesh.dat','data/example.csv','data/second.py',
    '.cache/work.js','data/.env','data/private.key','data/node_modules/x/index.js','data/driver.cpp','data/AGENTS.md',
    'examples/other.ts','data/driver.cpp','x.ts'];
  expect(designInputs('依据 data/driver.cpp、API.md、backend/schedule.hpp 和 data 所含的接口实现。',inventory))
    .toEqual(['data/driver.cpp','API.md','backend/schedule.hpp','data/rules.h']);
  expect(designInputs('不需要其他代码，写一个新的页面。',inventory)).toEqual([]);
  expect(designInputs('按 src\\old.ts 修改。',inventory)).toEqual(['src/old.ts']);
});
function scenario() {
  const model={...INITIAL_MODELS[0],maxConcurrency:4,inputPricePer1M:0,outputPricePer1M:0};
  const pair={model,provider:{protocol:'openai-compatible'}} as ModelPair;
  const seen:string[][]=[];
  const saved=new Map<string,unknown>();
  const journal={get:(_:string,k:string)=>saved.get(k),put:(_:string,k:string,v:unknown)=>saved.set(k,v)} as unknown as RunStore;
  const task={runtime:{runId:'a',requirement:{version:1,acceptance:Array.from({length:10},()=>({checks:[]}))}},
    preferences:{mode:'auto'},budgetCny:5,spentCny:0} as unknown as TaskRecord;
  const inference:Inference=async (role,_p,_title,system,user,_images,alt,op,sources)=>{
    seen.push([role,system,user,op,sources!.join(),String(alt?.length)]);
    await new Promise(resolve=>setTimeout(resolve,5));
    return role+' solution';
  };
  const run=(time=2000000)=>planPerspectives(task,journal,time,[pair,pair],inference,slot=>({
    text:'facts '+slot,sources:['file/original']}),false);
  return {run,seen,saved,task,model};
}
it('collects independent design approaches concurrently and binds the results to a single durable decision',async()=>{
  const {run,seen}=scenario();
  const pending=run();
  expect(seen.map(x=>x[0])).toEqual(['right_arm','left_arm']);
  expect(seen[0][1]).not.toBe(seen[1][1]);
  expect(seen.every(([role,,prompt,,source,num])=>prompt==='facts '+role&&source==='file/original'&&num==='0')).toBe(true);
  const result=await pending;
  expect(result.map(x=>x.text)).toEqual(['right_arm solution','left_arm solution']);
  expect(await run(1)).toEqual(result);
  expect(seen).toHaveLength(2);
});
it('does not attach extra inference to small, time constrained, single lane or token constrained tasks',async()=>{
  const a=scenario();
  expect(await a.run(200000)).toEqual([]);
  expect(await a.run()).toEqual([]);
  const b=scenario();b.task.preferences!.tokenLimit=100000;
  const c=scenario();c.model.maxConcurrency=1;
  const d=scenario();d.task.runtime!.requirement!.acceptance=[];
  for(const test of [b,c,d]) {
    expect(await test.run()).toEqual([]);
    expect(test.seen).toEqual([]);
  }
});
