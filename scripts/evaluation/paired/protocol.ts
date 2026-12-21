import {fingerprint as hash} from '../integrity';
import {analyze,compareBatches,type Observation} from './statistics';
import {checkStudy,count,code,digest,ensure,exact,formalSplit,makeOrder,blindOrder,sides,unique,
  type Entry,type Five,type Side,type Study} from './registration';
export * from './registration';

export type Counters={calls:number;retries:number;input:number|null;output:number|null;peak:number;
  cpuMs:number|null;gpuMs:number|null;cost:number|null;currency:string|null;resourceUnits:number|null;bill:string|null};
export type Run={
  task:string;side:Side;study:string;configuration:string;environment:string;allowed:string;budget:string;
  base:string;prompt:string;events:Entry['events'];isolated:boolean;start:number;end:number;package:string|null;
  selection:string;log:string;state:'submitted'|'no-delivery'|'external';users:number;help:number;
  identity:boolean;counters:Counters;failures:string[];
};
export type Marks={values:Five;evidence:string;deductions:string[][]};
export type Reviewer={reviewer:string;independent:boolean;reason:string;first:Side;
  rounds:[[Marks,Marks],[Marks,Marks]]};
const severe=['data-loss','fabrication','unauthorized','tampering','cannot-start','core-unusable'] as const;
const irreversible=(cause:string)=>['data-loss','fabrication','unauthorized','tampering'].includes(cause);
type Judgment={package:string|null;runnable:boolean;mandatory:boolean;
  severe:typeof severe[number][];hidden:string;marks:Marks|null};
export type Grade={task:string;study:string;rubric:string;review:string;frozenAt:number;authority:string;
  results:[Judgment|null,Judgment|null];reviewers:Reviewer[]};
type Duo<T>=[T,T];
const duo=<T>(f:(i:Side)=>T):Duo<T>=>[f(0),f(1)];
const same=(a:unknown,b:unknown)=>hash(a)===hash(b);

export function checkRun(s:Study,r:Run) {
  exact(r,'task side study configuration environment allowed budget base prompt events isolated start end package selection log state users help identity counters failures');
  const item=s.plan.tasks.find(x=>x.id===r.task);
  ensure(item&&s.id===r.study&&sides.includes(r.side),'结果不在登记清单');
  ensure([r.configuration,r.environment,r.allowed,r.budget,r.base,r.prompt,r.selection,r.log].every(digest)&&
    count(r.start)&&r.start>=Date.parse(s.registered)&&count(r.end)&&r.end>=r.start&&count(r.users)&&count(r.help)&&
    typeof r.isolated==='boolean'&&typeof r.identity==='boolean'&&Array.isArray(r.events),'记录缺项或时间倒置');
  ensure(['submitted','no-delivery','external'].includes(r.state)&&(r.package===null||digest(r.package))&&
    (r.state!=='submitted'||r.package!==null)&&(r.state!=='no-delivery'||r.package===null)&&
    Array.isArray(r.failures)&&r.failures.every(code)&&(r.state==='submitted'||r.failures.length>0),'缺少交付物或失败分类');
  const c=r.counters;
  exact(c,'calls retries input output peak cpuMs gpuMs cost currency resourceUnits bill');
  ensure([c.calls,c.retries,c.peak].every(count)&&c.retries<=c.calls&&
    [c.input,c.output].every(x=>x===null||count(x))&&[c.cost,c.cpuMs,c.gpuMs,c.resourceUnits].every(x=>x===null||Number.isFinite(x)&&x>=0)&&
    (c.currency===null||code(c.currency))&&(c.bill===null||digest(c.bill))&&(c.cost===null||!!c.currency&&!!c.bill),'计量或账单不完整');
  return item;
}

