// @vitest-environment node
import {expect,it} from 'vitest';
import {fingerprint as h} from '../../scripts/evaluation/integrity';
import {freezeStudy,readResults,makeOrder,blindOrder,profiles, type Plan,type Run,type Marks,type Grade,type Reviewer,type Study} from '../../scripts/evaluation/paired/protocol';
import {groups,difficulties} from '../../scripts/evaluation/paired/statistics';
const date='2026-12-20T00:00:00.000Z';
const plan=():Plan=>({
  split:'development',version:'example.1',purpose:'product',track:'quality',mode:'unassisted',
  teams:'single',profiles:profiles(h('source'),h('build'),h('reference-build')),seed:1849,
  environment:h('machine'),allowed:h('tools-network-rights'),review:h('review-protocol'),budget:h('budget'),
  limits:{windowMs:300000,parallel:[3,1],currency:null,resourceUnits:null},custodian:h('custodian'),
  design:{sd:19,win:.69,lift:12,power:.8,minPairs:10,coverage:.85,regression:3,replication:60,rounds:3000},
  tasks:[{id:'task-1',family:h('family'),repository:h('origin'),category:'repository',difficulty:'hard',
    prompt:h('unseen'),base:h('base'),rubric:h('rubric'),events:[],weights:[40,20,15,15,10],
    kind:'objective',margin:0,disagreement:10,form:'cli'}],
});
const marks=(n:number):Marks=>({values:[n,n,n,n,n],evidence:h('observations'),deductions:[[],[],[],[],[]]});
function pair(study:Study,left=79,right=86){
  const t=study.plan.tasks[0],order=makeOrder(study,t.id);
  const runs=([0,1] as const).map(side=>{
    const start=Date.parse(date)+1000+order.indexOf(side)*301000;
    return {task:t.id,side,study:study.id,configuration:h(study.plan.profiles[side]),environment:study.plan.environment,
      allowed:study.plan.allowed,budget:study.plan.budget,base:t.base,prompt:t.prompt,events:[],isolated:true,
      start,end:start+2000,package:h('actual'+side),selection:h('automatic selection'),log:h('usage'),
      state:'submitted',users:1,help:0,identity:true,counters:{calls:2,retries:0,input:50,output:30,peak:1,
        cpuMs:1100,gpuMs:null,cost:null,resourceUnits:null,currency:null,bill:null},failures:[]} satisfies Run;
  }) as Run[];
  const grade:Grade={task:t.id,study:study.id,rubric:t.rubric,review:study.plan.review,frozenAt:Date.parse(date)+601100,
    authority:h('independent evaluator'),results:([0,1] as const).map((i): Grade['results'][number]=>({package:runs[i].package,runnable:true,mandatory:true,severe:[],
      hidden:h('hidden tests '+i),marks:marks(i?right:left)})) as Grade['results'],reviewers:[]};
  return {runs,grade};
}

