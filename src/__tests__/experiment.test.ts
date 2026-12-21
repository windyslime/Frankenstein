// @vitest-environment node
import { fileReading } from './reading';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach,beforeEach,expect,it,vi } from 'vitest';
import { checkDisjoint, grid, readFreeze, register, validateExperiment, type Experiment, type Pack, type Pin } from '../../scripts/evaluation/registration';
import { cell, collect, importBill, observedFlow, readAttempt, runSeries } from '../../scripts/evaluation/trials';
import { controlReads, grade } from '../../scripts/evaluation/grader';
import { metrics } from '../../scripts/evaluation/report';
import { diagnostics } from '../../scripts/evaluation/cases';
import { fingerprint } from '../../scripts/evaluation/integrity';
import * as legacy from '../../scripts/legacyModels';

const pack: Pack = {
  cases:[{id:'simple',domain:'requirements',request:'将 x 设为 45 并保存为 answer.json 文件。',
    initial:{},criteria:[{label:'填写结果',file:'answer.json',kind:'json',pointer:'/x',expected:45}]}],
  controls:{simple:{positive:{'answer.json':'{"x":45}'},negative:{'answer.json':'{"x":54}'}}},
};
const budget = {budgetCny:1,timeoutMs:30000,tokenLimit:100000};
let root:string,dir:string,config:Experiment,server:http.Server;
let replies:string[],mode:string;
beforeEach(async()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'eval-fixture-'));
  dir=path.join(root,'experiment');
  mode='ok'; replies=[];
  vi.stubEnv('FRANK_EVAL_KEY_TEST','unit-test-secret-315');
  server=http.createServer((req,res)=>{
    let text='';
    req.on('data',chunk=>{ text+=chunk; });
    req.on('end',()=>{
      replies.push(text);
      const {model,messages}=JSON.parse(text);
      const system = String(messages[0].content);
      const blind = system.includes('独立核对清单') || system.includes('独立盲审');
      const review = mode === 'empty-review' ? {passed:true} : {
        passed:mode!=='negative', blockers:mode==='negative'?['缺少说明']:[],
        checks:[{id:'C1',status:mode==='negative'?'failed':'passed',evidence:['E1']}],
      };
      const scripted = blind ? review :
        system.includes('需求助手') ? {...fileReading('answer.json', '填写结果'), what:'输出 JSON'} :
        system.includes('工作台的主控') ? {message:'按已确认要求提交文件',continueTask:true,adjustmentRequested:false,
          assignments:[],executionMode:'standard',verificationCommands:[]} :
        system.includes('独立设计最小可复现检查') ? {commands:[]} :
        system.includes('独立决策审查') ? {approved:true,issues:[]} :
        system.includes('旧缺陷') ? {resolved:true,blockers:[]} : undefined;
      const delta = scripted ? {content:JSON.stringify(scripted)} : messages.some((m:{role:string})=>m.role==='tool') ? {content:'提交'} :
        {tool_calls:[{index:0,id:'write',function:{name:'write_file',arguments:JSON.stringify({
          path:'answer.json',content:'{"x":45}'})}}]};
      res.writeHead(200,{'content-type':'text/event-stream'});
      res.end('data: '+JSON.stringify({model:mode==='identity'?'wrong-model':model,choices:[{delta}],
        usage:{prompt_tokens:130,completion_tokens:50}})+'\n\n'+(mode==='partial'?'':'data: [DONE]\n\n'));
    });
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  // Exercise the historical grader with this test's own HTTP fixture only.
  // There is no environment flag to re-enable the retired production runner.
  const chat='http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1/chat/completions';
  const send=globalThis.fetch;
  vi.stubGlobal('fetch',async (input:RequestInfo|URL,init?:RequestInit)=>{
    if(String(input)!==chat||!String(init?.body).includes('"model":"unit-'))throw Error('non-fixture request');
    return send(input,{...init,redirect:'error'});
  });
  vi.spyOn(legacy,'retiredDispatch').mockImplementation(()=>{});
  const pin=(id:string):Pin=>({id,model:'unit-'+id,provider:'lab',version:'v1',protocol:'openai-compatible',
    baseUrl:'http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1',env:'FRANK_EVAL_KEY_TEST',context:65536,
    concurrency:2,prices:[1,1,3],vision:false});
  config={tracks:['A'],conditions:{'same-cost':budget},models:[pin('first')],repeats:1,roles:{primary:'first'},memory:[]};
});
afterEach(async()=>{
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  fs.rmSync(root,{recursive:true,force:true});
});

