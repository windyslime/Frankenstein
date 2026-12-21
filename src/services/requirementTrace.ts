import type { TaskRecord } from '../types/domain';

export const traceLabels={
  passed:'已验证通过',failed:'明确失败',blocked:'外部阻塞',missing:'尚未实现',unverified:'尚未验证',running:'执行中',
};
export type TraceState=keyof typeof traceLabels;

/** A view of persisted decisions, never a second verifier. Only the selected
 * delivery can supply a pass. Do not promote the best of unfinished rivals. */
export function requirementTrace(task:TaskRecord) {
  const b=task.runtime;
  if(!b)return;
  const version=b.requirementVersion;
  const req=b.requirement?.version===version?b.requirement:undefined;
  const chosen=task.delivery?.candidates.find(r=>r.id===task.delivery?.selected && r.requirementVersion===version &&
    r.workspaceRevision && r.verifiedAt && !r.deferred);
  const matches=(e:{candidateId?:string;requirementVersion?:number;workspaceRevision?:string;verifiedAt?:string})=>
    chosen && e.candidateId===chosen.id&&e.requirementVersion===version&&e.workspaceRevision===chosen.workspaceRevision&&
    e.verifiedAt===chosen.verifiedAt;
  const inputs=[...new Set(b.sources.filter(s=>s.startsWith('tool/read_file/')).map(s=>s.slice(15)))];
  const items=(req?.acceptance??[]).map(c=>{
    const nodes=b.nodes.filter(n=>n.acceptance.includes(c.id));
    const lead=nodes.find(n=>n.focus?.criterion===c.id);
    const row=chosen?.checks.find(r=>r.id===c.id&&matches(r));
    const ids=new Set([...(row?.evidence??[]),...(row?.checkResults??[]).flatMap(r=>r.evidence)]);
    const evidence=(chosen?.evidence??[]).filter(e=>ids.has(e.id)&&matches(e)&&!!e.digest)
      .map(({id,digest,label,kind,ok,blocked,truncated,verifiedAt,exitCode})=>({id,digest,label,kind,ok,blocked,truncated,verifiedAt,exitCode}));
    const named=c.checks?.flatMap(k=>{
      if(k.kind==='diff')return [k.target];
      if('entry' in k)return [k.entry];
      if(k.kind!=='assertion')return [];
      return k.probe.kind==='fullstack'?[k.probe.file,k.probe.handler]:[k.probe.file];
    })??[];
    const files=[...new Set([...named,...nodes.flatMap(n=>n.files)])];
    const owners=nodes.length?nodes.map(n=>n.id):[b.executionPath==='local'?'本地验证':b.executionPath==='solo'?'主执行':'主控'];
    let status:TraceState='unverified';
    if(row?.status==='passed'&&row.met&&evidence.length&&evidence.length===ids.size&&
        evidence.every(e=>e.ok&&!e.blocked&&!e.truncated))status='passed';
    else if(row?.status==='blocked'||evidence.some(e=>e.blocked))status='blocked';
    else if(row?.status==='failed'||evidence.some(e=>!e.ok))status='failed';
    else if(task.running&&nodes.some(n=>n.status==='running'))status='running';
    else if(chosen&&c.checks?.some(k=>k.kind==='diff'&&k.operation==='create'&&!k.anyOf&&
      !chosen.files?.some(f=>f.path===k.target)&&!chosen.evidence.some(e=>e.target===k.target&&matches(e))))status='missing';
    return {id:c.id,behavior:c.text,...(lead?{focus:{...lead.focus!,owner:lead.id}}:{}),readings:c.readings??[],checks:c.checks??[],owners,files,status,evidence,
      reason:row?.reason,defects:b.defects?.filter(d=>d.requirement===version&&
        (d.file&&files.includes(d.file)||owners.includes(d.owner))).map(d=>d.id)??[]};
  });
  const published=!!(b.state==='Completed'&&chosen?.passed&&task.delivery?.published&&b.bestCandidateId===chosen.id&&
    b.publishedRevision===chosen.workspaceRevision&&items.length&&items.every(i=>i.status==='passed'));
  return {runId:b.runId,version,original:b.originalRequest,inputs,sourceDigest:req?.digest,constraints:req?.constraints,
    changes:b.steering?.changes.map(({content,key})=>({content,key})),candidate:chosen?.id,revision:chosen?.workspaceRevision,
    published,items};
}
