import type { TaskRecord } from '../src/types/domain';
import type { ProjectFact } from '../src/types/team';

/** Resolve the revision chain before applying visibility. A narrower successor
 * must not expose the superseded contract to its former readers. */
export function effectiveFacts(facts:ProjectFact[], version:number, member:string) {
  const active=new Map<string,ProjectFact>();
  for(const f of facts){
    if(f.requirement!==version)continue;
    const previous=active.get(f.key);
    if(!previous || (f.replaces===previous.version && f.version===previous.version+1))active.set(f.key,f);
  }
  return [...active.values()].filter(f=>member==='@lead'||f.scope.includes(member)||f.scope.includes('*'));
}

export function projectFacts(task:TaskRecord, member:string):ProjectFact[] {
  const b=task.runtime!;
  const version=b.requirementVersion;
  const current=(key:string,value:string,source:string,kind:ProjectFact['kind']='decision',owner='head'):ProjectFact=>
    ({key,value,source,kind,owner,version,requirement:version,revision:b.workspaceRevision,scope:['*']});
  const facts=[current('goal',b.originalRequest,'user','decision','user')];
  const req=b.requirement;
  if(req?.version===version){
    for(const c of req.acceptance)facts.push(current('acceptance/'+c.id,c.text,'requirement/'+req.digest));
    if(req.constraints)facts.push(current('permissions',JSON.stringify(req.constraints),'requirement/'+req.digest));
    for(const [i,c] of req.intent.constraints.entries())facts.push(current('constraint/'+i,c,'requirement/'+req.digest));
  }
  facts.push(current('environment',[process.platform,process.arch,process.version].join(' '),'host','observation'));
  const team=b.team?.requirement===version ? b.team : undefined;
  if(team)facts.push(...effectiveFacts(team.facts,version,member));
  else for(const node of b.nodes)facts.push(current('contract/'+node.id,node.contract,'plan/'+node.id,'decision',node.id));
  if(b.profile?.disabled.includes('facts'))return facts.filter(f=>f.kind==='decision'||f.source==='host');
  for(const t of b.trials??[]){
    if(t.requirement!==version||!(member==='@lead'||t.members.includes(member)))continue;
    facts.push({...current('result/'+t.evidence,JSON.stringify({scenario:t.scenario,actual:t.actual,outcome:t.outcome,
      environment:t.environment,phase:t.phase}),t.evidence,'observation','verifier'),revision:t.revision,scope:t.members});
  }
  for(const d of b.defects??[]){
    if(d.requirement!==version||d.status==='verified'||!(member==='@lead'||member===d.assignedTo||member===d.owner))continue;
    const last=d.attempts.at(-1);
    facts.push({...current('next/'+d.id,d.next,last?.evidence??d.id,'hypothesis',d.assignedTo),
      revision:last?.revision??d.firstRevision,scope:[d.assignedTo,d.owner]});
  }
  return facts;
}
