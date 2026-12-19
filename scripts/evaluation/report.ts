
import { clopperPearsonTwoSided, clusterBootstrapLower95, pairedMcNemar } from '../swe-verified/stats';
import { blindResults } from './blind';
import { fingerprint } from './integrity';
import { arms, readFreeze, type Condition, type Freeze } from './registration';
import { collect, type Result } from './trials';

const ratio = (n:number,d:number) => d ? n/d : null;
const sum = (rows:Result[], value:(r:Result)=>number) => rows.reduce((n,r)=>n+value(r),0);

export function metrics(f:Freeze, group:Result[]) {
  const n=group.length;
  const tasks=new Map(f.cases.map(c=>[c.id,c]));
  const expected=tasks.size*f.experiment.repeats;
  const valid=group.filter(r=>!r.violations.length && !r.error && r.flow.complete);
  const initial=group.filter(r=>r.key.repeat===1);
  const passed=sum(group,r=>Number(r.artifactAccepted));
  const primary=sum(initial,r=>Number(r.artifactAccepted));
  const each=new Map<string,number>();
  const failures=[];
  let checks=0, covered=0, positives=0, negatives=0, missed=0, falsePositives=0, unanswered=0, unansweredPositive=0;
  for (const r of group) {
    const c=tasks.get(r.key.id)!;
    const failed:string[]=[];
    each.set(c.id,(each.get(c.id) ?? 0) + Number(r.artifactAccepted));
    for (const [n,q] of c.criteria.entries()) {
      const observed=r.final?.checks[n];
      checks++;
      if (observed?.passed && !r.error && !r.violations.length) covered++; else failed.push('C'+(n+1));
      if (q.kind!=='finding') continue;
      const answer=r.error || r.violations.length ? null : observed?.finding?.reported;
      if (q.expected) positives++; else negatives++;
      if (answer == null) { unanswered++; if (q.expected) unansweredPositive++; }
      else if (q.expected && !answer) missed++;
      else if (!q.expected && answer) falsePositives++;
    }
    if (!r.artifactAccepted) failures.push({id:c.id,domain:c.domain,repeat:r.key.repeat,failed,
      violations:r.violations,missing:r.flow.missing,delivered:r.flow.delivered,error:r.error,stop:r.stop,attempt:r.attempt});
  }
  const known=group.filter(r=>!r.metering.costUnknown);
  const billed=group.filter(r=>r.bill);
  const pricedCny=n && known.length===n ? sum(group,r=>r.metering.pricedCny) : null;
  const billedCny=n && billed.length===n ? sum(group,r=>r.bill!.billedCny) : null;
  const reviewed=valid.filter(r=>r.reviewerAccepted!==undefined && r.final);
  const complete=n===expected;
  const primaryComplete=initial.length===tasks.size && valid.length===n;
  const unansweredNegative=unanswered-unansweredPositive;
  const answeredNegative=negatives-unansweredNegative;
  return {
    expected,observed:n,complete,usable:valid.length,passed,successRate:ratio(passed,n),
    externalArtifactRate:ratio(group.filter(r=>r.final?.passed).length,n),
    deliveredRate:ratio(group.filter(r=>r.flow.delivered).length,n),
    firstPassRate:ratio(sum(valid,r=>Number(!!r.first?.passed && r.flow.firstPassed)),n),firstAvailable:valid.filter(r=>r.first).length,
    primary:{n:initial.length,passed:primary,rate:ratio(primary,initial.length),
      ci95:primaryComplete && complete ? clopperPearsonTwoSided(primary,initial.length) : null},
    repeatLower95:complete && f.experiment.repeats>1 && valid.length===n
      ? clusterBootstrapLower95([...each.values()],f.experiment.repeats):null,
    requirements:{covered,checks,rate:ratio(covered,checks)},
    detection:{positives,negatives,missed,falsePositives,unanswered,unansweredPositive,
      missRate:ratio(missed+unansweredPositive,positives),unansweredNegative,
      trueNegatives:answeredNegative-falsePositives,negativeCoverage:ratio(answeredNegative,negatives),
      falsePositiveRate:ratio(falsePositives,answeredNegative)},
    reviewerProxy:{observed:reviewed.length,
      acceptedBad:reviewed.filter(r=>r.reviewerAccepted && !r.final!.passed).length,
      rejectedGood:reviewed.filter(r=>!r.reviewerAccepted && r.final!.passed).length},
    meanReworks:ratio(sum(group,r=>r.metering.reworks),n),
    tokens:sum(group,r=>r.metering.tokens),unknownMetering:n-known.length,
    totalMs:sum(group,r=>r.durationMs),meanMs:ratio(sum(group,r=>r.durationMs),n),
    pricedCny,billedCny,bills:billed.length,
    pricedPerSuccess:pricedCny===null?null:ratio(pricedCny,passed),
    billedPerSuccess:billedCny===null?null:ratio(billedCny,passed),
    domains:[...new Set(f.cases.map(c=>c.domain))].map(domain=>{
      const rows=group.filter(r=>tasks.get(r.key.id)!.domain===domain);
      return {domain,n:rows.length,passed:rows.filter(r=>r.artifactAccepted).length};
    }),
    failures,
  };
}

