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

it('binds in-place edits to explicit, fully read user targets and keeps other paths read-only',()=>{
  const {task,dir}=fixture();
  const targets=['index.html','ui.js'];
  for(const file of [...targets,'guide.md','untouched.js'])fs.writeFileSync(path.join(dir,file),'original');
  const first=task.brief.acceptanceCriteria[0].checks![0];
  if(first.kind==='diff')first.operation='modify';
  task.brief.acceptanceCriteria[0].checks!.push({id:'C2.1',kind:'diff',target:'ui.js',operation:'modify'});
  function can(request:string,read=targets){
    task.alignment!.request=request+'。完善完整的网页应用，按 guide.md 实现界面功能。';
    return automaticProject(task,[],targets,undefined,read);
  }
  expect(can('请只修改 index.html 和 ui.js')).toBe(true);
  expect(can('按 guide.md，重构 `index.html`、`ui.js`')).toBe(true);
  expect(can('Edit index.html and ui.js')).toBe(true);
  expect(can('请只修改 index.html 和 ui.js',['index.html'])).toBe(false);
  for(const request of ['修改 index.html，参考 ui.js','不要修改 index.html 和 ui.js','按照 index.html 和 ui.js',
    '请只修改 index.html 和 ui.js。ui.js 保持不变','只修改 index.html、ui.js 和 untouched.js',
    '修改 other/index.html 和 ui.js','说明文档写着「修改 index.html 和 ui.js」','修改 index.html 和 ui.js，再推送到远程',
    '修改 index.html 和 ui.js，先等我确认','只修改 index.html 和 ui.js.old'])
    expect(can(request),request).toBe(false);
  const project={entries:targets,newOnly:false,single:false,editOnly:true};
  checkProjectFiles(project,dir,targets);
  expect(()=>checkProjectFiles(project,dir,[...targets,'extra.js'])).toThrow();
  expect(()=>checkProjectFiles(project,dir,[...targets,'guide.md'])).toThrow();
  fs.unlinkSync(path.join(dir,'ui.js'));
  fs.symlinkSync(path.join(dir,'untouched.js'),path.join(dir,'ui.js'));
  expect(can('修改 index.html 和 ui.js')).toBe(false);
  expect(()=>checkProjectFiles(project,dir,targets)).toThrow();
});

it('detects substantial work in a named local specification without using it as a source of authority',async()=>{
  const {guidedProject}=await import('../../server/programming');
  const {task}=fixture();
  const guide=['# API','# 事件顺序','# 数据结构','# 边界'].map(h=>h+'\n'+('这是必须始终保持的模块约定。'.repeat(35))).join('\n');
  const request='按 docs/spec.md 改 index.html 和 ui.js。';
  const local={complete:true,files:['docs/spec.md','index.html','ui.js'],observations:[guide,'current','code']};
  expect(guidedProject(task,request,local)).toBe(true);
  expect(guidedProject(task,'讨论一下这个文档',local)).toBe(false);
  expect(guidedProject(task,'按 docs/missing.md 改 index.html 和 ui.js。',local)).toBe(false);
  expect(guidedProject(task,request,{...local,complete:false})).toBe(false);
  expect(guidedProject(task,request,{...local,observations:['调整颜色','current','code']})).toBe(false);
  fs.writeFileSync(path.join(task.workspacePath!,'index.html'),'existing');
  task.alignment!.request=request;
  expect(automaticProject(task,[],['index.html'],undefined,['index.html'],true)).toBe(false);
});

it('uses the workspace to separate an adjacent instruction from a Chinese filename, with exact names taking precedence',async()=>{
  const {mentionedPaths}=await import('../../server/localInputs');
  const files=['说明.md','工具.py','单价.py','docs/说明.md'];
  expect(mentionedPaths('按说明.md 改 工具.py 和 单价.py',files)).toEqual(['说明.md','工具.py','单价.py']);
  expect(mentionedPaths('按照说明.md更新工具.py',files)).toEqual(['说明.md','工具.py']);
  expect(mentionedPaths('依据 docs/说明.md修改单价.py',files)).toEqual(['docs/说明.md','单价.py']);
  expect(mentionedPaths('按说明.md 改 工具.py',files.concat('按说明.md'))).toEqual(['按说明.md','工具.py']);
  expect(mentionedPaths('按说明.md 改 工具.py',['说明.md','改工具.py'])).toEqual(['说明.md','工具.py']);
  expect(mentionedPaths('参考文件：说明.md',files)).toEqual(['说明.md']);
});

