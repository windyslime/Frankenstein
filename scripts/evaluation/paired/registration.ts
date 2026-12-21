import {fingerprint as hash} from '../integrity';
import {designSize,groups,difficulties,independentUnits,type Unit} from './statistics';

export const protocol='first-delivery.1';
export type Side=0|1;
export type Five=[number,number,number,number,number];
export type Entry=Unit&{
  prompt:string;base:string;rubric:string;events:{atMs:number;digest:string}[];
  weights:Five;kind:'objective'|'blind';margin:number;disagreement:number;form:string;
};
export type Profile={
  system:string;source:string;artifact:string;model:string;effort:string;runner:string;
  prompts:string;settings:string;team:boolean;memory:false;
};
export type Plan={
  split:'development'|'regression'|'holdout'|'replication';version:string;
  purpose:'product'|'coordination'|'upgrade';track:'quality'|'resources'|'original-single';
  mode:'unassisted'|'continuation'|'assisted';teams:'single'|'native';
  profiles:[Profile,Profile];seed:number;environment:string;allowed:string;review:string;
  budget:string;custodian:string;limits:{windowMs:number;parallel:[number,number];currency:string|null;resourceUnits:number|null};
  design:{sd:number;win:number;lift:number;power:number;minPairs:number;coverage:number;regression:number;replication:number;rounds:number};
  tasks:Entry[];
};
export type Study={id:string;protocol:typeof protocol;plan:Plan;registered:string;prior:string[];comparison:string};
export const formalSplit=(p:Plan)=>p.split==='holdout'||p.split==='replication';
export function ensure(value:unknown,detail:string):asserts value{
  if(!value)throw Error('首交协议校验失败 · '+detail);
}
export function exact(value:unknown,keys:string){
  ensure(value&&typeof value==='object'&&!Array.isArray(value)&&
    Object.keys(value).sort().join(' ')===keys.split(' ').sort().join(' '),'记录字段有缺失或包含登记范围外的数据');
}
export const digest=(value:unknown)=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
export const code=(value:unknown)=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value);
export const count=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>=0;
export const unique=(data:unknown[])=>new Set(data).size===data.length;
export const sides=[0,1] as const;
const channel='workbuddy-gateway:hy4flash-free';
// Empty greenfield folders are common across independent tasks. Repeated
// non-empty starter trees need the same treatment as repeated repositories.
const emptyTree=hash([]);
const origins=(t:Entry)=>[t.family,t.repository,t.prompt,...t.base===emptyTree?[]:[t.base]];
/** Development template. Formal profiles must replace all template digests
 * with a custodian's measured build, prompt and configuration fingerprints. */
export function profiles(source:string,artifact:string,opponent:string):[Profile,Profile]{
  return [
    {system:'Frankenstein',source,artifact,model:channel,runner:'Native',effort:'provider',team:true,
      prompts:hash('dev-prompts'),settings:hash('dev-settings'),memory:false},
    {system:'Claude Code',source:opponent,artifact:opponent,model:'Claude Fable 5.2',runner:'Claude Code',
      effort:'xhigh',team:false,prompts:hash('opponent-prompts'),settings:hash('opponent-settings'),memory:false},
  ];
}

