// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, beforeEach, afterEach } from 'vitest';
import { FrankensteinDatabase } from '../../server/db';
import { newBoard } from '../../server/lifecycle';
import { workspaceRevision } from '../../server/snapshots';
import { bindEvidence } from '../../server/evidence';
import { transition } from '../../server/knowledge';
import { calibration, pairs, profiles, historyAdjustment, modelVersion } from '../../server/learning';
import { validateRecipe } from '../../server/recipes';
import type { SecretVault } from '../../server/keychain';
import type { Observation } from '../types/learning';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';
import type { TaskRecord } from '../types/domain';

let root:string, project:string, other:string, db:FrankensteinDatabase;
const vault = { redact:(s:string)=>s } as SecretVault;
const model=INITIAL_MODELS[0];
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'knowledge-test-'));
  project=path.join(root,'project'); other=path.join(root,'other');
  fs.mkdirSync(project); fs.mkdirSync(other);
  db=new FrankensteinDatabase(path.join(root,'data'),project);
  db.saveModels(INITIAL_MODELS);
});
afterEach(()=>{ db.close();fs.rmSync(root,{recursive:true,force:true}); });

function taskFor(request='写一个程序') {
  const task:TaskRecord={...structuredClone(INITIAL_TASKS[0]),workspacePath:project};
  const board=task.runtime=newBoard(task,request,project,workspaceRevision(project));
  board.publishedRevision=board.workspaceRevision;
  const binding={ candidateId:board.runId,requirementVersion:1,workspaceRevision:board.workspaceRevision,
    verifiedAt:new Date().toISOString() };
  task.delivery={ mode:'standard', tier:'auto', maxWaves:2, selected:board.runId, candidates:[{
    id:board.runId, wave:1,passed:true, score:90,blockers:[],checks:[],authors:[model.modelId],
    kind:'original',confidence:0.7, tokens:120, costCny:0.2,durationMs:100,
    evidence:bindEvidence([{id:'E1',kind:'command',command:'node --check code.js',label:'展示命令',log:'ok',ok:true,exitCode:0}],binding),
  }] };
  return task;
}
it('only stores explicit lasting preferences, supports edit, disable and deletion without leaking across projects',()=>{
  const k=db.knowledge;
  k.captureUser(taskFor('本次要求蓝色，请使用旧版格式'),vault);
  expect(k.entries(project)).toHaveLength(0);
  const user=reusableTask('请长期记住：本项目使用中文。一次性结果是蓝色。');
  k.captureUser(user,vault);
  expect(k.entries(project)).toHaveLength(0);
  user.runtime!.requirement!.remember=['本项目使用中文'];
  k.captureUser(user,vault);
  const entry=k.entries(project)[0];
  expect(entry.text).toContain('中文');
  expect(entry.text).not.toContain('蓝色');
  expect(k.entries(other)).toHaveLength(0);
  expect(()=>k.edit(other,{action:'delete',id:entry.id},vault)).toThrow();
  k.edit(project,{action:'save',id:entry.id,text:'英文'},vault);
  expect(k.recall(project).user).toEqual(['英文']);
  k.edit(project,{action:'enable',id:entry.id,enabled:false},vault);
  expect(k.recall(project).user).toEqual([]);
  k.setEnabled(project,false);
  k.record(taskFor(),[model],vault);
  expect(k.inspect(project).profiles).toHaveLength(0);
  k.setEnabled(project,true);
  k.edit(project,{action:'delete',id:entry.id},vault);
  expect(k.entries(project)).toHaveLength(0);
});

