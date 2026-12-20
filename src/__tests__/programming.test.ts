// @vitest-environment node
import { afterEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { codingRequest, automaticProject, structuralStep, checkProjectFiles, graphCapacity } from '../../server/programming';
import type { ModelConfig, TaskRecord } from '../types/domain';
import { INITIAL_MODELS } from './models';

const roots:string[]=[];
afterEach(()=>{for(const dir of roots.splice(0))fs.rmSync(dir,{recursive:true,force:true});});
function fixture(){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'project-'));
  roots.push(dir);
  const task={
    mode:'frankenstein',workspacePath:dir,
    runtime:{tier:'turbo'},
    alignment:{constraints:{network:'forbidden',commands:'forbidden',browser:'permitted'},routing:{},
      request:'请在当前项目从零开发一个完整的网页应用，支持编辑、搜索、版本回退、撤销和导出。',remember:[]},
    brief:{openQuestions:[],acceptanceCriteria:[{id:'C1',text:'成果',checks:[
      {kind:'diff',target:'index.html',operation:'create'},
      {kind:'browser',entry:'index.html',visualReview:true}]}]},
  } as unknown as TaskRecord;
  return {dir,task,ok:()=>automaticProject(task,[],['index.html'])};
}

it('distinguishes substantial software requests from ordinary edits, analysis and explicit mode choices',()=>{
  const {task}=fixture();
  const long='编写一个命令行程序。'+('数据源和命令输出格式请遵守兼容性约定。'.repeat(60));
  expect(codingRequest(task,long)).toBe(true);
  expect(codingRequest(task,task.alignment!.request)).toBe(true);
  expect(codingRequest(task,'请在本地代码改一个变量。')).toBe(false);
  expect(codingRequest(task,'我只要分析，不要写代码。'+long)).toBe(false);
  expect(codingRequest(task,'撰写完整的项目说明文档。'.repeat(120))).toBe(false);
  task.preferences={mode:'fast'};
  expect(codingRequest(task,long)).toBe(false);
});
it('permits only agreed new entries and refuses ambiguous side effects before automatic planning',()=>{
  const {task,dir,ok}=fixture();
  expect(ok()).toBe(true);
  expect(automaticProject(task,['AGENTS.md'],['index.html'])).toBe(false);
  expect(automaticProject(task,[],['other.html'])).toBe(false);
  task.runtime!.tier='review'; expect(ok()).toBe(false);
  task.runtime!.tier='turbo';
  task.brief.openQuestions.push('Which directory?'); expect(ok()).toBe(false);
  task.brief.openQuestions=[];
  task.alignment!.constraints!.network='permitted'; expect(ok()).toBe(false);
  task.alignment!.constraints!.network='forbidden';
  task.brief.acceptanceCriteria[0].checks!.push({kind:'command',id:'xxx',command:'npm install'});
  expect(ok()).toBe(false);
  task.brief.acceptanceCriteria[0].checks!.pop();
  fs.writeFileSync(path.join(dir,'index.html'),'user');
  expect(ok()).toBe(false);
});
it('enforces the actual planned file set, explicit narrow scope and read-only project inputs',()=>{
  const {dir}=fixture();
  const project={entries:['main.rs'],newOnly:true,single:false};
  fs.writeFileSync(path.join(dir,'data.rs'),'original');
  checkProjectFiles(project,dir,['main.rs','modules/io.rs']);
  for(const paths of [['main.rs','data.rs'],['hidden.ts'],['main.rs','.git/config'],['main.rs','../bad'],
    ['main.rs','setup.sh'],['main.rs','AGENTS.md'],['main.rs','src/.hooks/a.js']]){
    expect(()=>checkProjectFiles(project,dir,paths)).toThrow();
  }
  expect(()=>checkProjectFiles({...project,single:true},dir,['main.rs','io.rs'])).toThrow();
  expect(fs.readFileSync(path.join(dir,'data.rs'),'utf8')).toBe('original');
});
it('honors model, worker and user budget limits when deciding how many workers to admit',()=>{
  const {task}=fixture();
  task.spentCny=0;
  task.budgetCny=20;
  const model=(id:string,n:number):ModelConfig=>({...INITIAL_MODELS[0],id,providerId:id,modelId:id,
    maxConcurrency:n,inputPricePer1M:null,outputPricePer1M:null});
  const a=model('a',4),b=model('b',1);
  expect(graphCapacity(task,a,b)).toEqual({workers:5,parallelism:{right_arm:4,left_arm:1}});
  expect(graphCapacity(task,a,b,1).workers).toBe(1);
  expect(graphCapacity(task,a,a).workers).toBeLessThanOrEqual(4);
  task.preferences={tokenLimit:500};
  expect(graphCapacity(task,a,b).workers).toBe(1);
});

it('overlaps separate roles within one shared, unpriced model queue only when it has spare concurrency',async()=>{
  const {canOverlap}=await import('../../server/budget');
  const {task}=fixture();
  const a={...INITIAL_MODELS[0],maxConcurrency:4,inputPricePer1M:null,outputPricePer1M:null};
  expect(canOverlap(task,a,a)).toBe(true);
  expect(canOverlap(task,a,{...a,maxConcurrency:1})).toBe(false);
  expect(canOverlap(task,a,{...a,id:'other'})).toBe(false);
  expect(canOverlap(task,a,{...a,inputPricePer1M:20})).toBe(false);
  task.preferences={tokenLimit:80000};
  expect(canOverlap(task,a,a)).toBe(false);
});

it('repairs an unambiguous criterion index but never accepts a missing or unknown requirement',async()=>{
  const {dir}=fixture();
  const {compileGraph}=await import('../../server/dag');
  const {sizeCodingNodes}=await import('../../server/programming');
  const project={entries:['app.ts'],newOnly:true,single:true};
  const graph=(acceptance:unknown[])=>{
    const ids=['C1','C2','C3'];
    return compileGraph(sizeCodingNodes([{id:'entry',owner:'right_arm',input:'req',output:'software',
      files:project.entries,contract:'API',acceptance}],project,ids,4,90000),dir,4,ids);
  };
  expect(graph(['C1',2,'3'])[0].acceptance).toEqual(['C1','C2','C3']);
  for(const ids of [['C1',2],['C1','C2','C3','C77'],['C1',2,'3.0'],['C1',true,3],['C1','2',-3]])
    expect(()=>graph(ids)).toThrow();
});

it('saves fast reasoning for extracting data and mapping UI actions without weakening design or judgement',()=>{
  for(const op of ['alignment/extract','alignment/review','alignment/extract/repair','integration/ab-20/0/walk/K7'])
    expect(structuralStep(op)).toBe(true);
  for(const op of ['design/alternative','review-plan','plan/0','execute/1/main/read/1/0','blind/walk/01','integration/id/2/experience'])
    expect(structuralStep(op)).toBe(false);
});