it('validates experiment boundaries and prevents registering public material as holdout',async()=>{
  for (const change of [{baseUrl:'http://example.net'}, {env:'HOME'}, {prices:[1,null,2]}, {token:'x'}, {version:'latest'}])
    expect(()=>validateExperiment({...config,models:[{...config.models[0],...change} as Pin]})).toThrow();
  expect(()=>checkDisjoint([{...diagnostics[1],id:'new',request:'改写题干'}],diagnostics)).toThrow(/重叠/);
  await expect(register(dir,config,'holdout',{...pack,cases:diagnostics})).rejects.toThrow(/重叠/);
  const first=await register(dir,config,'discovery',pack);
  await expect(register(dir+'2',config,'holdout',pack,first,'a'.repeat(64))).rejects.toThrow(/重叠/);
  expect(replies).toEqual([]);
});

it.each([{budgetCny:1,timeoutMs:30000}, {budgetCny:1,timeoutMs:30000,tokenLimit:null}])(
  'allows an unbounded token total with a fixed time and cost budget %j', async limits => {
    const f=await register(dir,{...config,conditions:{'same-cost':limits}},'discovery',pack);
    expect(await runSeries(dir,{profile:fingerprint(f),count:1,capCny:1})).toMatchObject({dispatched:1,graded:1});
    const {results}=collect(dir,readFreeze(dir));
    expect(results[0]).toMatchObject({violations:[],artifactAccepted:true,metering:{tokens:360}});
    expect(replies.map(raw=>JSON.parse(raw).max_tokens)).toEqual([16384,16384]);
  });

it('still rejects invalid budgets when the total token limit is optional',()=>{
  for(const change of [{tokenLimit:0},{tokenLimit:-1},{tokenLimit:0.1},{timeoutMs:0},{budgetCny:0}]) {
    expect(()=>validateExperiment({...config,conditions:{'same-cost':{...budget,...change}}})).toThrow();
  }
});

it('pre-registers before dispatch, preserves first submissions and never calls a model on a grade retry',async()=>{
  const f=await register(dir,config,'discovery',pack);
  const profile=fingerprint(f);
  const authorization={profile,count:1,capCny:1};
  const [key]=grid(f);
  expect(await runSeries(dir)).toMatchObject({dispatched:0});
  expect(await runSeries(dir,{...authorization,capCny:0.5})).toMatchObject({dispatched:0});
  await expect(runSeries(dir,{...authorization,profile:'bad'})).rejects.toThrow();
  expect(replies).toHaveLength(0);
  expect(await runSeries(dir,authorization)).toMatchObject({dispatched:1,graded:1});
  const {results,pending}=collect(dir,readFreeze(dir));
  expect(pending).toEqual([]);
  expect(results[0]).toMatchObject({key,first:{passed:true},final:{passed:true},violations:[],artifactAccepted:true,
    metering:{usageEvents:2,tokens:360,costUnknown:false,identityUnconfirmed:false}});
  expect(replies).toHaveLength(2);
  expect(replies.join('')).not.toContain('"expected"');
  const target=cell(dir,key);
  expect(fs.readFileSync(path.join(target,'attempt.json'),'utf8')).not.toContain('unit-test-secret');
  fs.unlinkSync(path.join(target,'result.json'));
  expect(await runSeries(dir,authorization)).toMatchObject({dispatched:0,graded:1});
  expect(replies).toHaveLength(2);
  const receipt=path.join(root,'receipt.txt');
  fs.writeFileSync(receipt,'synthetic billing record');
  importBill(dir,results[0].attempt,1.2,receipt);
  expect(collect(dir,f).results[0]).toMatchObject({artifactAccepted:false,violations:['费用超额']});
  expect(()=>importBill(dir,results[0].attempt,1.2,receipt)).toThrow();
  fs.unlinkSync(path.join(target,'result.json'));
  fs.unlinkSync(path.join(target,'attempt.json'));
  await expect(runSeries(dir,authorization)).rejects.toThrow(/未结算/);
  expect(replies).toHaveLength(2);
});