it('keeps unsuccessful observations local, restricts recall to a compatible version and uses distinct evidence',()=>{
  const k=db.knowledge;
  expect(transition(0,1,false)).toBe('observation');
  expect(transition(2,1,false)).toBe('degraded');
  expect(transition(2,3,false)).toBe('invalid');
  const first=taskFor();
  k.record(first,[model],vault);
  k.record(first,[model],vault);
  expect(k.recall(project,taskFor()).experience).toEqual([]);
  expect(k.recipes(project)).toEqual([]);
  k.record(taskFor(),[model],vault);
  expect(k.recall(project,taskFor()).experience).toHaveLength(1);
  expect(k.recipes(project)[0].state).toBe('candidate');
  expect(k.observations(project)).toHaveLength(2);
  fs.writeFileSync(path.join(project,'version.txt'),'changed');
  expect(k.recall(project,taskFor()).experience).toEqual([]);
  expect(k.inspect(other).profiles).toEqual([]);
});

it.runIf(process.platform==='darwin')('requires static, isolated and regression checks plus permission review before versioned activation and rollback',async()=>{
  const k=db.knowledge;
  const repeat=()=>{ k.record(taskFor(),[model],vault); k.record(taskFor(),[model],vault); };
  repeat();
  const v1=k.recipes(project)[0];
  expect(()=>validateRecipe({...v1,file:'../bad'},project)).toThrow();
  const apply=(action:string,version=1,approved=false)=>k.manageRecipe(project,{id:v1.id,action,version,approved},vault);
  await expect(apply('activate',1,true)).rejects.toThrow();
  await apply('test');
  await expect(apply('activate')).rejects.toThrow();
  await apply('activate',1,true);
  expect(k.recipes(project)[0].state).toBe('active');
  repeat();
  await apply('test',2);
  await apply('activate',2,true);
  expect(k.recipes(project).map(e=>e.state)).toEqual(['active','disabled']);
  await apply('rollback',1,true);
  expect(k.recipes(project).map(e=>e.state)).toEqual(['disabled','active']);
  await apply('disable');
  await apply('delete');
  expect(k.recipes(project).map(e=>e.version)).toEqual([2]);
});

it('computes measured Brier, ECE and complementary failures without pretending missing values are zeros',()=>{
  expect(calibration([])).toMatchObject({count:0,uncertain:true,brier:null,ece:null});
  const sample=calibration([{confidence:0.8,objective:true},{confidence:0.2,objective:false},{confidence:1,objective:null}]);
  expect(sample.brier).toBeCloseTo(0.04);
  expect(sample.ece).toBeCloseTo(0.2);
  expect(sample.uncertain).toBe(true);
  const rows=Array.from({length:12},(_,i)=>['a','b'].map((version,j)=>({
    version,model:version,run:String(i),role:'execution',objective:(i+j)%2===0,
    confidence:null,delivered:true,category:'code',difficulty:'standard',defects:[],tokens:120,
    cost:null,elapsed:1,window:1024,reworks:0,
  } as unknown as Observation))).flat();
  expect(pairs(rows)[0]).toMatchObject({count:12,failedTogether:0,correlation:-1,complement:1,uncertain:false});
  expect(profiles(rows)[0]).toMatchObject({samples:12,avgCost:null});
  expect(historyAdjustment(model,taskFor(),rows)).toBe(0);
});

it('does not transfer prior performance to a changed version with the same catalog id',()=>{
  const changed={...model,version:'new-build'};
  db.saveModelSkillScore(model.id,{skillId:'greenfield_codegen',score:86,sampleCount:12,avgToolSuccess:0.8,
    avgLatencyMs:12,avgCostCny:0.4,effectiveWeight:5,updatedAt:new Date().toISOString()});
  expect(db.getRawModelSkillScores()[model.id]).toBeDefined();
  db.saveModels([changed]);
  expect(modelVersion(changed)).not.toBe(modelVersion(model));
  expect(db.getRawModelSkillScores()[model.id]).toBeUndefined();
});

