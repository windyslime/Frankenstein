import fs from 'node:fs';
import path from 'node:path';
import { objectFrom } from './delivery';
import { RunFailure } from './failures';
import { type Snapshots, workspaceRevision } from './snapshots';
import type { Candidate } from './tournament';

type Finding = {
  files:string[];
  level:'blocking'|'important'|'polish';
  evidence:string;
  action:string;
  test:string;
};
export function readFindings(text:string, files:string[]):Finding[] {
  const {issues}=objectFrom(text);
  if(!Array.isArray(issues))return [];
  const valid=(s:unknown)=>typeof s==='string'&&s.trim()&&s.length<=1800;
  return issues.flatMap((issue):Finding[]=>{
    if(!issue || !['blocking','important','polish'].includes(issue.level) ||
       !Array.isArray(issue.files)||!issue.files.length||!issue.files.every((f:unknown)=>typeof f==='string'&&files.includes(f))||
       ![issue.evidence,issue.action,issue.test].every(valid))return [];
    const {files:targets,level,evidence,action,test}=issue;
    return [{files:targets,level,evidence,action,test}];
  }).slice(0,8);
}

export type DevelopmentCosts=Partial<Record<'check'|'inspect'|'edit'|'walk',number>>;

/** Admission estimates only. Do not cap a provider response or interrupt a
 * write. Reserve another real check and an independent blind decision. */
export function developmentTime(total:number|undefined,browser:boolean,costs:DevelopmentCosts) {
  const check=Math.max(browser?25000:5000,costs.check??0);
  const inspect=Math.max(browser?75000:40000,costs.inspect??0);
  const walk=Math.max(18000,costs.walk??0);
  const edit=Math.max(browser?90000:60000,costs.edit??0);
  const finish=check+Math.max(inspect*1.3,Math.min(360000,(total??900000)*.1))+10000;
  return {check:finish+check,walk:finish+walk+inspect,inspect:finish+inspect,edit:finish+edit+check+inspect};
}

export interface Inspection {
  reviewed?:boolean;
  failures:number;
  blocking:number;
  feedback:string;
}
interface BuildOptions {
  initial:Candidate;
  pool:Snapshots;
  files:string[];
  rounds:number;
  ready():Promise<void>;
  admit(stage:'check'|'edit',pass:number,revision:string):boolean;
  observe(candidate:Candidate,pass:number,revision:string,final:boolean):Promise<Inspection>;
  edit(dir:string,feedback:string,pass:number):Promise<Candidate>;
}

/** Work on the merged tree. A trial edit is isolated from the working
 * revision. No draft is accepted here: the full verifier and blind review
 * still run on the actual chosen bytes. */
export async function refineBuild(opts:BuildOptions) {
  const {pool,initial,files}=opts;
  let current=initial;
  let safest: {build:Candidate;check:Inspection}|undefined;
  const seen=new Set<string>();
  for(let i=0;i<=opts.rounds;i++){
    await opts.ready();
    const tracked:string[]=[];
    const revision=workspaceRevision(current.dir,file=>tracked.push(file));
    if(seen.has(revision))break;
    seen.add(revision);
    if(!opts.admit('check',i,revision)){
      // With no working checkpoint the latest edit still gets a real final
      // check. An optional polish must never displace a clean earlier build
      // solely because the development time ran out.
      return safest?.check.failures===0&&!safest.check.blocking?safest.build:current;
    }
    const check=await opts.observe(current,i,revision,i===opts.rounds);
    if(workspaceRevision(current.dir)!==revision)
      throw new RunFailure('conflict','集成检查改变了工作副本');
    const best:Inspection|undefined=safest?.check;
    // A skipped inspection has no opinion. Never treat missing feedback as
    // evidence that an optional edit improved a clean, reviewed build.
    if(!best||check.failures<best.failures||check.failures===best.failures&&
        !(best.reviewed&&check.reviewed===false&&!best.blocking)&&check.blocking<=best.blocking)
      safest={build:current,check};
    if(!check.feedback.trim()||i===opts.rounds||!opts.admit('edit',i+1,revision))break;
    const draft=pool.fork(current.dir);
    const next=await opts.edit(draft,check.feedback,i+1);
    const changes=pool.changedPaths(next.dir,current.dir);
    if(next.document!==undefined||changes.some(f=>!files.includes(f))||tracked.some(f=>
      !fs.lstatSync(path.join(next.dir,f),{throwIfNoEntry:false})?.isFile()))
      throw new RunFailure('permission','集成修复超出文件范围或删除了文件');
    if(!changes.length)break;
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
