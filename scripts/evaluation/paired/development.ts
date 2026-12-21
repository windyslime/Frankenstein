import {DatabaseSync} from 'node:sqlite';
import type {TaskRecord} from '../../../src/types/domain';
import {digest as hash} from '../../../server/runStore';
import {difficulties,groups,type Unit} from './statistics';
import {code,count,digest,ensure,unique} from './registration';

export type TrialSet={
  version:string;split:'development'|'regression';baseline:string;treatment:string;
  profile:string;matched:string;cases:(Unit&{prompt:string;base:string})[];
};
type Score={passed:boolean|null;score:number|null};
export type TrialOutcome={
  id:string;arm:string;profile:string;matched:string;help:number;telemetry:Telemetry;
  external?:{independent:boolean;frozen:boolean;delivered:Score|null;candidates:(Score&{revision:string})[]};
};
export type Telemetry={
  run:string;request:string;base:string;inputCount:number;state:string;ms:number;calls:number;tokens:number;cost:number|null;
  unknown:number;checks:number;confirmedDefects:number;repaired:number;repairVersions:number;repeatedReviews:number;
  regressions:number;interfaceChanges:number;repeatedDispatches:number;conflicts:number;takeovers:number;completedTakeovers:number;
  candidates:{revision:string;passed:boolean}[];choice:string|null;published:string|null;
};
// Opaque identities only. A diagnostic is never input to an executing agent.
export function telemetry(task:TaskRecord,unsettled:string[]):Telemetry{
  const b=task.runtime;
  ensure(b&&!task.running,'仅导出已停止或暂停的诊断');
  const delivery=task.delivery;
  const usage=task.ledger.filter(e=>e.type==='usage'&&e.runId===b.runId);
  const pending=unsettled.filter(k=>k.startsWith('model/'));
  const unknown=Math.max(pending.length,usage.filter(e=>e.outcomeUnknown).length);
  const drafts=delivery?.candidates??[];
  const versions=new Map<string,boolean>();
  const reviews=new Set<string>();
  let repeatedReviews=0;
  for(const c of drafts) {
    const rev=c.workspaceRevision;
    if(!rev)continue;
    versions.set(rev,c.passed||!!versions.get(rev));
    if(c.reviewer){
      const key=hash([rev,c.requirementVersion,c.evidence.map(e=>[e.kind,e.command,e.ok,e.exitCode,e.log])]);
      if(reviews.has(key))repeatedReviews++;
      reviews.add(key);
    }
  }
  const choice=drafts.find(c=>c.id===delivery?.selected)?.workspaceRevision??null;
  const published=delivery?.published&&choice===b.publishedRevision?choice:null;
  const faults=(b.defects??[]).filter(d=>d.attempts.some(a=>a.outcome==='failed'));
  const fixes=faults.filter(d=>d.status==='verified'&&d.verifiedRevision&&d.firstRevision!==d.verifiedRevision);
  const submitted=b.team?.tasks??[];
  const changed=b.team?.messages.filter(m=>m.change&&m.status==='acknowledged')??[];
  const regressions=faults.filter(d=>d.attempts.some((a,i)=>a.outcome==='failed'&&
    d.attempts.slice(0,i).some(x=>x.outcome==='passed'&&x.revision!==a.revision))).length;
  const takeovers=submitted.filter(t=>t.handoff?.lead);
  const known=usage.filter(e=>e.tokens>0);
  const dup=new Map<string,number>();
  for(const e of b.roleRequests??[])if(e.id.startsWith('model/execute/')){
    dup.set(e.id,(dup.get(e.id)??0)+1);
  }
  return {run:hash(b.runId),request:hash(b.originalRequest),base:b.workspaceRevision,state:b.state,
    inputCount:task.stream.filter(i=>i.kind==='user').length,
    ms:Math.max(0,Date.parse(b.updatedAt)-Date.parse(b.startedAt)),
    calls:usage.length+pending.filter(k=>!usage.some(e=>e.operation&&k==='model/'+e.operation+'/'+e.modelId)).length,
    tokens:known.reduce((sum,e)=>sum+e.tokens,0),
    cost:unknown||usage.some(e=>e.costCny==null||e.identityUnconfirmed)?null:usage.reduce((s,e)=>s+e.costCny!,0),
    unknown,checks:b.trials?.length??0,confirmedDefects:faults.length,repaired:fixes.length,
    repairVersions:new Set(fixes.map(d=>d.verifiedRevision)).size,repeatedReviews,
    regressions,interfaceChanges:changed.length,repeatedDispatches:[...dup.values()].reduce((s,n)=>s+n-1,0),
    conflicts:b.errors.filter(e=>e.cause==='conflict').length+(b.team?.rejected.length??0),
    takeovers:takeovers.length,completedTakeovers:takeovers.filter(t=>t.state==='submitted').length,
    candidates:[...versions.entries()].map(([revision,passed])=>({revision,passed})),choice,published};
}
export function inspect(file:string,id:string){
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    const raw=db.prepare('SELECT record_json FROM tasks WHERE id=?').get(id);
    ensure(raw,'没有该任务');
    const task=JSON.parse(String(raw.record_json)) as TaskRecord;
    const pending=db.prepare("SELECT op_key FROM run_operations WHERE run_id=? AND state IN ('pending','unknown')")
      .all(task.runtime?.runId??'').map(r=>String(r.op_key));
    return telemetry(task,pending);
  }finally{db.close()}
}
const ratio=(top:number,base:number)=>base?top/base:null;
const mean=(x:number[])=>ratio(x.reduce((a,b)=>a+b,0),x.length);
function percentile(values:number[],p:number){
  if(!values.length)return null;
  const xs=values.slice().sort((a,b)=>a-b);
  if(p===.5&&xs.length%2===0)return (xs[xs.length/2]+xs[xs.length/2-1])/2;
  return xs[Math.ceil(p*xs.length)-1];
}
const quality=(r:TrialOutcome)=>{
  if(!r.external)return null;
  if(r.help>0||r.telemetry.inputCount!==1||!r.telemetry.published)return false;
  return r.external.delivered?.passed??null;
};
function summarizeArm(rows:TrialOutcome[],assigned:number){
  const data=rows.map(r=>r.telemetry);
  const sum=(k:keyof Telemetry)=>data.reduce((s,t)=>s+Number(t[k]),0);
  const losses:number[]=[],shipping:number[]=[],best:number[]=[],selected:number[]=[],delivered:number[]=[];
  let falseBlock=0,falseRelease=0,publicationFailed=0,checkedPass=0,checkedBlock=0;
  for(const r of rows){
    const t=r.telemetry;
    const all=r.external?.candidates??[];
    const pick=all.find(c=>c.revision===t.choice);
    const chosen=t.candidates.find(c=>c.revision===t.choice);
    const out=r.external?.delivered;
    if(t.published&&chosen?.passed&&out?.passed!=null){checkedPass++;if(!out.passed)falseRelease++}
    if(!t.published&&chosen?.passed)publicationFailed++;
    if(!t.published&&all.length>0&&all.length===t.candidates.length&&all.every(c=>c.passed!==null)){
      checkedBlock++;
      if(all.some(c=>c.passed&&t.candidates.some(k=>k.revision===c.revision&&!k.passed)))falseBlock++;
    }
    if(pick?.score!=null)selected.push(pick.score);
    if(out?.score!=null)delivered.push(out.score);
    if(pick?.score!=null&&out?.score!=null)shipping.push(pick.score-out.score);
    if(all.length>0&&all.length===t.candidates.length&&all.every(c=>c.score!==null)){
      const high=Math.max(...all.map(c=>c.score!));
      best.push(high);
      if(pick?.score!=null)losses.push(high-pick.score);
    }
  }
  const costs=data.map(t=>t.cost).filter(x=>x!==null);
  const qualified=rows.filter(r=>quality(r)===true).length,known=rows.filter(r=>quality(r)!==null).length;
  return {assigned,known,coverage:ratio(known,assigned),observed:rows.length,qualified,firstRate:ratio(qualified,assigned),
    delivered:data.filter(t=>t.published).length,interventions:rows.reduce((n,r)=>n+r.help,0),
    publicationFailed,falseBlock,checkedBlock,falseBlockRate:ratio(falseBlock,checkedBlock),falseRelease,checkedPass,
    falseReleaseRate:ratio(falseRelease,checkedPass),best:mean(best),selected:mean(selected),deliveredScore:mean(delivered),
    selectionLoss:mean(losses),selectionPairs:losses.length,publishedLoss:mean(shipping),publishedPairs:shipping.length,
    repairRate:ratio(sum('repaired'),sum('confirmedDefects')),defects:sum('confirmedDefects'),repairVersions:sum('repairVersions'),
    takeovers:sum('takeovers'),takeoverRate:ratio(sum('completedTakeovers'),sum('takeovers')),
    interfaceChanges:sum('interfaceChanges'),regressions:sum('regressions'),repeatedDispatches:sum('repeatedDispatches'),
    conflicts:sum('conflicts'),repeatedReviews:sum('repeatedReviews'),unknownCosts:data.length-costs.length,
    cost:costs.length===assigned&&assigned?sum('cost'):null,knownCost:costs.reduce((a,b)=>a+b,0),
    tokens:sum('tokens'),calls:sum('calls'),unknown:sum('unknown'),
    medianMs:percentile(data.map(t=>t.ms),.5),p95Ms:percentile(data.map(t=>t.ms),.95)};
}
function checkRow(plan:TrialSet,r:TrialOutcome) {
  const t=r.telemetry, c=plan.cases.find(c=>c.id===r.id);
  ensure(c&&[plan.baseline,plan.treatment].includes(r.arm)&&c.prompt===t.request&&c.base===t.base&&
    r.profile===plan.profile&&r.matched===plan.matched&&count(r.help)&&digest(t.run),'试次与开发登记不一致');
  const revisions=t.candidates.map(c=>c.revision);
  ensure(unique(revisions)&&revisions.every(digest)&&t.candidates.every(c=>typeof c.passed==='boolean')&&
    (t.choice===null||revisions.includes(t.choice))&&(t.published===null||t.published===t.choice)&&
    (t.cost===null||Number.isFinite(t.cost)&&t.cost>=0&&!t.unknown)&&
    [t.ms,t.calls,t.tokens,t.unknown,t.inputCount,t.checks,t.confirmedDefects,t.repaired,t.repairVersions,t.repeatedReviews,
      t.regressions,t.repeatedDispatches,t.conflicts,t.takeovers,t.completedTakeovers,t.interfaceChanges].every(count)&&
    t.repaired<=t.confirmedDefects&&t.completedTakeovers<=t.takeovers,'遥测记录不完整');
  const g=r.external;
  if(g){
    ensure(g.independent===true&&g.frozen===true&&(!g.delivered||t.published)&&
      unique(g.candidates.map(x=>x.revision))&&g.candidates.every(x=>revisions.includes(x.revision)),'独立评分或版本绑定无效');
    for(const mark of [...g.candidates,...g.delivered?[g.delivered]:[]]){
      ensure((mark.passed===null||typeof mark.passed==='boolean')&&
        (mark.score===null||Number.isFinite(mark.score)&&mark.score>=0&&mark.score<=100),'分数无效');
    }
  }
}
export function summarize(plan:TrialSet,rows:TrialOutcome[]){
  ensure(['development','regression'].includes(plan.split)&&code(plan.version)&&digest(plan.profile)&&digest(plan.matched)&&
    code(plan.baseline)&&code(plan.treatment)&&plan.baseline!==plan.treatment&&plan.cases.length>0&&
    unique(plan.cases.map(c=>c.id))&&plan.cases.every(c=>code(c.id)&&groups.includes(c.category)&&
      difficulties.includes(c.difficulty)&&[c.prompt,c.base,c.family,c.repository].every(digest)),'开发登记无效');
  ensure(unique(rows.map(r=>r.telemetry.run))&&unique(rows.map(r=>JSON.stringify([r.id,r.arm]))),'试次重复');
  rows.forEach(r=>checkRow(plan,r));
  const comparison=(cases:TrialSet['cases'])=>{
    const a=rows.filter(r=>r.arm===plan.baseline&&cases.some(c=>c.id===r.id));
    const b=rows.filter(r=>r.arm===plan.treatment&&cases.some(c=>c.id===r.id));
    const delta:number[]=[],unavailable:{id:string;reason:string}[]=[];
    let gains=0,harms=0;
    for(const c of cases){
      const left=a.find(r=>r.id===c.id),right=b.find(r=>r.id===c.id);
      const x=left&&quality(left),y=right&&quality(right);
      if(x==null||y==null||!left||!right){
        unavailable.push({id:c.id,reason:!left||!right?'missing':'ungraded'});continue;
      }
      if(x&&!y)harms++;
      if(!x&&y)gains++;
      delta.push(right.telemetry.ms-left.telemetry.ms);
    }
    return {assigned:cases.length,comparable:delta.length,gains,harms,missing:unavailable.length,unavailable,
      medianMs:percentile(delta,.5),p95Ms:percentile(delta,.95),
      arms:{[plan.baseline]:summarizeArm(a,cases.length),[plan.treatment]:summarizeArm(b,cases.length)}};
  };
  const {arms,unavailable,...total}=comparison(plan.cases);
  return {version:plan.version,scope:plan.split,total,arms,unavailable,
    byDifficulty:Object.fromEntries(difficulties.map(d=>[d,comparison(plan.cases.filter(c=>c.difficulty===d))]))};
}