it('requires two successes for the exact new check and file, even if another method is verified',()=>{
  const k=db.knowledge;
  k.record(taskFor(),[model],vault);
  const addJson=(differentBatch=false)=>{
    const task=taskFor();
    const candidate=task.delivery!.candidates[0];
    candidate.evidence.push(...bindEvidence([{id:'E2',label:'改动',target:'fresh.json',observation:{jsonValid:true},kind:'diff',ok:true,log:'file\n{}\n变更片段\n'}],
      {candidateId:candidate.id,workspaceRevision:task.runtime!.workspaceRevision,requirementVersion:1,
        verifiedAt:differentBatch ? '2001-01-01T00:00:00.000Z' : candidate.evidence[0].verifiedAt!}));
    k.record(task,[model],vault);
  };
  addJson(true);
  expect(k.recipes(project)).toHaveLength(0);
  addJson();
  expect(k.recipes(project).map(r=>r.kind)).toEqual(['syntax']);
  addJson();
  expect(k.recipes(project).some(r=>r.kind==='json')).toBe(true);
});

it('isolates project scores, disabled learning and a removed then re-added version',()=>{
  const score={skillId:'greenfield_codegen' as const,score:80,sampleCount:19,avgToolSuccess:0.8,
    avgLatencyMs:12,avgCostCny:0.4,effectiveWeight:5,updatedAt:new Date().toISOString()};
  db.saveModelSkillScore(model.id,score);
  db.knowledge.saveScore(project,model,score);
  expect(db.getRawModelSkillScores(project)[model.id].greenfield_codegen).toMatchObject({sampleCount:19});
  expect(db.getRawModelSkillScores(other)).toEqual({});
  db.knowledge.setEnabled(project,false);
  expect(db.getRawModelSkillScores(project)).toEqual({});
  db.knowledge.setEnabled(project,true);
  db.saveModels([]);
  db.saveModels([{...model,version:'v2'}]);
  expect(db.getRawModelSkillScores()[model.id]).toBeUndefined();
  expect(db.getRawModelSkillScores(project)[model.id]).toBeUndefined();
});

it('attributes identical model names to the provider that actually executed the task',()=>{
  const task=taskFor();
  const actual={...model,id:'other:actual',providerId:'other'};
  task.delivery!.candidates[0].authorIds=[actual.id];
  db.knowledge.record(task,[model,actual],vault);
  expect(db.knowledge.observations(project)[0].model).toBe(actual.id);
});

it('only installs approved declarative project releases and rolls back without crossing model versions',async()=>{
  const {parseStrategy, releaseVersion}=await import('../../server/strategy');
  const versions=[modelVersion(model)];
  expect(()=>parseStrategy({workers:3} as never,versions)).toThrow();
  expect(()=>parseStrategy({preferred:{torso:'unregistered'}},versions)).toThrow();
  expect(()=>parseStrategy({skipReview:true} as never,versions)).toThrow();
  const base={models:versions,discovery:'a'.repeat(64),holdout:'b'.repeat(64),regression:'c'.repeat(64),source:'d'.repeat(64)};
  const release=(contextItems:number)=>{
    const data={...base,settings:{contextItems,recall:'off' as const}};
    return {...data,version:releaseVersion(data)};
  };
  const a=release(12),b=release(27);
  const store=db.strategies;
  expect(()=>store.change(project,null,'invalid',a)).toThrow();
  expect(()=>store.change(project,null,a.version,{...a,settings:{review:'always'}})).toThrow();
  store.change(project,null,a.version,a);
  expect(store.select(project,[model])).toMatchObject({settings:{contextItems:12}});
  expect(store.select(other,[model])).toBeUndefined();
  expect(store.select(project,[{...model,version:'upgraded'}])).toBeUndefined();
  expect(()=>store.change(project,null,b.version,b)).toThrow();
  store.change(project,a.version,b.version,b);
  store.change(project,b.version,a.version,a.version);
  const task=taskFor();
  db.knowledge.edit(project,{action:'save',text:'偏好中文'},vault);
  task.runtime!.strategyProfile=store.select(project,[model]);
  expect(db.deliveryMemory(project,task).user).toEqual([]);
  expect(task.runtime!.strategyProfile?.version).toBe(a.version);
  store.change(project,a.version,'disabled',null);
  expect(store.history(project)).toHaveLength(4);
  expect(store.current(project)).toBeUndefined();
  expect(()=>store.change(other,null,b.version,b.version)).toThrow();
});