function validate(plan:Plan){
  exact(plan,'split version purpose track mode teams profiles seed environment allowed review budget custodian limits design tasks');
  const {design:d,limits:l,profiles:players,tasks}=plan;
  ensure(code(plan.version)&&count(plan.seed)&&plan.seed<2**32&&
    ['development','regression','holdout','replication'].includes(plan.split)&&
    ['product','upgrade','coordination'].includes(plan.purpose)&&['quality','resources','original-single'].includes(plan.track)&&
    ['unassisted','continuation','assisted'].includes(plan.mode)&&['single','native'].includes(plan.teams),'研究范围');
  ensure([plan.environment,plan.allowed,plan.review,plan.budget,plan.custodian].every(digest),'环境、权限、评审或预算未冻结');
  exact(d,'sd win lift power minPairs coverage regression replication rounds');
  const size=designSize(d);
  ensure(count(d.minPairs)&&d.minPairs>=10&&count(d.rounds)&&d.rounds>=2000&&d.rounds<=100000&&
    count(d.replication)&&d.replication>=60&&Number.isFinite(d.coverage)&&d.coverage>=.8&&d.coverage<=1&&
    Number.isFinite(d.regression)&&d.regression>=0&&d.regression<=5,'分析设计');
  exact(l,'windowMs parallel currency resourceUnits');
  ensure(count(l.windowMs)&&l.windowMs>0&&Array.isArray(l.parallel)&&l.parallel.length===2&&l.parallel.every(n=>count(n)&&n>0),'计时或并发');
  ensure(Array.isArray(players)&&players.length===2,'双方配置');
  for(const p of players){
    exact(p,'system source artifact model effort runner prompts settings team memory');
    ensure(p.memory===false&&typeof p.team==='boolean'&&[p.source,p.artifact,p.prompts,p.settings].every(digest)&&
      [p.system,p.model,p.effort,p.runner].every(s=>typeof s==='string'&&s.trim()&&s.length<=100),'身份或跨题记忆');
  }
  const [left,right]=players;
  ensure(left.model===channel&&left.system==='Frankenstein'&&right.team===(plan.teams==='native'),'模型渠道或团队状态');
  if(plan.purpose==='product'){
    ensure(right.system==='Claude Code'&&right.runner==='Claude Code'&&right.model==='Claude Fable 5.2'&&right.effort==='xhigh','对手配置');
  }else{
    ensure(right.model===channel&&left.effort===right.effort,'同模型开发对照');
    if(plan.purpose==='coordination')ensure(left.team&&!right.team&&left.runner===right.runner&&plan.track==='resources','协作对照需同内核、同资源强单体');
  }
  if(plan.track==='original-single')ensure(players.every(p=>!p.team)&&l.parallel.every(n=>n===1),'原规则仅单体');
  if(plan.track==='resources'){
    ensure(l.parallel[0]===l.parallel[1]&&typeof l.currency==='string'&&
      (/^[A-Z]{3}$/.test(l.currency)||l.currency==='compute')&&Number.isFinite(l.resourceUnits)&&l.resourceUnits!>0,
      '没有可核对的相同费用或计算额度');
  }else ensure(l.currency===null&&l.resourceUnits===null,'请分列主赛道和资源赛道');
  ensure(Array.isArray(tasks)&&tasks.length&&unique(tasks.map(t=>String(t.id).toLowerCase()))&&unique(tasks.map(t=>t.prompt)),'题号或原题重复');
  for(const t of tasks){
    exact(t,'id family repository category difficulty prompt base rubric events weights kind margin disagreement form');
    ensure(code(t.id)&&code(t.form)&&[t.family,t.repository,t.prompt,t.base,t.rubric].every(digest)&&
      groups.includes(t.category)&&difficulties.includes(t.difficulty),'题目元数据');
    ensure(['objective','blind'].includes(t.kind)&&Number.isFinite(t.margin)&&t.margin>=0&&t.margin<=100&&
      Number.isFinite(t.disagreement)&&t.disagreement>0&&t.disagreement<=100&&Array.isArray(t.weights)&&
      t.weights.length===5&&t.weights.every(n=>Number.isFinite(n)&&n>=0)&&Math.abs(t.weights.reduce((a,b)=>a+b,0)-100)<1e-8,'量表和误差');
    ensure(Array.isArray(t.events),'事件');
    t.events.forEach((e,i)=>{
      exact(e,'atMs digest');
      ensure(count(e.atMs)&&e.atMs<l.windowMs&&(!i||e.atMs>t.events[i-1].atMs)&&digest(e.digest),'事件时刻或摘要');
    });
  }
  if(formalSplit(plan)){
    ensure(plan.mode==='unassisted'&&independentUnits(tasks).length===tasks.length&&
      unique(tasks.map(t=>t.base).filter(b=>b!==emptyTree)),'留出题重复、同源或非首次独立完成');
    ensure(tasks.length>=Math.max(size.total,plan.split==='replication'?d.replication:60),'低于预登记样本规模');
    for(const group of groups){
      const rows=tasks.filter(t=>t.category===group);
      ensure(rows.length>=Math.max(10,d.minPairs)&&new Set(rows.map(t=>t.form)).size>=2,'各类样本或实现形式不足');
      const sizes=difficulties.map(k=>rows.filter(t=>t.difficulty===k).length);
      ensure(Math.min(...sizes)>0&&Math.max(...sizes)-Math.min(...sizes)<=1,'难度未均衡');
    }
  }
  return size;
}
function cohort({profiles:players,environment,allowed,budget,review,track,limits,purpose,mode,teams,design}:Plan){
  return hash({protocol,players,environment,allowed,budget,review,track,limits,purpose,mode,teams,design});
}
export function checkStudy(study:Study){
  exact(study,'id protocol plan registered prior comparison');
  const {id,...rest}=study;
  ensure(rest.protocol===protocol&&id===hash(rest)&&Array.isArray(rest.prior)&&rest.prior.every(digest)&&
    rest.comparison===cohort(rest.plan)&&Number.isFinite(Date.parse(rest.registered)),'登记摘要不匹配');
  return validate(rest.plan);
}
export function freezeStudy(input:Plan,prior:Study[],registered=new Date().toISOString()):Study{
  const plan=structuredClone(input);
  validate(plan);
  ensure(new Date(registered).toISOString()===registered,'时间戳');
  for(const past of prior){
    checkStudy(past);
    ensure(past.registered<=registered,'登记时序');
    if(plan.split==='regression')continue; // consumed tasks remain eligible for regression ONLY
    const seen=new Set(past.plan.tasks.flatMap(origins));
    ensure(!plan.tasks.some(t=>origins(t).some(v=>seen.has(v))),'既有题、同仓库或同家族只能用于回归');
  }
  const comparison=cohort(plan);
  if(plan.split==='replication')ensure(prior.some(p=>p.plan.split==='holdout'&&p.comparison===comparison),'缺少同配置冻结首批');
  const value={plan,registered,protocol,comparison,prior:prior.map(p=>p.id).sort()};
  return {...value,id:hash(value),protocol};
}
export function makeOrder(s:Study,id:string):[Side,Side]{
  return parseInt(hash([s.id,s.plan.seed,id,'run']).slice(0,2),16)%2?[1,0]:[0,1];
}
export function blindOrder(s:Study,id:string,index:number):Side{
  return ((parseInt(hash([s.id,s.plan.seed,id,'blind']).slice(0,2),16)+index)%2) as Side;
}