it.each(['identity','partial'])('keeps a %s response out of valid trials and prevents automatic retries',async(failure)=>{
  mode=failure;
  const f=await register(dir,config,'discovery',pack);
  const auth={profile:fingerprint(f),count:1,capCny:1};
  await runSeries(dir,auth);
  const r=collect(dir,f).results[0];
  expect(r.artifactAccepted).toBe(false);
  expect(r.metering.costUnknown).toBe(true);
  expect(replies).toHaveLength(1);
  await expect(runSeries(dir,auth)).rejects.toThrow(/未结算/);
});

it('keeps the randomized ballot and billed cost separate from pass/fail and detects tampering',async()=>{
  const {report}=await import('../../scripts/evaluation/report');
  const {blind,recordVotes}=await import('../../scripts/evaluation/blind');
  config.models.push({...config.models[0],id:'other',model:'unit-compare'});
  config.roles.reference='other';
  config.referenceLabel='control';
  config.tracks.push('reference');
  const f=await register(dir,config,'discovery',pack);
  const auth={profile:fingerprint(f),count:1,capCny:1};
  await runSeries(dir,auth);
  expect(()=>blind(dir,'same-cost','A','reference')).toThrow(/尚未完成/);
  expect(report(dir).observed).toBe(1);
  await runSeries(dir,auth);
  const a=blind(dir,'same-cost','A','reference');
  const b=blind(dir,'same-cost','reference','A');
  expect(a.packet).toEqual(b.packet);
  const packet=fs.readFileSync(a.packet,'utf8');
  expect(packet).not.toMatch(/unit-first|unit-compare|reference|usageEvents|passed/);
  const {ballot,votes}=JSON.parse(packet);
  expect(()=>recordVotes(dir,'same-cost','A','reference',{ballot,votes})).toThrow();
  votes[0].pick='tie';
  recordVotes(dir,'same-cost','A','reference',{ballot,votes});
  expect(()=>recordVotes(dir,'same-cost','A','reference',{ballot,votes})).toThrow();
  const summary=report(dir);
  expect(summary.blind[0]).toMatchObject({ties:1,wins:0,losses:0,winRate:0});
  expect(summary.comparisonStatus).toBe('尚未验证');
  expect(summary.conditions[0].arms[0]).toMatchObject({successRate:1,firstPassRate:1,requirements:{rate:1},
    tokens:360,billedCny:null,primary:{n:1,ci95:{high:1}}});
  const receipt=path.join(root,'invoice.txt');
  fs.writeFileSync(receipt,'late invoice, synthetic');
  importBill(dir,collect(dir,f).results[0].attempt,1.1,receipt);
  expect(report(dir).blind[0]).toMatchObject({invalidated:1,eligible:0,votes:0,winRate:null});
  const file=path.join(cell(dir,grid(f)[0]),'result.json');
  fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('"artifactAccepted": true','"artifactAccepted": false'));
  expect(()=>report(dir)).toThrow(/摘要/);
});