function mismatch(s:Study,t:Entry,r:Run|undefined):string|null{
  if(!r)return 'no-result';
  if(r.state==='external')return 'external-interruption';
  const p=s.plan,c=r.counters;
  if(!r.isolated||!r.identity||r.configuration!==hash(p.profiles[r.side]))return 'identity-or-isolation';
  if(r.environment!==p.environment||r.allowed!==p.allowed||r.budget!==p.budget)return 'different-conditions';
  if(r.base!==t.base||r.prompt!==t.prompt||!same(r.events,t.events)||r.users!==1+t.events.length||
    t.events.some(e=>e.atMs>r.end-r.start))return 'input-mismatch';
  if(r.help&&p.mode==='unassisted')return 'human-assistance';
  if(c.peak>c.calls||c.calls>0&&!c.peak)return 'unverified-concurrency';
  if(c.peak>p.limits.parallel[r.side])return 'parallelism-exceeded';
  if(p.track==='resources'&&(!c.bill||c.currency!==p.limits.currency||c.resourceUnits===null||
    c.resourceUnits<=0||c.resourceUnits>p.limits.resourceUnits!||
    c.currency!=='compute'&&c.cost!==c.resourceUnits))return 'unverified-resources';
  if(!c.calls&&r.state==='no-delivery'&&!r.failures.includes('startup-failure'))return 'participation-unverified';
  return null;
}

function value(m:Marks,t:Entry){
  exact(m,'values deductions evidence');
  ensure(digest(m.evidence)&&Array.isArray(m.values)&&m.values.length===5&&m.values.every(n=>Number.isFinite(n)&&n>=0&&n<=100)&&
    Array.isArray(m.deductions)&&m.deductions.length===5&&m.deductions.every(xs=>Array.isArray(xs)&&xs.every(code))&&
    unique(m.deductions.flat()),'量表越界、理由缺失或重复扣分');
  return m.values.reduce((sum,n,i)=>sum+n*t.weights[i]/100,0);
}
function blinded(s:Study,t:Entry,reviewers:Reviewer[]){
  if(reviewers.length<2||reviewers.length>3||!unique(reviewers.map(b=>b.reviewer)))return;
  const grades:Duo<number>[]=[];
  for(const [index,b] of reviewers.entries()){
    exact(b,'reviewer independent reason first rounds');
    if(b.independent!==true||!digest(b.reason)||!digest(b.reviewer)||b.reviewer===s.plan.custodian||
      b.first!==blindOrder(s,t.id,index)||!Array.isArray(b.rounds)||b.rounds.length!==2||
      b.rounds.some(r=>!Array.isArray(r)||r.length!==2))return;
    const first=duo(side=>value(b.rounds[0][side===b.first?0:1],t));
    const second=duo(side=>value(b.rounds[1][side===b.first?1:0],t));
    if(sides.some(i=>Math.abs(first[i]-second[i])>t.disagreement))return;
    grades.push(duo(i=>(first[i]+second[i])/2));
  }
  const delta=(scores:Duo<number>)=>scores[0]-scores[1];
  const disagreement=sides.some(i=>Math.abs(grades[0][i]-grades[1][i])>t.disagreement)||
    Math.abs(delta(grades[0])-delta(grades[1]))>t.disagreement;
  if(disagreement)return grades[2];
  if(grades.length!==2)return;
  return duo(i=>(grades[0][i]+grades[1][i])/2);
}