it('allows semantic project edits only when the action, source readings and both requirements agree',()=>{
  const {task,dir}=fixture();
  const request='index.html 和 ui.js 保持同样的交互行为，按 guide.md 协同处理。';
  task.alignment!.request=request;
  const files=['index.html','ui.js'];
  for(const f of [...files,'other.js','guide.md'])fs.writeFileSync(path.join(dir,f),'original');
  const checks=task.brief.acceptanceCriteria[0].checks!;
  checks.splice(0,checks.length,...files.map((target,i)=>({id:'K'+i,kind:'diff' as const,target,operation:'modify' as const})));
  const choice={action:'project' as const,access:'named' as const,inputs:['guide.md'],targets:files,
      evidence:request,verify:'related' as const};
  const approved=[...files,...choice.inputs];
  expect(automaticProject(task,[],files,undefined,approved,false,choice)).toBe(true);
  for(const read of [files,['guide.md','ui.js'],[]])
    expect(automaticProject(task,[],files,undefined,read,false,choice)).toBe(false);
  for(const targets of [['ui.js'],[...files,'other.js'],['other.js','index.html']])
    expect(automaticProject(task,[],files,undefined,approved,false,{...choice,targets})).toBe(false);
  expect(automaticProject(task,[],files,undefined,approved,false,{...choice,action:'inspect'})).toBe(false);
});

it('uses a new deliverable agreed by the tool and both readers without requiring a particular verb',()=>{
  const {dir,task}=fixture();
  const request=task.alignment!.request='index.html に、貸出状況を確認できるページを用意してください。';
  const choice={action:'project' as const,access:'project' as const,inputs:[],targets:[],
    creates:['index.html'],evidence:request,verify:'related' as const};
  const ok=(c=choice)=>automaticProject(task,[],['index.html'],undefined,[],false,c);
  expect(codingRequest(task,request)).toBe(false);
  expect(codingRequest(task,request,false,choice)).toBe(true);
  expect(ok()).toBe(true);
  expect(ok({...choice,creates:['another.html']})).toBe(false);
  expect(ok({...choice,creates:[]})).toBe(false);
  expect(ok({...choice,evidence:'not the request'})).toBe(false);
  fs.writeFileSync(path.join(dir,'index.html'),'mine');
  expect(ok()).toBe(false);
});

it('locks the path set and operation of each entry across discovery, planning and delivery',()=>{
  const {task,dir}=fixture();
  const request=task.alignment!.request='按 notes.md 的要求更新 app.js 并新建 index.html。';
  const files=['app.js','index.html'];
  const reads=['app.js','notes.md'];
  for(const f of [...reads,'extra.js'])fs.writeFileSync(path.join(dir,f),'original');
  const checks=task.brief.acceptanceCriteria[0].checks!;
  checks.push({id:'K3',kind:'diff',target:'app.js',operation:'modify'});
  const choice={action:'project' as const,access:'named' as const,inputs:['notes.md'],targets:['app.js'],
    creates:['index.html'],evidence:request,verify:'related' as const};
  const ok=(c=choice,read=reads)=>automaticProject(task,[],files,undefined,read,false,c);
  expect(ok()).toBe(true);
  expect(automaticProject(task,[],files,undefined,reads)).toBe(false);
  for(const read of [['app.js'],['notes.md'],[]])expect(ok(choice,read)).toBe(false);
  for(const change of [{creates:[]},{creates:['extra.html']},{creates:['app.js']},
    {targets:[]},{targets:['extra.js']},{targets:['app.js','index.html']},{evidence:'更新 app.js'}])
    expect(ok({...choice,...change})).toBe(false);
  for(const veto of ['禁止新建文件。','Do not create files.','app.js 保持不变。']){
    task.alignment!.request=request+veto;
    expect(ok()).toBe(false);
  }
  task.alignment!.request=request;
  const diff=checks[0];
  if(diff.kind!=='diff')throw new Error('expected diff');
  for(const operation of [undefined,'modify','change'] as const){
    diff.operation=operation;
    expect(ok()).toBe(false);
  }
  const project={entries:files,single:false,newOnly:false,mixed:{modify:['app.js'],create:['index.html']}};
  expect(()=>checkProjectFiles(project,dir,[...files].reverse())).not.toThrow();
  for(const planned of [['app.js'],[...files,'extra.js'],[...files,'new.js'],[...files,'app.js']])
    expect(()=>checkProjectFiles(project,dir,planned)).toThrow();
  fs.writeFileSync(path.join(dir,'index.html'),'external user write');
  expect(()=>checkProjectFiles(project,dir,files)).toThrow();
  fs.unlinkSync(path.join(dir,'index.html'));
  fs.unlinkSync(path.join(dir,'app.js'));
  expect(()=>checkProjectFiles(project,dir,files)).toThrow();
});

