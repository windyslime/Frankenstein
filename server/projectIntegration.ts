import fs from 'node:fs';
import path from 'node:path';
import { RunFailure } from './failures';
import { type Snapshots, workspaceRevision } from './snapshots';
import type { RepairGroup } from './projectRepair';
import type { Candidate } from './tournament';
import type {Refinement} from '../src/types/engineering';
import type { CandidateReport, CompetitionMeasurement, Evidence, LedgerEvent } from '../src/types/domain';

export { readFindings, type Finding } from './developmentFindings';

export type DevelopmentCosts=Partial<Record<'check'|'inspect'|'edit'|'walk',number>>;

// Keep blind latency attributable to its reviewer. Process and regression
// checks run afterwards, so they also consume the next wave's deadline.
export function reviewTime(
  ledger: readonly Pick<LedgerEvent,'type'|'runId'|'operation'|'latencyMs'>[],
  runId: string,
  report?: Pick<CandidateReport,'id'|'reviewDurationMs'>,
) {
  if (!report) return 0;
  const followups = ['history/'+report.id, 'regression/'+report.id];
  return ledger.reduce((ms, event) =>
    event.type === 'usage' && event.runId === runId && followups.includes(event.operation ?? '')
      ? ms + (event.latencyMs ?? 0) : ms, report.reviewDurationMs ?? 0);
}

/** A second wave is useful only if it can gather new evidence and finish
 * another blind review. Do not require the cost of a rewrite for a missing
 * observation. Cache hits can make a CLI verification nearly free. */
export function minimumReworkTime(browser:boolean,costs:DevelopmentCosts,reviewMs=0) {
  return Math.max(browser?25000:3000,costs.check??0)+
    Math.max(browser?45000:20000,reviewMs)+Math.max(10000,costs.walk??0);
}

/** Admission estimates only. Do not cap a provider response or interrupt a
 * write. Reserve another real check and an independent blind decision. */
export function developmentTime(total:number|undefined,browser:boolean,costs:DevelopmentCosts,priorReviewMs=0) {
  const check=Math.max(browser?25000:5000,costs.check??0);
  const inspect=Math.max(browser?75000:40000,costs.inspect??0);
  const walk=Math.max(18000,costs.walk??0);
  const edit=Math.max(browser?90000:60000,costs.edit??0);
  const finish=check+Math.max(inspect*1.3,priorReviewMs,Math.min(360000,(total??900000)*.1))+10000;
  // A failing runtime check already tells us what to investigate. A polish
  // still needs room for another internal check before the final handoff.
  // Both routes reserve a full verification and independent review.
  return {check:finish+check,walk:finish+walk+inspect,inspect:finish+inspect,
    repair:finish+edit, reviewAndRepair:finish+inspect+edit, edit:finish+edit+check+inspect};
}

export interface Inspection {
  observations?:string[];
  /** Distinct in-scope files in failed runtime checks. Never reviewer prose or timestamps. */
  sites?:string[];
  reviewed?:boolean;
  failures:number;
  blocking:number;
  feedback:string;
  measurement?:CompetitionMeasurement;
  groups?:RepairGroup[];
  views?:Evidence[];
}

type Decision=Omit<Refinement,'candidate'>;
function compare(current:Inspection,revision:string,prior?:Inspection,previous?:string):Decision {
  const before=new Set(prior?.observations),after=new Set(current.observations);
  const lost=[...before].filter(id=>!after.has(id)).length;
  const added=[...after].filter(id=>!before.has(id)).length;
  const a=current.measurement,b=prior?.measurement;
  const same=a&&b&&a.id===b.id&&a.samples===b.samples&&a.direction===b.direction&&a.label===b.label;
  const choose=(selected:boolean,reason:string):Decision=>({
    revision,previous,selected,reason,lost,added,retained:selected?revision:previous!,
    metric:a&&{id:a.id,direction:a.direction,samples:a.samples,before:same?b.value:undefined,after:a.value}
  });
  if(!prior)return choose(true,'首次试跑，作为后续对照');
  if(current.failures!==prior.failures)return choose(current.failures<prior.failures,'比较未通过的必验项');
  if(!prior.failures&&!prior.blocking&&lost)return choose(false,'未复现之前已验证的操作结果');
  if(prior.reviewed&&current.reviewed!==true&&!prior.blocking)return choose(false,'缺少同等独立复查');
  if(current.blocking!==prior.blocking)return choose(current.blocking<prior.blocking,'比较可复现的阻断问题');
  if(b){
    if(!same)return choose(false,'缺少相同条件的测量');
    if(a.value!==b.value)return choose(a.direction==='max'?a.value>b.value:a.value<b.value,'比较同一目标的实测值');
  }
  if(current.reviewed&&prior.reviewed===false&&!current.blocking)return choose(true,'补齐独立复查');
  if(added&&!lost&&current.reviewed)return choose(true,'保留已验证行为并新增可核对的结果');
  return choose(false,'没有可观察的改善，保留原版本');
}
interface BuildOptions {
  initial:Candidate;
  priorFailure?:{revision:string;check:Inspection};
  pool:Snapshots;
  files:string[];
  /** Only set for callers requesting a fixed experiment budget. */
  rounds?:number;
  ready():Promise<void>;
  admit(stage:'check'|'edit'|'repair',pass:number,revision:string):boolean;
  decide?(row:Decision):void;
  observe(candidate:Candidate,pass:number,revision:string,final:boolean,changed:string[]):Promise<Inspection>;
  edit(dir:string,feedback:string,pass:number,groups?:RepairGroup[],views?:Evidence[]):Promise<Candidate>;
}