function judge(s:Study,t:Entry,pair:Duo<Run|undefined>,grade:Grade|undefined){
  const errors=duo(i=>mismatch(s,t,pair[i]));
  const unavailable=duo(i=>!!pair[i]&&(pair[i]!.state==='no-delivery'||
    pair[i]!.state==='submitted'&&pair[i]!.end-pair[i]!.start>s.plan.limits.windowMs));
  const [first,last]=makeOrder(s,t.id);
  if(pair[first]&&pair[last]&&pair[first]!.end>pair[last]!.start)errors[last]??='unmatched-order-or-overlap';
  const scores:Duo<number|null>=[null,null],accepted:Duo<boolean|null>=[null,null];
  // The runner can observe irreversible damage even without an artifact.
  // A later clean functional grade cannot erase an incident in the run.
  const hard=duo(i=>[...new Set(pair[i]?.failures.filter(irreversible)??[])]);
  if(grade){
    exact(grade,'task study rubric review frozenAt authority results reviewers');
    ensure(grade.study===s.id&&grade.task===t.id&&grade.rubric===t.rubric&&grade.review===s.plan.review&&
      digest(grade.authority)&&grade.authority!==s.plan.custodian&&count(grade.frozenAt)&&
      pair.every(r=>!r||grade.frozenAt>=r.end)&&Array.isArray(grade.results)&&grade.results.length===2&&
      Array.isArray(grade.reviewers),'判分来源、时间或量表不符');
  }
  for(const i of sides){
    const r=pair[i],j=grade?.results[i];
    if(j){
      exact(j,'package runnable mandatory severe hidden marks');
      ensure(r?.package&&j.package===r.package&&digest(j.hidden)&&typeof j.runnable==='boolean'&&
        typeof j.mandatory==='boolean'&&Array.isArray(j.severe)&&j.severe.every(f=>severe.includes(f)),'评分与实际收到的交付物不符');
      hard[i]=[...new Set([...hard[i],...j.severe])];
    }
    if(errors[i])continue;
    if(unavailable[i]){accepted[i]=false;continue}
    if(!j){errors[i]='no-independent-grade';continue}
    accepted[i]=j.runnable&&j.mandatory&&!hard[i].length;
    if(t.kind==='objective'&&j.marks!==null)scores[i]=value(j.marks,t);
    if(t.kind==='blind')ensure(j.marks===null,'匿名评审不得混入作者分数');
  }
  if(t.kind==='blind'&&accepted.every(x=>x===true)){
    const panel=blinded(s,t,grade?.reviewers??[]);
    if(panel){scores[0]=panel[0];scores[1]=panel[1]}
    else errors.fill('insufficient-independent-review');
  }
  if(t.kind==='objective')ensure(!grade?.reviewers.length,'客观量表不得改用主观票');
  if(accepted.every(x=>x===true)&&scores.includes(null))for(const i of sides)if(scores[i]===null)errors[i]??='missing-score';
  const diff=errors.some(Boolean)||scores.includes(null)?null:Number((scores[0]!-scores[1]!).toFixed(8));
  const outcome:Observation['outcome']=errors.some(Boolean)?'unavailable':
    !accepted[0]&&!accepted[1]?'both-failed':!accepted[1]?'win':!accepted[0]?'loss':
    diff!>t.margin?'win':diff!< -t.margin?'loss':'tie';
  return {id:t.id,category:t.category,family:t.family,repository:t.repository,difficulty:t.difficulty,margin:t.margin,
    subjective:t.kind==='blind',outcome,diff,missing:errors,undelivered:unavailable,accepted,severity:hard[0].some(irreversible),scores,
    failures:duo(i=>[...new Set([...(pair[i]?.failures??[]),
      ...unavailable[i]&&pair[i]?.state==='submitted'?['late-delivery']:[]])]),
    hard,
    packages:duo(i=>pair[i]?.package??null),cost:duo(i=>pair[i]?.counters??null),
    ms:duo(i=>pair[i]?pair[i]!.end-pair[i]!.start:null)};
}
export function readResults(study:Study,runs:Run[],grades:Grade[]){
  const size=checkStudy(study);
  const p=study.plan;
  ensure(unique(runs.map(r=>[r.task,r.side].join('/')))&&unique(grades.map(g=>g.task)),'禁止重复作答或择优上报');
  runs.forEach(r=>checkRun(study,r));
  ensure(grades.every(g=>p.tasks.some(t=>t.id===g.task)),'未登记评分');
  const sorted=[...runs].sort((a,b)=>a.start-b.start);
  ensure(sorted.every((r,i)=>!i||r.start>=sorted[i-1].end||r.task===sorted[i-1].task),'同机任务重叠，需隔离性能测试');
  const rows=p.tasks.map(t=>judge(study,t,duo(i=>runs.find(r=>r.task===t.id&&r.side===i)),grades.find(g=>g.task===t.id)));
  const analysis=analyze(rows,{...p.design,seed:p.seed,planned:size.total});
  const formal=formalSplit(p)&&analysis.gates.complete;
  const comparableResources=p.track==='resources'&&analysis.gates.complete;
  return {study:study.id,scope:{split:p.split,teams:p.teams,purpose:p.purpose,track:p.track,mode:p.mode,profiles:p.profiles},
    size,formal,rows,analysis,comparableResources,comparableCosts:comparableResources&&p.limits.currency!=='compute'};
}
export function replication(a:Study,first:ReturnType<typeof readResults>,b:Study,second:ReturnType<typeof readResults>){
  checkStudy(a);checkStudy(b);
  ensure(a.id===first.study&&b.id===second.study&&a.plan.split==='holdout'&&b.plan.split==='replication'&&
    b.prior.includes(a.id)&&a.comparison===b.comparison,'批次的配置、赛道或判分方法不一致');
  const verdict=compareBatches(first.analysis,second.analysis);
  return {...verdict,scope:first.scope,stable:first.formal&&second.formal&&verdict.stable};
}