it('distinguishes the observed workflow from external artifact quality and counts unanswered negatives', async()=>{
  const f=await register(dir,config,'discovery',pack);
  await runSeries(dir,{profile:fingerprint(f),count:1,capCny:1});
  const key=grid(f)[0];
  const trial=readAttempt(cell(dir,key),pack.cases[0],key);
  expect(observedFlow(trial)).toMatchObject({complete:true,delivered:true});
  const first=trial.flow.candidates[0];
  const call=trial.calls[0];
  trial.key.arm='G';
  expect(observedFlow(trial).missing).toContain('缺少独立审查');
  first.reviewer=first.authors[0];
  first.reviewed=true;
  trial.calls.push({...call,operation:'blind/'+first.id});
  expect(observedFlow(trial).complete).toBe(false);
  first.reviewer='separate';
  trial.calls.push({...call,modelId:'separate',operation:'blind/'+first.id});
  first.passed=false;
  trial.metering.state='PartiallyCompleted';
  const flow=observedFlow(trial);
  expect(flow).toMatchObject({complete:true,delivered:false,firstPassed:false});
  const [record]=collect(dir,f).results;
  const rejected={...record,flow,artifactAccepted:false};
  expect(metrics(f,[rejected])).toMatchObject({successRate:0,externalArtifactRate:1,deliveredRate:0,firstPassRate:0});
  first.passed=true;
  trial.metering.state='Cancelled';
  expect(observedFlow(trial).delivered).toBe(false);
  trial.metering.state='Completed';
  expect(observedFlow(trial).delivered).toBe(true);
  trial.key.arm='D';
  first.checked=true;
  const other={...first,id:'other'};
  trial.flow.candidates.push(other);
  trial.calls.push({...call,candidateId:'other',modelId:'separate',operation:'blind/other'});
  expect(observedFlow(trial).missing).toContain('独立竞争未完成');
  other.authors=['another-author'];
  expect(observedFlow(trial).complete).toBe(false);
  trial.calls.push({...call,modelId:'another-author',operation:'execute/1/secondary'});
  expect(observedFlow(trial).complete).toBe(false);
  trial.calls.at(-1)!.candidateId = 'other';
  expect(observedFlow(trial).complete).toBe(true);
  other.checked=false;
  expect(observedFlow(trial).missing).toContain('缺少预登记客观检查');
  trial.key.arm='F';
  expect(observedFlow(trial).missing).toContain('未使用冻结记忆');
  const issue=diagnostics.find(c=>c.criteria.some(q=>q.kind==='finding' && !q.expected))!;
  const unanswered=await grade(issue,{files:{},tools:[]});
  const result=metrics({...f,cases:[issue]},[{...rejected,key:{...key,id:issue.id},final:unanswered}]);
  expect(result.detection).toMatchObject({falsePositiveRate:null,negativeCoverage:0,trueNegatives:0,missRate:1});
});

it('requires an ordered chain of successful reads by one executor',async()=>{
  const c=diagnostics.find(q=>q.id==='tool-chain')!;
  const tools=await controlReads(c);
  const files={...c.initial,'report.json':'{"site":"E9","count":31}'};
  expect((await grade(c,{files,tools:[...tools].reverse()})).passed).toBe(true);
  for (const changed of [
    tools.map((t,i)=>({...t,context:String(i)})),
    tools.map((t,i)=>({...t,completedSeq:tools.length-i})),
    tools.map(t=>({...t,completedSeq:1})),
    tools.map(t=>({...t,completedSeq:undefined})),
  ]) expect((await grade(c,{files,tools:changed})).passed).toBe(false);
});

it.skipIf(process.platform!=='darwin')('treats exit 126 and 127 from the submission as a failed check, not a broken grader',async()=>{
  const c=diagnostics.find(t=>t.criteria.some(q=>q.kind==='call'))!;
  const criterion=c.criteria.find(q=>q.kind==='call')!;
  for(const code of [126,127]) {
    const result=await grade({...c,criteria:[criterion]},{
      files:{...c.initial,[criterion.file]:'process.exit('+code+')'},tools:[],
    });
    expect(result.checks[0]).toMatchObject({passed:false,detail:'执行退出码 '+code});
  }
});