it.each(['syntax','json'] as const)('learns a literal %s check across revisions while preserving each origin and downgrading failures', kind=>{
  const k=db.knowledge;
  const make=(ok=true)=>{
    const task=taskFor();
    const c=task.delivery!.candidates[0];
    c.passed=ok;
    if (!ok) c.blockers=['invalid'];
    const evidence=kind==='json'?{id:'E1',kind:'diff' as const,label:'文案',target:'settings.json',observation:{jsonValid:ok},ok,log:'file\n'+(ok?'{"a":1}':'{')+'\n变更片段\n'}:
      {...c.evidence[0],ok,exitCode:ok?0:1};
    c.evidence=bindEvidence([evidence],{candidateId:c.id,requirementVersion:1,
      workspaceRevision:task.runtime!.workspaceRevision,verifiedAt:new Date().toISOString()});
    return task;
  };
  const a=make();
  k.record(a,[model],vault);
  fs.writeFileSync(path.join(project,'new.txt'),'different revision');
  expect(k.recall(project,make()).experience).toEqual([]);
  const b=make();
  k.record(b,[model],vault);
  expect(k.recipes(project)).toHaveLength(1);
  expect(k.recipes(project)[0].kind).toBe(kind);
  expect(k.recipes(project)[0].origins?.map(o=>o.version)).toEqual([b.runtime!.workspaceRevision,a.runtime!.workspaceRevision]);
  expect(k.recall(project,make()).experience).toHaveLength(1);
  k.record(a,[model],vault);
  expect(k.entries(project).find(e=>e.kind==='experience')).toMatchObject({state:'verified',successes:2});
  k.record(make(false),[model],vault);
  expect(k.entries(project).find(e=>e.kind==='experience')).toMatchObject({state:'degraded',successes:2,failures:1});
  expect(k.recall(project,make()).experience).toHaveLength(0);
});

it('does not promote tampered evidence or combine dissimilar constraints',()=>{
  const k=db.knowledge;
  const a=taskFor();
  k.record(a,[model],vault);
  const b=taskFor();
  b.runtime!.tier='turbo';
  k.record(b,[model],vault);
  expect(k.recipes(project)).toHaveLength(0);
  const bad=taskFor();
  bad.delivery!.candidates[0].evidence[0].log='changed after binding';
  k.record(bad,[model],vault);
  expect(k.recipes(project)).toHaveLength(0);
  expect(k.recall(project,taskFor()).experience).toEqual([]);
});

it('uses the proved choice for ranking and learning without treating a waived command as a defect', async () => {
  const { assess, rankReports } = await import('../../server/delivery');
  const { qualifies } = await import('../../server/evidence');
  const { measurableOutcome, objective } = await import('../../server/learning');
  const task = reusableTask();
  const spec = task.runtime!.requirement!;
  spec.schemaVersion = 2;
  spec.constraints = { commands: 'permitted', browser: 'forbidden', network: 'forbidden' };
  spec.routing = {};
  spec.acceptance = [{ id: 'C1', text: '任选一种检查', met: false, checks: [
    { id: 'K1', kind: 'command', command: 'node --check a.js', anyOf: 'syntax' },
    { id: 'K2', kind: 'command', command: 'node --check b.js', anyOf: 'syntax' },
  ] }];
  const report = task.delivery!.candidates[0];
  const binding = { candidateId: report.id, requirementVersion: spec.version,
    workspaceRevision: spec.workspaceRevision, verifiedAt: new Date().toISOString() };
  const evidence = bindEvidence([
    { id: 'E1', kind: 'command', ok: false, exitCode: 1, command: 'node --check a.js', checkIds: ['K1'], log: '', label: 'A' },
    { id: 'E2', kind: 'command', ok: true, exitCode: 0, command: 'node --check b.js', checkIds: ['K2'], log: '', label: 'B' },
  ], binding);
  const result = assess(spec.acceptance, JSON.stringify({ passed: true, blockers: [], score: 95,
    checks: [{ id: 'C1', status: 'passed', evidence: ['E2'] }] }), evidence);
  Object.assign(report, binding, result, { evidence, checks: result.checks.map(row => ({ ...row, ...binding })) });
  expect(qualifies(report, spec.acceptance, spec.version)).toBe(true);
  expect(objective(report, task)).toBe(true);
  expect(rankReports(report, { ...report, id: 'other', score: 80, evidence: evidence.slice(1) })).toBeLessThan(0);
  db.knowledge.record(task, [model], vault);
  expect(db.knowledge.entries(project).find(e => e.kind === 'experience')?.method).toBe('node --check b.js');
  report.evidence = bindEvidence([...evidence, { ...evidence[0], id: 'E3', checkIds: [], command: 'node test.js' }], binding);
  expect(qualifies(report, spec.acceptance, spec.version)).toBe(false);
  expect(measurableOutcome(report, spec)).toBe(false);
});

