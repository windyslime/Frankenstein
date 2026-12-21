import type {Evidence,CompetitionMeasurement} from '../src/types/domain';
import type {ProbeSpec} from '../src/types/verification';
import {hardwareDigest,validSeries} from './performanceSeries';
import {digest} from './runStore';
import type {Finding} from './developmentFindings';

// A reviewer can identify a line from an already executed check. The host
// only compares observations and never dispatches text supplied here.
export function recheckOutputs(){
  const pending=new Map<string,NonNullable<Finding['recheck']>&{install?:string}>();
  return (evidence:Evidence[],issues:Finding[])=>{
    const output=(command:string)=>{
      const rows=evidence.filter(r=>r.command===command&&r.kind==='command');
      const e=rows[0];
      if(rows.length!==1||!e.ok||e.blocked||e.truncated||e.exitCode!==0)return;
      return {install:e.install,lines:new Set(e.log.split(/\r?\n/))};
    };
    const observed:string[]=[];
    for(const [id,rule] of pending){
      const row=output(rule.command);
      if(row&&row.install===rule.install&&row.lines.has(rule.after)&&!row.lines.has(rule.before))
        observed.push(id);
    }
    for(const issue of issues){
      const rule=issue.recheck;
      if(!rule||issue.level==='polish')continue;
      const row=output(rule.command);
      if(row&&row.lines.has(rule.before)&&!row.lines.has(rule.after)){
        const id=digest([rule.command,row.install,rule.before,rule.after]);
        pending.set(id,{...rule,install:row.install});
      }
    }
    return observed;
  };
}

// The product reviewer sees one build's observable behavior. Source review
// and measured implementation work have their own, separate inputs.
export function firstUse(evidence:Evidence[]){
  return evidence.filter(e=>!e.inputSnapshot&&['browser','assertion','command'].includes(e.kind));
}

export function gainEvidence(evidence:Evidence[],probes:ProbeSpec[]){
  const observations=new Set<string>();
  const metrics:{row:Evidence;value:CompetitionMeasurement}[]=[];
  for(const e of evidence){
    if(!e.ok||e.blocked||e.truncated)continue;
    if(e.kind==='browser'&&e.observation?.flowComplete){
      for(const row of e.observation.assertions??[]){
        if(row.passed&&row.actual===row.expected&&row.scenario)observations.add(row.scenario);
      }
    }
    if(e.kind!=='command'||e.exitCode!==0)continue;
    if(e.measurement){metrics.push({row:e,value:e.measurement});continue}
    const series=e.observation?.series;
    if(!series||series.hardware!==hardwareDigest())continue;
    const probe=probes.find(p=>p.kind==='performance'&&p.command===e.command&&p.samples!==undefined);
    if(probe?.kind!=='performance'||!probe.samples||!probe.statistic||e.durationMs===undefined||
      !validSeries(probe,series,e.durationMs))continue;
    const id=digest([probe,series.hardware,series.method,e.install]);
    metrics.push({row:e,value:{id,label:probe.command+' '+probe.statistic+' (ms)',direction:'min',
      samples:probe.samples,value:e.durationMs,feedback:e.log}});
  }
  const metric=metrics.length===1?metrics[0]:undefined;
  return {observations:[...observations].sort(),measurement:metric?.value,
    measuredEvidence:evidence.map(e=>e===metric?.row?{...e,measurement:metric.value}:e)};
}