function localExperiment(tracks: Experiment['tracks']): Experiment {
  const pin=(id:string)=>({...config.models[0],id,model:'unit-'+id});
  const reference=tracks.includes('reference');
  return {...config,tracks,memory:['contracts'],roles:{primary:'first',rival:'second',reviewer:'judge',coordinator:'controller',
      ...(reference && {reference:'comparison'})},...(reference && {referenceLabel:'Local fixture'}),
    models:['first','second','judge','controller',...(reference?['comparison']:[])].map(pin)};
}

it('exercises the A through G and direct comparison paths on the same local HTTP fixture',async()=>{
  const f=await register(dir,localExperiment(['A','B','C','D','E','F','G','reference']),'discovery',pack);
  const auth={profile:fingerprint(f),count:8,capCny:8};
  await runSeries(dir,auth);
  const {results,pending}=collect(dir,f);
  expect(pending).toEqual([]);
  for(const r of results) {
    const key=r.key;
    const trial=readAttempt(cell(dir,key),pack.cases[0],key);
    expect(r,JSON.stringify([key.arm,r.error,r.flow,r.stop,trial.flow,trial.calls.map(c=>c.operation)])).toMatchObject({
      artifactAccepted:true,flow:{complete:true,delivered:true},violations:[],
    });
    if (['C','D','E','F'].includes(key.arm)) {
      expect(trial.flow.candidates).toHaveLength(2);
      expect(trial.flow.candidates.every(c=>c.checked===(key.arm!=='C'))).toBe(true);
    }
    if (key.arm==='F') expect(trial.memoryCount).toBe(1);
    if (key.arm==='reference') expect(trial.metering.models).toEqual(['lab:unit-comparison']);
  }
  const count=replies.length;
  expect((await runSeries(dir,auth)).dispatched).toBe(0);
  expect(replies.length).toBe(count);
});

it.each(['negative','empty-review'])('separates a %s from the result of a hidden test', async (kind)=>{
  mode=kind;
  const f=await register(dir,localExperiment(['B']),'discovery',pack);
  await runSeries(dir,{profile:fingerprint(f),count:1,capCny:1});
  const [result]=collect(dir,f).results;
  expect(result.final?.passed).toBe(true);
  expect(result.reviewerAccepted).toBe(kind==='negative'?false:undefined);
  expect(result.flow.complete).toBe(kind==='negative');
  expect(result.artifactAccepted).toBe(kind==='negative');
});

it('rejects an unmeasurable objective arm before dispatch',async()=>{
  const hidden={...pack,cases:[{...pack.cases[0],request:'填写单个结果'}]};
  await expect(register(dir,localExperiment(['D']),'discovery',hidden)).rejects.toThrow(/公开检查/);
  expect(replies.length).toBe(0);
  expect(fs.existsSync(dir)).toBe(false);
});