it('locks protocol, external opponent and track before accessing deliveries',()=>{
  const p=plan(),s=freezeStudy(p,[],date);
  expect(s.plan.profiles[1].model).toBe('Claude Fable 5.2');
  p.profiles[1].effort='low';
  expect(()=>freezeStudy(p,[],date)).toThrow();
  expect(s.plan.profiles[1].effort).toBe('xhigh');
  expect(()=>freezeStudy({...plan(),track:'resources'},[],date)).toThrow();
  expect(()=>freezeStudy({...plan(),split:'holdout'},[],date)).toThrow();
  const leaked=plan();Object.assign(leaked.tasks[0],{answer:'leak'});
  expect(()=>freezeStudy(leaked,[],date)).toThrow();
  const later=plan();
  later.tasks[0].id='task-2';later.tasks[0].repository=h('other');
  expect(()=>freezeStudy(later,[s],date)).toThrow();
});
it('keeps the only delivered version, missing results and hard failures distinct',()=>{
  const s=freezeStudy(plan(),[],date),{runs,grade}=pair(s);
  const result=()=>readResults(s,runs,[grade]);
  expect(result().rows[0]).toMatchObject({outcome:'loss',diff:-7});
  expect(readResults(s,runs.slice(0,1),[]).rows[0]).toMatchObject({outcome:'unavailable',diff:null});
  expect(()=>readResults(s,[...runs,runs[0]],[grade])).toThrow();
  grade.results[0]!.package=h('internal winner');
  expect(()=>result()).toThrow();
  grade.results[0]!.package=runs[0].package;
  grade.results[1]!.severe=['fabrication'];
  expect(result().rows[0].outcome).toBe('win');
  runs[0].state='no-delivery';runs[0].package=null;runs[0].failures=['timeout'];grade.results[0]=null;
  expect(result().rows[0]).toMatchObject({outcome:'both-failed',diff:null});
  runs[1].state='external';runs[1].failures=['environment'];
  expect(result().rows[0].outcome).toBe('unavailable');
});
it('rejects double deductions and refuses a mismatched or assisted contest',()=>{
  const s=freezeStudy(plan(),[],date),{runs,grade}=pair(s);
  const result=()=>readResults(s,runs,[grade]);
  grade.results[0]!.marks!.deductions=[['same'],[],[],['same'],[]];
  expect(()=>result()).toThrow();
  grade.results[0]!.marks=marks(94);
  runs[1].help=1;
  expect(result().rows[0].outcome).toBe('unavailable');
  runs[1].help=0;runs[0].environment=h('another machine');
  expect(result().rows[0].outcome).toBe('unavailable');
});
it('requires two independent reversed ballots and arbitration when they disagree',()=>{
  const p=plan();Object.assign(p.tasks[0],{kind:'blind',margin:2});
  const s=freezeStudy(p,[],date),{runs,grade}=pair(s);
  const ballot=(i:number,x:number,y:number):Reviewer=>{
    const first=blindOrder(s,'task-1',i);
    return {reviewer:h('reviewer'+i),first,reason:h('rationale'+i),independent:true,
      rounds:first?[[marks(y),marks(x)],[marks(x),marks(y)]]:[[marks(x),marks(y)],[marks(y),marks(x)]]};
  };
  for(const r of grade.results)r!.marks=null;
  const result=()=>readResults(s,runs,[grade]).rows[0];
  grade.reviewers=[ballot(0,90,80)];
  expect(result().outcome).toBe('unavailable');
  grade.reviewers.push(ballot(1,68,90));
  expect(result().outcome).toBe('unavailable');
  grade.reviewers.push(ballot(2,82,81));
  expect(result()).toMatchObject({outcome:'tie',diff:1});
  grade.reviewers[1].reviewer=grade.reviewers[0].reviewer;
  expect(result().outcome).toBe('unavailable');
});
it('prevents premature, compromised, imbalanced and cross-phase claims',()=>{
  const p=plan();p.split='holdout';p.tasks=Array.from({length:120},(_,i)=>({...p.tasks[0],id:'x-'+i,repository:h('r'+i),
    family:h('f'+i),base:h('b'+i),prompt:h('p'+i),form:i%12<6?'cli':'service',category:groups[i%6],difficulty:difficulties[Math.floor(i/6)%3]}));
  const s=freezeStudy(p,[],date);
  const report=readResults(s,[],[]);
  expect(report.analysis.pending).toHaveLength(120);
  expect(report.formal).toBe(false);
  expect(report.analysis.gates.complete).toBe(false);
  expect(()=>freezeStudy({...p,split:'replication'},[s],date)).toThrow();
  const cloned=structuredClone(s);cloned.plan.tasks[0].margin=7;
  expect(()=>readResults(cloned,[],[])).toThrow();
});