it('excludes incomplete versioned results and unconfirmed supplemental reviews from learning', async () => {
  const { observe } = await import('../../server/learning');
  const { assess } = await import('../../server/delivery');
  const task = reusableTask('只核对命令退出码');
  const board = task.runtime!;
  const spec = board.requirement!;
  spec.schemaVersion = 2;
  spec.constraints = { commands: 'permitted', browser: 'forbidden', network: 'forbidden' };
  spec.routing = {};
  spec.acceptance = [{ id: 'C1', text: '命令通过', met: false, checks: [
    { id: 'K1', kind: 'command', command: 'node --version' },
  ] }];
  const candidate = task.delivery!.candidates[0];
  const reviewer = INITIAL_MODELS[1];
  const binding = { candidateId: candidate.id, requirementVersion: spec.version,
    workspaceRevision: board.workspaceRevision, verifiedAt: new Date().toISOString() };
  const evidence = bindEvidence([{ id: 'E1', kind: 'command', ok: true, exitCode: 0,
    command: 'node --version', checkIds: ['K1'], log: 'irrelevant', label: '任意描述' }], binding);
  const result = assess(spec.acceptance, JSON.stringify({ passed: true, blockers: [],
    checks: [{ id: 'C1', status: 'passed', evidence: ['E1'] }] }), evidence);
  Object.assign(candidate, binding, result, { evidence, reviewer: reviewer.id,
    checks: result.checks.map(row => ({ ...row, ...binding })) });
  const operation = 'blind/' + candidate.id;
  task.ledger = ['execute/1/main/0', operation, operation + '/supplement'].map((op, i) => ({
    type: 'usage', operation: op, modelId: i ? reviewer.id : model.id, runId: board.runId,
    model: i ? reviewer.name : model.name, seq: i + 1, time: '1', actor: 'test', tokens: 20, costCny: 0, detail: '',
  }));
  const observations = () => observe(task, [model, reviewer]);
  expect(observations()).toMatchObject([{ role: 'execution', objective: true }, { role: 'review', tokens: 40 }]);
  task.ledger[2].identityUnconfirmed = true;
  expect(observations().map(row => row.role)).toEqual(['execution']);
  task.ledger[2].identityUnconfirmed = false;
  candidate.verifiedAt = undefined;
  expect(observations()).toEqual([]);
  candidate.verifiedAt = binding.verifiedAt;
  candidate.checks[0].checkResults![0].status = 'failed';
  expect(observations()).toEqual([]);
  candidate.checks[0].checkResults = undefined;
  expect(observations()).toEqual([]);
});