/** Work on the merged tree. A trial edit is isolated from the working
 * revision. No draft is accepted here: the full verifier and blind review
 * still run on the actual chosen bytes. */
export async function refineBuild(opts:BuildOptions) {
  const {pool,initial,files}=opts;
  let current=initial;
  let changed:string[]=[];
  let safest: {build:Candidate;check:Inspection;revision:string}|undefined;
  const seen=new Set<string>();
  const sites=new Set<string>();
  let stale=0,polished=false;
  for(let i=0;i<=(opts.rounds??Infinity);i++){
    await opts.ready();
    const tracked:string[]=[];
    const revision=workspaceRevision(current.dir,file=>tracked.push(file));
    if(seen.has(revision))break;
    seen.add(revision);
    const prior=i===0&&opts.priorFailure?.revision===revision&&opts.priorFailure.check.failures>0
      ?opts.priorFailure.check:undefined;
    if(!prior&&!opts.admit('check',i,revision)){
      // With no working checkpoint the latest edit still gets a real final
      // check. An optional polish must never displace a clean earlier build
      // solely because the development time ran out.
      return safest?.check.failures===0&&!safest.check.blocking?safest.build:current;
    }
    const check=prior??await opts.observe(current,i,revision,i===opts.rounds,changed);
    if(workspaceRevision(current.dir)!==revision)
      throw new RunFailure('conflict','集成检查改变了工作副本');
    const best:Inspection|undefined=safest?.check;
    // A skipped inspection has no opinion. Never treat missing feedback as
    // evidence that an optional edit improved a clean, reviewed build.
    const decision=compare(check,revision,best,safest?.revision);
    opts.decide?.(decision);
    if(decision.selected)safest={build:current,check,revision};
    if(opts.rounds===undefined){
      // Clear a stagnation streak only on a concrete reduction of defects
      // or a previously unseen location. A moving line or noisy trace never
      // extends the loop. Admission below still reserves final verification.
      const fresh=check.sites?.some(file=>!sites.has(file));
      for(const file of check.sites??[])sites.add(file);
      const improved=!best||check.failures<best.failures||
        check.failures===best.failures&&check.blocking<best.blocking;
      stale=improved||fresh?0:stale+1;
      const optional=!check.failures&&!check.blocking;
      if(stale>=2||polished)break;
      if(optional)polished=true;
    }
    const stage=check.failures>0?'repair':'edit';
    if(!check.feedback.trim()||i===opts.rounds||!opts.admit(stage,i+1,revision))break;
    const draft=pool.fork(current.dir);
    const reference=safest?.check.measurement;
    const feedback=reference?[
      '以满足功能和约束为先。当前保留版本的实测指标 '+JSON.stringify(reference),
      safest?.build!==current?'这次修改尚未优于保留版本。核实退步原因，避免再做相同试验。':'',
      check.feedback
    ].filter(Boolean).join('\n'):check.feedback;
    const next=await opts.edit(draft,feedback,i+1,check.groups,check.views);
    const changes=pool.changedPaths(next.dir,current.dir);
    if(next.document!==undefined||changes.some(f=>!files.includes(f))||tracked.some(f=>
      !fs.lstatSync(path.join(next.dir,f),{throwIfNoEntry:false})?.isFile()))
      throw new RunFailure('permission','集成修复超出文件范围或删除了文件');
    if(!changes.length)break;
    changed=changes.sort();
    current={
      ...next,
      authors:[...new Set([...current.authors,...next.authors])],
      authorIds:[...new Set([...(current.authorIds??[]),...(next.authorIds??[])])],
      toolRecords:[...(current.toolRecords??[]),...(next.toolRecords??[])],
      operations:[...(current.operations??[]),...(next.operations??[])],
      tokens:(current.tokens??0)+(next.tokens??0),
      durationMs:(current.durationMs??0)+(next.durationMs??0),
      costCny:current.costCny==null||next.costCny==null?null:current.costCny+next.costCny
    };
  }
  return safest?.build??initial;
}