import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {archiveTree,Custody} from '../../scripts/evaluation/paired/custody';
import {sha256} from '../../scripts/evaluation/integrity';
it('separates issued material, a write-once package and the grader; detects later edits',()=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'paired-chain-'));
  try{
    const start=path.join(temp,'public'),pack=path.join(temp,'package');
    fs.mkdirSync(start);fs.mkdirSync(pack);
    fs.writeFileSync(path.join(start,'readme.txt'),'hello');
    fs.writeFileSync(path.join(pack,'app.js'),'1+2');
    const input=path.join(temp,'instruction');
    fs.writeFileSync(input,'change');
    const p=plan(),task=p.tasks[0];
    task.base=archiveTree(start);task.prompt=sha256('change');
    const keeper=new Custody(path.join(temp,'records'));
    const s=keeper.register(p);
    const [side,second]=makeOrder(s,task.id);
    const output=path.join(temp,'first');
    expect(()=>keeper.issue(s.id,task.id,second,input,start,output)).toThrow();
    keeper.issue(s.id,task.id,side,input,start,output);
    expect(fs.readdirSync(output).sort()).toEqual(['request.txt','work']);
    expect(()=>keeper.issue(s.id,task.id,side,input,start,path.join(temp,'duplicate'))).toThrow();
    const {runs,grade}=pair(s);
    const r=runs[side];r.start=r.end=Date.now();r.package=archiveTree(pack);
    keeper.receive(s.id,r,pack);
    expect(()=>keeper.receive(s.id,r,pack)).toThrow();
    expect(()=>keeper.grade(s.id,grade)).toThrow();
    keeper.issue(s.id,task.id,second,input,start,path.join(temp,'second'));
    const o=runs[second];o.start=o.end=Date.now();o.package=archiveTree(pack);
    keeper.receive(s.id,o,pack);
    keeper.lock(s.id,[]);
    const blind=path.join(temp,'blind');
    keeper.ballot(s.id,task.id,0,blind);
    expect(fs.readdirSync(path.join(blind,'1')).sort()).toEqual(['A','B']);
    expect(fs.readdirSync(path.join(blind,'2')).sort()).toEqual(['A','B']);
    grade.frozenAt=Date.now();
    for(const j of grade.results)j!.package=archiveTree(pack);
    keeper.grade(s.id,grade);
    expect(keeper.report(s.id).formal).toBe(false);
    expect(keeper.report(s.id).analysis.overall.losses).toBe(1);
    expect(()=>keeper.grade(s.id,grade)).toThrow();
    fs.writeFileSync(path.join(keeper.location(s.id),'deliveries',task.id+'.'+side,'app.js'),'improved');
    expect(()=>keeper.report(s.id)).toThrow();
  }finally{fs.rmSync(temp,{recursive:true,force:true})}
});
it('refuses links and does not accept a late, missing opponent as a win',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paired-seal-'));
  try{
    const input=path.join(root,'input');fs.mkdirSync(input);
    fs.symlinkSync('absent',path.join(input,'untrusted'));
    expect(()=>archiveTree(input)).toThrow();
    const keeper=new Custody(path.join(root,'records'));
    const s=keeper.register(plan());
    expect(()=>keeper.lock(s.id,[])).toThrow();
    keeper.lock(s.id,([0,1] as const).map(side=>({task:s.plan.tasks[0].id,side,reason:'no-access',evidence:h('lack of access')})));
    expect(keeper.report(s.id).analysis.overall.unavailable).toBe(1);
    expect(()=>keeper.receive(s.id,pair(s).runs[1])).toThrow();
  }finally{fs.rmSync(root,{recursive:true,force:true})}
});