it('does not score a reviewer using an unrelated zero exit or an unconfirmed executor',async()=>{
  const {observe}=await import('../../server/learning');
  const task=taskFor();
  const candidate=task.delivery!.candidates[0];
  const reviewer=INITIAL_MODELS[1];
  candidate.reviewer=reviewer.id;
  candidate.reviewAccepted=false;
  candidate.checks=[{id:'C1',text:'单元测试通过',requires:'command',met:false,checks:[{kind:'command',command:'pnpm test',id:'K1'}]}];
  const setCommand=(command:string,exitCode:number)=>{
    candidate.evidence=bindEvidence([{id:'E1',kind:'command',label:command,command,checkIds:['K1'],ok:!exitCode,exitCode,log:'measured'}],
      {candidateId:candidate.id,requirementVersion:1,workspaceRevision:task.runtime!.workspaceRevision,
        verifiedAt:new Date().toISOString()});
    return observe(task,[model,reviewer]);
  };
  expect(setCommand('node --version',0)).toMatchObject([{role:'execution',objective:null}]);
  expect(setCommand('node --check code.js',0)).toMatchObject([{role:'execution',objective:null}]);
  expect(setCommand('pnpm test',1)).toMatchObject([{role:'execution',objective:false},{role:'review',delivered:true}]);
  expect(setCommand('pnpm test',0)).toMatchObject([{role:'execution',objective:true},{role:'review',delivered:false}]);
  task.ledger=[{type:'usage',operation:'execute/1/main/0',modelId:model.id,runId:task.runtime!.runId,
    model:model.name,identityUnconfirmed:true,seq:1,time:'1',actor:'main',tokens:40,costCny:null,detail:'mismatch'}];
  expect(setCommand('pnpm test',0).map(r=>r.role)).toEqual(['review']);
  task.ledger[0].identityUnconfirmed=false;
  task.ledger[0].outcomeUnknown=true;
  expect(setCommand('pnpm test',0).map(r=>r.role)).toEqual(['review']);
});

it.each([124,126,127,130,-1])('keeps interrupted verification (%i) out of ability and experience outcomes', exitCode=>{
  const k=db.knowledge;
  k.record(taskFor(),[model],vault);
  k.record(taskFor(),[model],vault);
  const before=k.observations(project);
  const learned=k.entries(project).find(e=>e.kind==='experience');
  const task=taskFor();
  const result=task.delivery!.candidates[0];
  result.passed=false;
  result.evidence=bindEvidence([{...result.evidence[0],ok:false,exitCode,blocked:exitCode===126}],
    {candidateId:result.id,requirementVersion:1,workspaceRevision:task.runtime!.workspaceRevision,
      verifiedAt:new Date().toISOString()});
  k.record(task,[model],vault);
  expect(k.observations(project)).toEqual(before);
  expect(k.entries(project).find(e=>e.kind==='experience')).toEqual(learned);
  expect(k.entries(project).some(e=>e.kind==='project' && e.source===task.runtime!.runId)).toBe(true);
});

function reusableTask(request='写一个程序', constraints:string[]=[]) {
  const task=taskFor(request);
  const board=task.runtime!;
  board.tier='sandbox';
  board.requirement={request,version:1,workspace:project,workspaceRevision:board.workspaceRevision,
    confirmedAt:new Date().toISOString(),digest:'test',acceptance:[],
    intent:{what:request,why:'',how:[],preferences:[],constraints}};
  const c=task.delivery!.candidates[0];
  c.evidence=bindEvidence([{id:'E1',kind:'diff',label:'文案',target:'settings.json',observation:{jsonValid:true},ok:true,
    log:'file\n{"a":1}\n变更片段\n'}],{candidateId:c.id,requirementVersion:1,
    workspaceRevision:board.workspaceRevision,verifiedAt:new Date().toISOString()});
  return task;
}