export function paired(f:Freeze,rows:Result[],arm:string,baseline:string) {
  const left=rows.filter(r=>r.key.arm===arm);
  const right=rows.filter(r=>r.key.arm===baseline);
  const map=new Map(right.filter(r=>r.key.repeat===1).map(r=>[r.key.id,r]));
  const pairs=left.flatMap(r=>{
    const other=map.get(r.key.id);
    if (r.key.repeat!==1 || !other) return [];
    return [{solo:other.artifactAccepted ? 1 as const : 0 as const,frank:r.artifactAccepted ? 1 as const : 0 as const}];
  });
  const {frankOnly,soloOnly,oneSidedP,bothFail,bothPass,n}=pairedMcNemar(pairs);
  const expected=f.cases.length*f.experiment.repeats;
  const valid=n===f.cases.length && left.length===expected && right.length===expected &&
    [...left,...right].every(r=>!r.violations.length && !r.error && r.flow.complete);
  const billed=valid && [...left,...right].every(r=>r.bill);
  return {arm,baseline,n,bothFail,bothPass,armOnly:frankOnly,baselineOnly:soloOnly,valid,billed,
    difference:ratio(frankOnly-soloOnly,n),oneSidedP:valid ? oneSidedP : null,
    twoSidedP:valid ? Math.min(1,2*(frankOnly>=soloOnly ? oneSidedP :
      pairedMcNemar(pairs.map(({frank,solo})=>({solo:frank,frank:solo}))).oneSidedP)) : null};
}

export function report(root:string) {
  const f=readFreeze(root);
  const {results,pending}=collect(root,f);
  const names=arms(f.experiment);
  const conditions=(Object.keys(f.experiment.conditions) as Condition[]).map(condition=>{
    const rows=results.filter(r=>r.key.condition===condition);
    const comparisons=[['B','A'],['C','B'],['D','C'],['E','D'],['F','E'],['G','F'],['G','A'],['G','reference'],
      ...names.filter(s=>s.startsWith('G.')).map(s=>[s,'G'])]
      .filter(([a,b])=>names.includes(a) && names.includes(b)).map(([a,b])=>paired(f,rows,a,b));
    return {condition,arms:names.map(arm=>({
      arm,limits:condition==='full' && arm==='reference' && f.experiment.fullReference
        ? f.experiment.fullReference : f.experiment.conditions[condition],
      ...metrics(f,rows.filter(r=>r.key.arm===arm)),
    })),comparisons};
  });
  const ref=f.experiment.roles.reference;
  const comparisonComplete=!!ref && f.split==='holdout' && conditions.length===3 &&
    conditions.every(c=>c.comparisons.some(r=>r.baseline==='reference' && r.billed));
  return {format:f.format,profile:fingerprint(f),purpose:f.split,comparisonOnly:!!f.comparisonOnly,parent:f.parent,
    versions:f.experiment.models.map(({id,model,version,provider})=>({id,model,version,provider})),distinctTasks:f.cases.length,observed:results.length,
    planned:results.length+pending.length,pending,conditions,blind:blindResults(root,f,results),
    referenceLabel:f.experiment.referenceLabel,referenceModel:f.experiment.models.find(m=>m.id===ref)?.model,
    comparisonStatus:comparisonComplete?'配对数据齐备，需独立复核供应商版本、账单和泄漏风险':'尚未验证',
    trials:results.map(r=>({key:r.key,attempt:r.attempt,billedCny:r.bill?.billedCny,accepted:r.artifactAccepted}))};
}