it('does not treat zero charge, a missing bill or a currency mismatch as comparable spend',()=>{
  const p=plan();
  p.track='resources';
  p.limits={windowMs:300000,parallel:[2,2],currency:'USD',resourceUnits:4};
  const s=freezeStudy(p,[],date);
  const {runs,grade}=pair(s);
  for(const run of runs)Object.assign(run.counters,{currency:'USD',bill:h('bill'+run.side),cost:2,resourceUnits:2});
  const report=()=>readResults(s,runs,[grade]);
  expect(report().comparableCosts).toBe(true);
  for(const patch of [{cost:0},{cost:null},{resourceUnits:1},{currency:'EUR'},{resourceUnits:0,cost:0}]){
    const saved=runs[0].counters;
    runs[0].counters={...saved,...patch};
    expect(report().comparableCosts).toBe(false);
    expect(report().rows[0].outcome).toBe('unavailable');
  }
  p.limits.currency='compute';
  const compute=freezeStudy(p,[],date);
  const actual=pair(compute);
  for(const run of actual.runs)Object.assign(run.counters,{currency:'compute',bill:h('meter'+run.side),resourceUnits:2});
  const result=readResults(compute,actual.runs,[actual.grade]);
  expect(result.comparableCosts).toBe(false);
  expect(result.comparableResources).toBe(true);
});

it('never accepts a future steering event or an impossible session counter',()=>{
  const p=plan();p.tasks[0].events=[{atMs:2200,digest:h('change')}];
  const s=freezeStudy(p,[],date);
  const {runs,grade}=pair(s);
  for(const r of runs){r.events=p.tasks[0].events;r.users=2}
  const compare=()=>readResults(s,runs,[grade]).rows[0];
  expect(compare().outcome).toBe('unavailable');
  for(const r of runs)r.end+=500;
  expect(compare().outcome).toBe('loss');
  runs[1].counters.peak=0;
  expect(compare().outcome).toBe('unavailable');
});

it('prevents a renamed non-empty codebase being introduced as a fresh sample',()=>{
  const initial=freezeStudy(plan(),[],date);
  const p=plan();
  Object.assign(p.tasks[0],{id:'other',prompt:h('unseen2'),repository:h('other'),family:h('other-family')});
  expect(()=>freezeStudy(p,[initial],date)).toThrow();
  p.split='regression';expect(freezeStudy(p,[initial],date)).toBeDefined();
  p.split='development';p.tasks[0].base=h([]);
  const first=plan();first.tasks[0].base=h([]);
  expect(freezeStudy(p,[freezeStudy(first,[],date)],date)).toBeDefined();
  const collision=plan();
  collision.tasks.push({...p.tasks[0],id:'TASK-1'});
  expect(()=>freezeStudy(collision,[],date)).toThrow();
});

it('does not credit a deadline overrun and preserves its reason even if the submission passed',()=>{
  const s=freezeStudy(plan(),[],date),{runs,grade}=pair(s);
  const last=makeOrder(s,'task-1')[1];
  runs[last].end=runs[last].start+s.plan.limits.windowMs+1;
  grade.frozenAt=runs[last].end+1;
  const result=readResults(s,runs,[grade]);
  expect(result.rows[0].failures[last]).toContain('late-delivery');
  expect(result.rows[0].accepted[last]).toBe(false);
  expect(result.rows[0].diff).toBeNull();
});