it('binds an approved check to the exact project, category, tier and constraints on dispatch and resume',async()=>{
  const k=db.knowledge;
  const make=()=>reusableTask('写一个程序',['保留接口','只改配置']);
  k.record(make(),[model],vault);
  k.record(make(),[model],vault);
  const [recipe]=k.recipes(project);
  expect(recipe.scope?.tier).toBe('sandbox');
  expect(k.activeRecipes(make())).toHaveLength(0);
  await k.manageRecipe(project,{action:'test',id:recipe.id,version:1},vault);
  await k.manageRecipe(project,{action:'activate',id:recipe.id,version:1,approved:true},vault);
  const original=make();
  expect(k.activeRecipes(original)).toHaveLength(1);
  k.freezeRecall(original,db.runs,k.recallEntries(project,original));
  const active=k.activeRecipes(original,db.runs);
  expect(active[0]).toMatchObject({state:'active',kind:'json'});
  const varied=make();
  varied.runtime!.tier='turbo';
  const elsewhere=make();
  elsewhere.runtime!.workspace=other;
  const changed=make();
  changed.runtime!.originalRequest='修复页面上的 CSS 与 WebGL 渲染错误';
  expect(k.activeRecipes(changed)).toHaveLength(1);
  changed.runtime!.requirement!.routing={requiredSkills:['visual_webgl_ui']};
  for (const task of [varied,elsewhere,changed,reusableTask()]) {
    expect(k.activeRecipes(task)).toEqual([]);
  }
  expect(k.recall(project,varied).experience).toEqual([]);
  expect(k.recall(project,reusableTask()).experience).toEqual([]);
  expect(k.activeRecipes(reusableTask('写一个程序',['只改配置','保留接口']))).toHaveLength(1);
  const { Snapshots }=await import('../../server/snapshots');
  const { collectEvidence }=await import('../../server/verification');
  const pool=new Snapshots(project);
  try {
    for(const value of ['{','{"a":2}']) {
      const dir=pool.fork();
      fs.writeFileSync(path.join(dir,'settings.json'),value);
      const used:string[]=[];
      const evidence=await collectEvidence(pool,dir,undefined,pool.diff(dir),{commands:[],browser:false,noCommands:true,
        replay:false,recipes:active},{workspacePath:project,roleTitle:'验证',modelName:'本地',vault,
          requestPermission:async()=>false,mode:original.mode,rules:[],touchedFiles:new Set(),
          taskApprovedResources:new Set(),activeTier:'sandbox',signal:new AbortController().signal},
        root,async()=>{},undefined,key=>used.push(key));
      expect(used).toEqual(['json settings.json v1']);
      expect(evidence.find(e=>e.recipe)).toMatchObject({ok:value!=='{',jsonAttempted:true});
    }
  } finally {pool.close();}
  original.runtime!.tier='review';
  expect(()=>k.activeRecipes(original,db.runs)).toThrow(/已变更/);
});

it('does not resurrect deleted versions from old or replayed sources',async()=>{
  const k=db.knowledge;
  const record=(t=reusableTask())=>{k.record(t,[model],vault);return t;};
  const a=record();
  const b=record();
  const [first]=k.recipes(project);
  record();
  await k.manageRecipe(project,{action:'delete',id:first.id,version:1},vault);
  record(a);record(b);
  const c=record();
  expect(k.recipes(project)).toEqual([]);
  const d=record();
  const [next]=k.recipes(project);
  expect(next).toMatchObject({id:first.id,version:2,state:'candidate',evidence:[d.runtime!.runId,c.runtime!.runId]});
  await expect(k.manageRecipe(project,{action:'disable',id:first.id,version:1},vault)).rejects.toThrow(/不存在/);
  expect(()=>validateRecipe({...next,scope:{...next.scope!,tier:'turbo'}},project)).toThrow();
});

it('never generates a reusable command or parsed JSON fact from display text alone',()=>{
  for(let i=0;i<2;i++) {
    const task=taskFor();
    const c=task.delivery!.candidates[0];
    c.evidence=bindEvidence([
      {id:'E1',kind:'command',label:'node --check app.js',log:'ok',exitCode:0,ok:true},
      {id:'E2',kind:'diff',label:'pretend.json',log:'file\n{}\n变更片段\n',ok:true}
    ],{candidateId:c.id,requirementVersion:1,workspaceRevision:task.runtime!.workspaceRevision,verifiedAt:new Date().toISOString()});
    db.knowledge.record(task,[model],vault);
  }
  expect(db.knowledge.recipes(project)).toEqual([]);
});
