/** Analysis is intentionally independent of any solver, judge or model client. */
export const groups=['repository','debugging','data','interaction','performance','integration'] as const;
export type Category=typeof groups[number];
export const difficulties=['easy','medium','hard'] as const;
export interface Unit {
  id:string;family:string;repository:string;category:Category;difficulty:typeof difficulties[number];
}
export interface Observation extends Unit {
  outcome:'win'|'loss'|'tie'|'both-failed'|'unavailable';
  diff:number|null;
  accepted:[boolean|null,boolean|null];
  undelivered:[boolean,boolean];
  missing:[string|null,string|null];
  severity:boolean;
  subjective:boolean;
  margin:number;
}
export interface Design {
  seed:number;rounds:number;minPairs:number;coverage:number;regression:number;replication:number;planned:number;
}
const twoSided=1.959963984540054;
const simultaneous=2.638257273476751; // normal 1 - 0.05 / (2 * 6)
type Interval=[number,number];
export function wilson(wins:number,n:number,z=twoSided):Interval|null{
  if(!Number.isSafeInteger(n)||n<0||!Number.isSafeInteger(wins)||wins<0||wins>n)throw Error('无效胜场数');
  if(!n)return null;
  const p=wins/n,k=z*z,denominator=1+k/n;
  const mid=(p+k/(2*n))/denominator;
  const width=z*Math.sqrt((p*(1-p)+k/(4*n))/n)/denominator;
  return [Math.max(0,mid-width),Math.min(1,mid+width)];
}
function normal(x:number){
  const y=Math.abs(x),t=1/(1+.2316419*y);
  const right=Math.exp(-y*y/2)/Math.sqrt(2*Math.PI)*t*(.31938153+t*(-.356563782+t*(1.781477937+t*(-1.821255978+1.330274429*t))));
  return x<0?right:1-right;
}
// Exact binomial survival by recursion on both sides of the mode. Normal
// approximation only for the paired mean, using development-set variance.
function chanceAtLeast(n:number,p:number,limit:number) {
  if(p===1)return 1;
  const mode=Math.floor((n+1)*p);
  let sum=1,pass=Number(mode>=limit),mass=1;
  for(let k=mode;k>0;k--){
    mass*=k/(n-k+1)*(1-p)/p;
    if(mass<1e-15)break;
    sum+=mass;if(k-1>=limit)pass+=mass;
  }
  mass=1;
  for(let k=mode;k<n;k++){
    mass*=(n-k)/(k+1)*p/(1-p);
    if(mass<1e-15)break;
    sum+=mass;if(k+1>=limit)pass+=mass;
  }
  return pass/sum;
}
export function designSize(input:{win:number;sd:number;lift:number;power:number}){
  const {win,sd,lift,power}=input;
  if(![win,sd,lift,power].every(Number.isFinite)||win<=.60||win>1||sd<=0||sd>100||lift<=5||lift>100||power<.5||power>=1)
    throw Error('样本设计须给出开发集标准差、预期胜率与分差，且预期超过验收线');
  for(let n=60;n<=60000;n+=6){
    const threshold=Math.max(Math.ceil(.60*n),Math.floor(n/2+twoSided*Math.sqrt(n)/2)+1);
    const winPower=chanceAtLeast(n,win,threshold);
    const se=sd/Math.sqrt(n);
    const scorePower=normal((lift-Math.max(5,twoSided*se))/se);
    // Conservative union bound for these two endpoints, not all release gates.
    if(winPower+scorePower-1>=power)
      return {total:n,perClass:n/6,threshold,winPower,scorePower,powerFloor:winPower+scorePower-1};
  }
  throw Error('当前假设下需要更大样本，请重新评估可行性');
}
function generator(seed:number){
  let state=seed>>>0;
  return ()=>{
    state=(Math.imul(1664525,state)+1013904223)>>>0;
    return state/0x100000000;
  };
}
const mean=(xs:number[])=>xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:null;
function range(values:number[],alpha=.05):Interval|null{
  if(!values.length)return null;
  values.sort((a,b)=>a-b);
  return [values[Math.floor(values.length*alpha/2)],values[Math.ceil(values.length*(1-alpha/2))-1]];
}
function equal(by:Map<Category,number[]>){
  const m=groups.map(g=>mean(by.get(g)??[]));
  if(m.some(v=>v===null))return null;
  return mean(m as number[]);
}
export function independentUnits<T extends Unit>(data:T[]){
  const owners=new Map<string,number>(),parent=data.map((_,i)=>i);
  function find(i:number):number{
    while(parent[i]!==i){parent[i]=parent[parent[i]];i=parent[i]}
    return i;
  }
  for(const [i,row] of data.entries())for(const key of ['family/'+row.family,'repo/'+row.repository]){
    const old=owners.get(key);
    if(old!==undefined)parent[find(i)]=find(old);
    owners.set(key,i);
  }
  const clusters=new Map<number,T[]>();
  for(const [i,row] of data.entries()){
    const k=find(i),list=clusters.get(k)??[];
    list.push(row);clusters.set(k,list);
  }
  return [...clusters.values()];
}
function resample(data:Observation[],design:Design){
  const clusters=independentUnits(data);
  const strata=new Map<string,Observation[][]>();
  for(const cluster of clusters){
    // A cross-domain cluster must stay intact. Descriptive intervals only.
    const key=[...new Set(cluster.map(r=>r.category))].sort().join('.');
    const bucket=strata.get(key)??[];
    bucket.push(cluster);strata.set(key,bucket);
  }
  const draws=generator(design.seed),diffs:number[]=[],balanced:number[]=[],rates:number[]=[];
  const paired=[[],[]] as number[][];
  if(data.length)for(let b=0;b<design.rounds;b++){
    let n=0,w=0,total=0,scored=0,l=0,r=0;
    const by=new Map<Category,number[]>();
    for(const bucket of strata.values())for(let i=0;i<bucket.length;i++){
      const block=bucket[Math.floor(draws()*bucket.length)];
      for(const row of block){
        n++;w+=Number(row.outcome==='win');
        l+=Number(row.accepted[0]===true);r+=Number(row.accepted[1]===true);
        if(row.diff===null)continue;
        total+=row.diff;scored++;
        const list=by.get(row.category)??[];
        list.push(row.diff);by.set(row.category,list);
      }
    }
    rates.push(w/n);paired[0].push(l/n);paired[1].push(r/n);
    if(scored)diffs.push(total/scored);
    if(by.size===groups.length)balanced.push(equal(by)!);
  }
  return {clusters:clusters.length,diffs,balanced,rates,paired};
}
function summary(data:Observation[],design:Design){
  const n=data.length;
  const count=(outcome:Observation['outcome'])=>data.filter(r=>r.outcome===outcome).length;
  const wins=count('win'),values=data.flatMap(d=>d.diff===null?[]:[d.diff]);
  const sample=resample(data,design);
  const paired=sample.clusters===n;
  const qualified=[0,1].map(i=>data.filter(d=>d.accepted[i]===true).length);
  const enough=(values:number[])=>values.length>=design.rounds*.975;
  return {n,independent:sample.clusters,wins,losses:count('loss'),ties:count('tie'),bothFailed:count('both-failed'),
    unavailable:count('unavailable'),scored:values.length,coverage:n?values.length/n:0,winRate:n?wins/n:null,
    mean:mean(values),interval:enough(sample.diffs)?range(sample.diffs):null,
    method:paired?'wilson':'cluster',winInterval:paired?wilson(wins,n):range(sample.rates),
    correctedWin:paired?wilson(wins,n,simultaneous):range(sample.rates,.05/6),
    correctedScore:enough(sample.diffs)?range(sample.diffs,.05/6):null,
    qualified:qualified.map(q=>n?q/n:null),
    qualificationInterval:qualified.map((q,index)=>paired?wilson(q,n):range(sample.paired[index])),
    undelivered:[0,1].map(i=>data.filter(d=>d.undelivered[i]).length),
    unknown:[0,1].map(i=>data.filter(d=>d.accepted[i]===null).length),
    balanced:enough(sample.balanced)?range(sample.balanced):null};
}
function sensitivity(data:Observation[]){
  let conservativeWins=0;
  const sum=new Map<Category,number[]>(),worst=new Map<Category,number[]>(),adjusted=new Map<Category,number[]>();
  for(const row of data){
    const both=row.accepted.every(a=>a===true);
    const penalty=row.subjective&&both?row.margin:0;
    if(row.outcome==='win'&&(!both||row.diff!==null&&row.diff>row.margin+penalty))conservativeWins++;
    const add=(to:Map<Category,number[]>,x:number)=>{
      const list=to.get(row.category)??[];
      list.push(x);to.set(row.category,list);
    };
    // Bounds for sensitivity only. Missing values never enter the reported mean.
    add(worst,row.diff??-100);
    if(row.diff!==null){add(sum,row.diff);add(adjusted,row.diff-penalty)}
  }
  const average=equal(sum);
  let omitOne=average;
  if(average!==null)for(const xs of sum.values()){
    if(xs.length<=1){omitOne=null;break}
    const largest=xs.reduce((a,b)=>Math.max(a,b));
    const loss=(largest-mean(xs)!)/(xs.length-1)/groups.length;
    omitOne=Math.min(omitOne!,average-loss);
  }
  return {conservativeWins,omitOne,worstMissing:equal(worst),marginAdjusted:equal(adjusted)};
}
export function analyze(data:Observation[],design:Design){
  if(new Set(data.map(r=>r.id)).size!==data.length||data.some(r=>!groups.includes(r.category)||
    r.diff!==null&&(!Number.isFinite(r.diff)||Math.abs(r.diff)>100)))throw Error('任务重复或分值不合法');
  if(!Number.isSafeInteger(design.rounds)||design.rounds<1000||design.rounds>100000||
    !Number.isSafeInteger(design.seed)||design.minPairs<10||design.coverage<.8||design.coverage>1||
    design.regression<0||design.regression>5||design.planned<60||design.replication<60)throw Error('分析设计不符合预登记条件');
  const overall=summary(data,design);
  const byCategory=Object.fromEntries(groups.map(k=>[k,summary(data.filter(r=>r.category===k),design)])) as Record<Category,ReturnType<typeof summary>>;
  const classes=Object.values(byCategory);
  const equalWeight={mean:classes.every(c=>c.mean!==null)?mean(classes.map(c=>c.mean!)):null,interval:overall.balanced,
    winRate:classes.every(c=>c.n)?mean(classes.map(c=>c.winRate!)):null};
  const pending=data.filter(r=>r.outcome==='unavailable').map(({id,missing})=>({id,missing}));
  const checks=sensitivity(data);
  const complete=!!data.length&&!pending.length;
  const quality=!data.some(r=>r.severity)&&(overall.qualified[0]??0)>=.90;
  const engineering=complete&&quality;
  const majority=complete&&overall.wins>overall.n/2;
  const adequate=overall.n>=design.planned&&overall.independent===overall.n&&
    classes.every(c=>c.n>=10&&c.scored>=design.minPairs&&c.coverage>=design.coverage);
  const noninferior=classes.every(c=>c.interval&&c.interval[0]> -design.regression);
  const margin=overall.winRate!==null&&overall.winRate>=.60&&(overall.winInterval?.[0]??0)>.50&&
    (equalWeight.mean??0)>=5&&(equalWeight.interval?.[0]??0)>0;
  const robust=checks.conservativeWins>=.60*overall.n&&(wilson(checks.conservativeWins,overall.n)?.[0]??0)>.5&&
    (checks.worstMissing??0)>=5&&(checks.omitOne??0)>=5&&(checks.marginAdjusted??0)>=5;
  const eligible=engineering&&majority&&adequate&&noninferior&&margin&&robust;
  const supported=groups.filter(k=>{
    const c=byCategory[k];
    return c.n>=10&&c.scored>=design.minPairs&&c.coverage>=design.coverage&&!c.unavailable&&c.independent===c.n&&
      (c.correctedWin?.[0]??0)>.5&&(c.correctedScore?.[0]??0)>0;
  });
  return {design,overall,byCategory,equalWeight,pending,sensitivity:checks,
    gates:{complete,engineering,majority,adequate,noninferior,margin,robust,eligible},supported,
    units:data.map(({id,family,repository})=>({id,family,repository}))};
}
export function compareBatches(first:ReturnType<typeof analyze>,again:ReturnType<typeof analyze>){
  const disjoint=again.units.every(u=>first.units.every(x=>u.id!==x.id&&u.family!==x.family&&u.repository!==x.repository));
  const stable=disjoint&&first.gates.eligible&&again.gates.eligible&&again.overall.n>=first.design.replication;
  const supported=first.supported.filter(k=>again.supported.includes(k));
  return {disjoint,stable,allCategories:stable&&supported.length===groups.length,supported:disjoint?supported:[]};
}