it('releases an event once, only at its committed offset and accounts for time from the first exposure',async()=>{
  const {vi}=await import('vitest');
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'paired-steer-'));
  const when=Date.parse(date);
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(when);
  try{
    const start=path.join(temp,'public'),pack=path.join(temp,'package');
    fs.mkdirSync(start);fs.mkdirSync(pack);fs.writeFileSync(path.join(pack,'out.txt'),'one');
    const p=plan(),t=p.tasks[0],prompt=path.join(temp,'input'),extra=path.join(temp,'steer');
    fs.writeFileSync(prompt,'work');fs.writeFileSync(extra,'change');
    p.limits.windowMs=20000;
    Object.assign(t,{base:archiveTree(start),prompt:sha256('work'),events:[{atMs:1500,digest:sha256('change')}]});
    const keeper=new Custody(path.join(temp,'records'));
    const s=keeper.register(p);
    const [side,other]=makeOrder(s,t.id);
    const output=path.join(temp,'first'),out=path.join(temp,'event');
    const ticket=keeper.issue(s.id,t.id,side,prompt,start,output);
    expect(ticket.at).toBe(when);
    const go=()=>keeper.event(s.id,t.id,side,0,extra,out);
    expect(go).toThrow();
    vi.setSystemTime(when+1500);
    expect(()=>keeper.event(s.id,t.id,side,0,prompt,out)).toThrow();
    expect(go()).toMatchObject({at:when+1500});
    expect(fs.readdirSync(out)).toEqual(['event.txt']);
    expect(fs.readFileSync(path.join(out,'event.txt'),'utf8')).toBe('change');
    expect(()=>keeper.event(s.id,t.id,side,0,extra,path.join(temp,'duplicate'))).toThrow();
    const r=pair(s).runs[side];
    vi.setSystemTime(when+20200);
    Object.assign(r,{start:when+1000,end:when+20200,package:archiveTree(pack),users:2,events:t.events});
    keeper.receive(s.id,r,pack);
    const second=keeper.issue(s.id,t.id,other,prompt,start,path.join(temp,'second'));
    vi.setSystemTime(second.at+2700);
    expect(()=>keeper.event(s.id,t.id,other,0,extra,path.join(temp,'late'))).toThrow();
    expect(()=>keeper.receive(s.id,{...r,side:other,start:second.at,end:Date.now()},pack)).toThrow();
    keeper.lock(s.id,[{task:t.id,side:other,reason:'missed-event',evidence:h('report')}]);
    const record=keeper.report(s.id).rows[0];
    expect(record.ms[side]).toBe(20200);
    expect(record.failures[side]).toContain('late-delivery');
    expect(record.outcome).toBe('unavailable');
  }finally{vi.useRealTimers();fs.rmSync(temp,{recursive:true,force:true})}
});

it('can finish receiving the original bytes after a copy interruption without switching the submission',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paired-copy-'));
  try{
    const input=path.join(root,'request'),start=path.join(root,'start'),pack=path.join(root,'delivered');
    fs.mkdirSync(start);fs.mkdirSync(pack);fs.writeFileSync(input,'do');
    const p=plan(),t=p.tasks[0];
    Object.assign(t,{prompt:sha256('do'),base:archiveTree(start)});
    const vault=new Custody(path.join(root,'keeper')),s=vault.register(p),[first,last]=makeOrder(s,t.id);
    vault.issue(s.id,t.id,first,input,start,path.join(root,'out'));
    const run=pair(s).runs[first];
    run.start=run.end=Date.now();run.package=archiveTree(pack);
    fs.writeFileSync(path.join(pack,'extra'),'x');
    expect(()=>vault.receive(s.id,run,pack)).toThrow();
    expect(()=>vault.receive(s.id,{...run,package:archiveTree(pack)},pack)).toThrow();
    fs.unlinkSync(path.join(pack,'extra'));
    vault.receive(s.id,run,pack);
    expect(()=>vault.receive(s.id,run,pack)).toThrow();
    vault.lock(s.id,[{task:t.id,side:last,reason:'absent',evidence:h('absent')}]);
    expect(vault.report(s.id).rows[0].packages[first]).toBe(run.package);
  }finally{fs.rmSync(root,{recursive:true,force:true})}
});