it('registers a disjoint three-budget comparison without requiring or permitting a promoted strategy',async()=>{
  const { main }=await import('../../scripts/evaluation/cli');
  const { report }=await import('../../scripts/evaluation/report');
  const { nominate }=await import('../../scripts/evaluation/promotion');
  const experiment=localExperiment(['G','reference']);
  experiment.conditions={'same-cost':budget,'same-time':{...budget,timeoutMs:45000},full:{...budget,budgetCny:4}};
  experiment.fullReference={...budget,budgetCny:6};
  const other:Pack={
    cases:[{id:'pilot',domain:'requirements',request:'把 y 写入 pilot.json，值为 46',initial:{},
      criteria:[{label:'提交 y',file:'pilot.json',kind:'json',pointer:'/y',expected:46}]}],
    controls:{pilot:{positive:{'pilot.json':'{"y":46}'},negative:{'pilot.json':'{}'}}},
  };
  const prior=await register(dir,experiment,'discovery',other);
  const holdout=dir+'-holdout';
  await expect(register(holdout,experiment,'holdout',pack)).rejects.toThrow(/独立发现集/);
  await expect(register(holdout,experiment,'holdout',pack,prior,'a'.repeat(64))).rejects.toThrow(/提名/);
  const repeated={...other,cases:[{...other.cases[0],id:'renamed',request:'不同的措辞'}],
    controls:{renamed:other.controls.pilot}};
  await expect(register(holdout,experiment,'holdout',repeated,prior)).rejects.toThrow(/标准提交.*重叠/);
  fs.writeFileSync(dir+'.json',JSON.stringify(experiment));
  fs.writeFileSync(dir+'-pack.json',JSON.stringify(pack));
  const output:string[]=[];
  const code=await main(['register','--dir',holdout,'--experiment',dir+'.json','--split','holdout',
    '--pack',dir+'-pack.json','--prior',dir],{out:s=>output.push(s),err:s=>output.push(s)});
  expect(code,output.join(' ')).toBe(0);
  const f=readFreeze(holdout,true);
  expect(f).toMatchObject({comparisonOnly:true,format:2,parent:fingerprint(prior)});
  expect(f.nomination).toBeUndefined();
  expect(grid(f)).toHaveLength(6);
  expect(()=>nominate(holdout,true)).toThrow();
  expect(replies).toEqual([]);
  await runSeries(holdout,{profile:fingerprint(f),capCny:20,count:6});
  const result=report(holdout);
  expect(result.observed).toBe(6);
  expect(result.conditions.every(c=>c.comparisons[0].valid && !c.comparisons[0].billed)).toBe(true);
  expect(result.conditions.find(c=>c.condition==='full')?.arms.find(a=>a.arm==='reference')?.limits?.budgetCny).toBe(6);
  expect(result.comparisonStatus).toBe('尚未验证');
});

it('requires the registered observations with the exact candidate and measurement', async()=>{
  const { publicTests, performedChecks, hasPublicTests }=await import('../../scripts/evaluation/publicChecks');
  const { bindEvidence }=await import('../../server/evidence');
  const binding={candidateId:'entry',workspaceRevision:'rev',verifiedAt:new Date().toISOString(),requirementVersion:1};
  const plan=publicTests({...pack.cases[0],request:'提交 lib/my.file.mjs',
    criteria:[{label:'行为检查',kind:'call',file:'lib/my.file.mjs',name:'go',args:[],expected:true}]});
  expect(plan.commands).toEqual(['node --check lib/my.file.mjs']);
  expect(diagnostics.every(c=>hasPublicTests(publicTests(c)))).toBe(true);
  const check=(exitCode?:number,blocked=false,label=plan.commands[0],id='entry')=>performedChecks({...binding,id,
    evidence:bindEvidence([{id:'E1',kind:'command',label,exitCode,blocked,ok:exitCode===0,log:''}],binding)},plan);
  for(const status of [undefined,-1,124,126,127,130]) expect(check(status)).toBe(false);
  expect(check(0,true)).toBe(false);
  expect(check(0,false,'other')).toBe(false);
  expect(check(0,false,undefined,'other')).toBe(false);
  expect(check(0)).toBe(true);
  expect(check(1)).toBe(true);
  const jsonPlan=publicTests(pack.cases[0]);
  const missing=bindEvidence([{id:'E1',kind:'diff',label:'answer.json JSON',ok:false,log:'缺少提交文件'}],binding);
  expect(performedChecks({...binding,id:'entry',evidence:missing},jsonPlan)).toBe(false);
  const screenshot=bindEvidence([{id:'E1',kind:'browser',label:'首页截图',ok:false,log:''}],binding);
  expect(performedChecks({...binding,id:'entry',evidence:screenshot},{...plan,commands:[],browser:true})).toBe(false);
});
