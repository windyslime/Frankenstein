// @vitest-environment node
import { expect, it } from 'vitest';
import { requiresReadChoice } from '../../server/localInputs';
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
  const model={...INITIAL_MODELS[0],maxConcurrency:4,inputPricePer1M:0,cachedInputPricePer1M:0,outputPricePer1M:0};
  const pair={model,provider:{protocol:'openai-compatible'}} as ModelPair;
  const seen:string[][]=[];
  const saved=new Map<string,unknown>();
  const journal={get:(_:string,k:string)=>saved.get(k),put:(_:string,k:string,v:unknown)=>saved.set(k,v)} as unknown as RunStore;
  const task={runtime:{runId:'a',requirement:{version:1,acceptance:Array.from({length:10},()=>({checks:[]}))}},
    preferences:{mode:'auto'},budgetCny:5,spentCny:0} as unknown as TaskRecord;
  const inference:Inference=async (role,_p,_title,system,user,_images,alt,op,sources,effort)=>{
    seen.push([role,system,user,op,sources!.join(),String(alt?.length),effort??'default']);
    await new Promise(resolve=>setTimeout(resolve,5));
    return role+' solution';
  };
  const run=(time=2000000,browser=false)=>planPerspectives(task,journal,time,[pair,pair],inference,slot=>({
    text:'facts '+slot,sources:['file/original']}),browser);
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
it('does not attach extra inference to small, time constrained or token constrained tasks',async()=>{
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

it('defers ambiguous restrictions to workspace tool selection before eager attachment',()=>{
  for(const text of [
    '读取模板.json，新建完整命令行工具。禁止联网。生成的程序不能读写任何文件。',
    '按 api/v2.h 开发完整插件，禁止访问其他文件夹。\n## 程序限制\n1. 不能读写任何文件。不能访问本进程之外的进程。',
    '禁止网页搜索。禁止外部网络访问。参考 spec.md。',
  ])expect(requiresReadChoice(text),text).toBe(true);
  for(const text of [
    '参考 spec.md，但禁止读取任何文件。','不要联网，也不要读取 spec.md。',
    '完整程序。开发时不能读写任何文件。','不得访问其他目录，也请勿查看这个项目。',
    '禁止访问外网和本地文件。','不要读取其他文件和 notes.md。',
    '禁止访问其他文件夹的 README.md，不要读当前目录。',
  ])expect(requiresReadChoice(text),text).toBe(true);
});

it('separates decisions from implementation for timed UI work without downgrading untimed design or algorithm work',async()=>{
  const timed=scenario();
  timed.task.preferences!.timeoutMs=3600000;
  await timed.run(3490000,true);
  expect(timed.seen.map(o=>o[6])).toEqual(['low','low']);
  for(const row of timed.seen){
    expect(row[1]).toContain('interfaces');
    expect(row[1]).toContain('checks');
    expect(row[1]).not.toMatch(/最多.{0,5}字/);
  }
  const unrestricted=scenario();
  await unrestricted.run(Infinity,true);
  expect(unrestricted.seen.map(o=>o[6])).toEqual(['default','default']);
  const program=scenario();
  program.task.preferences!.timeoutMs=3600000;
  await program.run();
  expect(program.seen.map(o=>o[6])).toEqual(['default','default']);
});

it('keeps two independent perspectives on a single free lane when both fit sequentially',async()=>{
  const s=scenario();
  s.model.maxConcurrency=1;
  const pending=s.run(55*60000,true);
  expect(s.seen.map(row=>row[0])).toEqual(['right_arm']);
  const result=await pending;
  expect(s.seen.map(row=>row[0])).toEqual(['right_arm','left_arm']);
  expect(s.seen[1][2]).toBe('facts left_arm');
  expect(s.seen[1][4]).toBe('file/original');
  expect(await s.run(1,true)).toEqual(result);
  expect(result.map(note=>note.text)).toEqual(['right_arm solution','left_arm solution']);
  expect(s.seen).toHaveLength(2);
  for(const restriction of ['price','tokens','size','time']){
    const blocked=scenario();
    blocked.model.maxConcurrency=1;
    if(restriction==='price')blocked.model.outputPricePer1M=1;
    if(restriction==='tokens')blocked.task.preferences!.tokenLimit=200000;
    if(restriction==='size')blocked.task.runtime!.requirement!.acceptance=[];
    expect(await blocked.run((restriction==='time'?35:55)*60000)).toEqual([]);
    expect(blocked.seen).toHaveLength(0);
  }
});