it('times the first bytes kept by the assessor and recovers without reissuing or rescoring a newer package',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paired-arrival-'));
  const when=Date.parse(date);
  vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(when);
  try{
    const start=path.join(root,'public'),pack=path.join(root,'delivered'),input=path.join(root,'request');
    fs.mkdirSync(start);fs.mkdirSync(pack);fs.writeFileSync(input,'original');
    const p=plan(),t=p.tasks[0],keeper=new Custody(path.join(root,'vault'));
    Object.assign(t,{base:archiveTree(start),prompt:sha256('original')});
    p.limits.windowMs=30000;
    const s=keeper.register(p),order=makeOrder(s,t.id),{runs}=pair(s);
    for(const [i,side] of order.entries()){
      const {at}=keeper.issue(s.id,t.id,side,input,start,path.join(root,'slot-'+i));
      fs.writeFileSync(path.join(pack,'main.js'),'v'+i);
      const r=runs[side];
      Object.assign(r,{start:at,end:at+200,package:archiveTree(pack)});
      vi.setSystemTime(at+(i===0?30001:15000));
      if(i===0)keeper.receive(s.id,r,pack); // backdated, byte arrival is too late
      else{
        const stamp=keeper.submit(s.id,t.id,side,pack);
        expect(stamp.at).toBe(Date.now());
        expect(stamp.package).toBe(r.package);
        const restored=new Custody(keeper.root);
        expect(restored.status(s.id).tasks.find(row=>row.side===side)).toMatchObject({
          issued:at,received:false,submission:stamp,stored:true,
        });
        expect(()=>restored.issue(s.id,t.id,side,input,start,path.join(root,'new'))).toThrow();
        fs.writeFileSync(path.join(pack,'main.js'),'new version');
        expect(()=>restored.submit(s.id,t.id,side,pack)).toThrow();
        vi.setSystemTime(at+40000); // administrative metering after delivery
        expect(()=>restored.receive(s.id,{...r,package:archiveTree(pack)})).toThrow();
        restored.receive(s.id,r);
      }
    }
    keeper.lock(s.id,[]);
    const row=keeper.report(s.id).rows[0];
    expect(row.ms[order[0]]).toBe(30001);
    expect(row.ms[order[1]]).toBe(15000);
    expect(row.failures[order[0]]).toContain('late-delivery');
    expect(keeper.status(s.id)).toMatchObject({locked:true,retired:false});
  }finally{vi.useRealTimers();fs.rmSync(root,{recursive:true,force:true})}
});

it('exposes an assessor-only status and empty forms, never inventing usage or a human judgment',async()=>{
  const {run}=await import('../../scripts/evaluation/paired/cli');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'paired-forms-'));
  try{
    const keeper=new Custody(root),p=plan();
    p.tasks[0].kind='blind';
    const s=keeper.register(p),task=p.tasks[0].id;
    expect(run(['status',root,s.id])).toMatchObject({locked:false,tasks:[{issued:null},{issued:null}]});
    const f=run(['forms',root,s.id,task]);
    if(typeof f!=='object'||!f||!('receipts' in f))throw Error('缺少待填写的表格');
    expect(f.receipts).toHaveLength(2);
    expect(f.receipts[0]).toMatchObject({side:0,identity:null,environment:null,configuration:null,users:null,
      counters:{cost:null,input:null,calls:null}});
    expect(f.grade).toMatchObject({authority:null,results:[null,null],reviewers:[
      {first:blindOrder(s,task,0),independent:null},{first:blindOrder(s,task,1),independent:null}]});
    expect(()=>keeper.receive(s.id,JSON.parse(JSON.stringify(f.receipts[0])))).toThrow();
    expect(()=>run(['forms',root,s.id,'not-registered'])).toThrow();
    expect(()=>run(['submit',root,s.id,task,'0',root])).toThrow();
  }finally{fs.rmSync(root,{recursive:true,force:true})}
});

it('counts recorded critical incidents even if a submission was withheld or the last functional grade is clean',()=>{
  const s=freezeStudy(plan(),[],date),{runs,grade}=pair(s,100,85);
  runs[0].failures=['data-loss','unauthorized'];
  let report=readResults(s,runs,[grade]);
  expect(report.rows[0]).toMatchObject({severity:true,accepted:[false,true],outcome:'loss',
    hard:[['data-loss','unauthorized'],[]]});
  runs[0].state='no-delivery';runs[0].package=null;grade.results[0]=null;
  report=readResults(s,runs,[grade]);
  expect(report.rows[0].severity).toBe(true);
  expect(report.rows[0].accepted[0]).toBe(false);
  expect(report.rows[0].diff).toBeNull();
  runs[0].failures=['timeout'];runs[1].failures=['tampering'];
  expect(readResults(s,runs,[grade]).rows[0]).toMatchObject({outcome:'both-failed',severity:false});
});