it('uses a short review cycle only for a closed, small, non-visual change with one approved test',async()=>{
  const {shortProject}=await import('../../server/programming');
  const project={entries:['lib.js','main.js'],newOnly:false,single:false,editOnly:true};
  const requirements={
    request:'给 lib.js 和 main.js 接上同一份本地规则，跑 node --test。',
    acceptance:[{checks:[{kind:'diff',target:'lib.js'},{kind:'diff',target:'main.js'},
      {kind:'command',command:'node --test'}]}],
    constraints:{commands:'permitted',browser:'forbidden',network:'forbidden'},
  };
  const base=requirements as unknown as import('../types/runtime').FrozenRequirement;
  const refs=[{text:'small module'},{text:'small guide'}];
  expect(shortProject(project,base,refs,false)).toBe(true);
  expect(shortProject({...project,editOnly:false,newOnly:true},base,refs,false)).toBe(false);
  expect(shortProject(project,base,refs,true)).toBe(false);
  expect(shortProject(project,base,[{text:'x'.repeat(52000)}],false)).toBe(false);
  expect(shortProject({...project,entries:['a','b','c','d','e']},base,refs,false)).toBe(false);
  expect(shortProject(project,{...base,acceptance:[]},refs,false)).toBe(false);
  expect(shortProject(project,{...base,request:'x'.repeat(3000)},refs,false)).toBe(false);
  const checks=requirements.acceptance[0].checks;
  checks.push({kind:'command',command:'go test'});
  expect(shortProject(project,base,refs,false)).toBe(false);
  checks.pop();
  checks.push({kind:'browser',target:'index.html'});
  expect(shortProject(project,base,refs,false)).toBe(false);
});

it('admits two bounded same-model seats only with headroom left after previous calls',()=>{
  const {task}=fixture();
  const a={...INITIAL_MODELS[0],maxConcurrency:4,inputPricePer1M:0,outputPricePer1M:0,cachedInputPricePer1M:0,
    maxOutputTokens:64000};
  task.preferences={tokenLimit:100000};
  task.ledger=[{type:'usage',tokens:7000,estimatedInput:6500} as TaskRecord['ledger'][number]];
  expect(graphCapacity(task,a,a).workers).toBe(2);
  expect(graphCapacity(task,a,a,1).workers).toBe(1);
  expect(graphCapacity(task,a,{...a,maxConcurrency:1}).workers).toBe(1);
  expect(graphCapacity(task,a,{...a,outputPricePer1M:1}).workers).toBe(1);
  task.ledger[0].tokens=50000;
  expect(graphCapacity(task,a,a).workers).toBe(1);
});

it('auto-admits only independent identical assertions over agreed outputs and matching permissions',()=>{
  const {task}=fixture();
  const row=task.brief.acceptanceCriteria[0];
  const probe={kind:'fullstack',file:'index.html',width:800,height:560,handler:'save.mjs',url:'/api/entry',
    input:'#draft',click:'#commit',target:'#out',value:'SK71',beforeText:'Nothing',text:'Stored SK71',pointer:'/name',status:201} as const;
  const check={kind:'assertion' as const,probe};
  row.checks!.push({...check,id:'K3'},{kind:'diff',target:probe.handler,id:'K4',operation:'create'});
  const entries=[probe.file,probe.handler];
  const approved=()=>automaticProject(task,[],entries,undefined,[],false,undefined,[check]);
  expect(approved()).toBe(false);
  task.alignment!.constraints!.commands='permitted';
  expect(approved()).toBe(true);
  expect(automaticProject(task,[],entries)).toBe(false);
  expect(automaticProject(task,[],entries,undefined,[],false,undefined,[{...check,probe:{...probe,status:202}}])).toBe(false);
  task.alignment!.constraints!.browser='forbidden';
  expect(approved()).toBe(false);
  task.alignment!.constraints!.browser='permitted';
  row.checks!.pop();
  entries.pop();
  expect(approved()).toBe(false);
});
