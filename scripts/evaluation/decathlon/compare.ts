/** Display-precision comparison. The official data publishes separate category
 * figures. Preserve them instead of trying to reconstruct hidden precision. */
interface Target { key: string; name: string; score: number; weight: number }
export interface Reference {
  categories: Target[];
  tasks: (Target & { category: string; group: 'standard'|'design'; minutes: number })[];
  total: number;
}
export interface Measurement {
  key: string;
  /** 'paired' requires the two specified independent reviewers. Alternate
   * reviewers, fitted scores and substitutes all belong under 'estimate'. */
  method: 'script' | 'kernel' | 'rubric' | 'paired' | 'estimate';
  source: string;
  score: number;
}
type Mode='verified' | 'exploratory';
type Comparison='wins'|'losses'|'ties'|'missing';
function standings(rows: {result: Comparison}[]) {
  const counts={wins:0,losses:0,ties:0,missing:0,needed:Math.floor(rows.length/2)+1};
  for(const row of rows) counts[row.result]++;
  return counts;
}
function check(ok: boolean, reason: string) {
  if(!ok) throw new Error('十项全能对照表无效 · '+reason);
}
function valid(value:number) {return Number.isFinite(value)&&value>=0&&value<=100;}
function tenth(value:number) {return Math.round(value*10);}
function compare(value:number|null, reference:number): Comparison {
  return value==null?'missing':tenth(value)>tenth(reference)?'wins':tenth(value)<tenth(reference)?'losses':'ties';
}
export function compareSuite(ref:Reference, records:Measurement[], mode:Mode='verified', unavailable:string[]=[]) {
  const byId=new Map(ref.tasks.map(t=>[t.key,t]));
  const measurements=new Map(records.map(m=>[m.key,m]));
  check(ref.tasks.length===13 && byId.size===13 && ref.categories.length===10 &&
    new Set(ref.categories.map(c=>c.key)).size===10 && valid(ref.total),'题数、类别或总分');
  check(ref.categories.every(c=>valid(c.score)&&c.weight===10) &&
    ref.tasks.every(t=>valid(t.score)&&[5,10].includes(t.weight)&&['standard','design'].includes(t.group)) &&
    ref.tasks.reduce((n,t)=>n+t.weight,0)===100, '类别或题目权重');
  check(records.length===measurements.size,'同一题只能登记一次');
  const excluded=new Set(unavailable);
  check(excluded.size===unavailable.length && excluded.size<byId.size &&
    unavailable.every(key=>byId.has(key)&&!measurements.has(key)),'平台排除项与成绩有冲突');
  for(const r of records){
    const task=byId.get(r.key);
    check(!!task&&valid(r.score)&&!!r.source?.trim(),'缺少记录或分数越界 '+r.key);
    const methods=task?.group==='design'?['paired','estimate']:['script','kernel','rubric','estimate'];
    check(methods.includes(r.method),'评分方式不适用 '+r.key);
  }
  const tasks=ref.tasks.map(t=>{
    const row=measurements.get(t.key);
    const score=!row||row.method==='estimate'&&mode==='verified'?null:tenth(row.score)/10;
    const estimate=row?.method==='estimate'?tenth(row.score)/10:null;
    return {...t,eligible:!excluded.has(t.key),reference:t.score,score,estimate,method:row?.method,
      source:row?.source,result:compare(score,t.score)};
  });
  const sum=(rows:typeof tasks,weight:number)=>rows.some(r=>r.score===null)?null:
    Math.round(rows.reduce((n,r)=>n+tenth(r.score!)*r.weight,0)/weight)/10;
  const groups=ref.categories.map(c=>{
    const rows=tasks.filter(t=>t.category===c.key);
    check(rows.reduce((n,t)=>n+t.weight,0)===c.weight,'类别权重不闭合 '+c.key);
    const score=sum(rows,c.weight);
    return {...c,eligible:rows.every(t=>t.eligible),reference:c.score,score,result:compare(score,c.score)};
  });
  const eligible=tasks.filter(t=>t.eligible);
  const weight=eligible.reduce((n,t)=>n+t.weight,0);
  const eligibleWeightedAverage={weight,score:sum(eligible,weight),
    reference:sum(eligible.map(t=>({...t,score:t.reference})),weight)};
  const questions=standings(eligible), categories=standings(groups.filter(g=>g.eligible));
  const majority=questions.wins>=questions.needed&&categories.wins>=categories.needed;
  return {mode,questions,categories,tasks,groups,total:sum(tasks,100),reference:ref.total,
    eligibleWeightedAverage,provisional:excluded.size?null:sum(tasks.map(t=>({...t,score:t.score??0})),100),
    majority,passed:mode==='verified'&&majority};
}
