import type { RunBoard, WorkNode, FrozenRequirement, SteeringInput } from '../src/types/runtime';
import type { Snapshots } from './snapshots';
import { digest, type RunStore } from './runStore';
import { TeamBoard } from './teamBoard';
import {activeInterfaces} from './interfacePlan';
import { RunFailure } from './failures';

export const pendingChanges=(runs:RunStore,id:string)=>runs.get<SteeringInput[]>(id,'steering/inbox')??[];
export const hasChanges=(runs:RunStore,id:string)=>pendingChanges(runs,id).length>0;

type Prior = Pick<RunBoard,'runId'|'requirementVersion'|'workspaceRevision'|'workspace'|'nodes'|'tier'|'requirement'|'team'>;

/** Retain the prior graph and immutable patch references, never its verdict. */
export function inheritSteering(runs:RunStore, board:RunBoard, previous:RunBoard, changes:SteeringInput[]) {
  if(changes.some(c=>c.runId!==previous.runId||c.version!==previous.requirementVersion))
    throw new RunFailure('conflict','补充指令与原始需求版本不一致');
  const {runId,requirementVersion,workspaceRevision,workspace,nodes,tier,requirement,team}=previous;
  const prior:Prior={runId,requirementVersion,workspaceRevision,workspace,nodes,tier,requirement,team};
  runs.put(board.runId,'steering/prior',prior);
  const contracts=activeInterfaces(team);
  if(contracts)runs.put(board.runId,'steering/interfaces',contracts);
  board.steering={from:runId,version:requirementVersion,changes,reused:[],reopened:[],removed:[],
    elapsedMs:(previous.steering?.elapsedMs??0)+Math.max(0,Date.parse(previous.updatedAt)-Date.parse(previous.startedAt))};
}

function definition(n:WorkNode, spec:FrozenRequirement) {
  const rows=spec.acceptance.filter(c=>n.acceptance.includes(c.id)).map(c=>[c.text,c.requires,
    c.checks?.map(({id:_,...check})=>check)]);
  return digest([n.files,n.input,n.output,n.contract,n.dependencies,rows]);
}

export function changedNodes(old:Prior,board:RunBoard) {
  const active=board.steering!;
  const spec=board.requirement;
  const previous=old.requirement;
  if(!spec||!previous||old.workspaceRevision!==board.workspaceRevision||old.workspace!==board.workspace||
     old.tier!==board.tier||digest([previous.constraints,previous.routing])!==digest([spec.constraints,spec.routing]))
    return new Set(board.nodes.map(n=>n.id));
  const changes=active.changes.map(c=>c.content);
  const affected=new Set<string>();
  const named=new Set<string>();
  for(const node of board.nodes){
    const prior=old.nodes.find(n=>n.id===node.id);
    const approved=old.team?.tasks.find(t=>t.id===node.id);
    if(!prior||definition({...prior,contract:approved?.contract??prior.contract},previous)!==definition(node,spec))
      affected.add(node.id);
    if(changes.some(text=>node.files.some(f=>text.includes(f))))named.add(node.id);
  }
  for(const id of named)affected.add(id);
  // A change with no attributable scope is global. Never assume an edit
  // stayed local just because the old plan happened to have disjoint paths.
  if(!affected.size||changes.some(text=>!board.nodes.some(n=>n.files.some(f=>text.includes(f))))&&
     !board.nodes.some(n=>affected.has(n.id)&&!named.has(n.id)))return new Set(board.nodes.map(n=>n.id));
  for(let i=0;i<board.nodes.length;i++){
    const size=affected.size;
    for(const n of board.nodes)if(n.dependencies.some(d=>affected.has(d)))affected.add(n.id);
    if(size===affected.size)break;
  }
  return affected;
}

export function steeringReuse(runs:RunStore, board:RunBoard) {
  const active=board.steering;
  if(!active)return;
  const prior=runs.get<Prior>(board.runId,'steering/prior');
  if(!prior||prior.runId!==active.from||!prior.team)return;
  const changed=changedNodes(prior,board);
  active.reopened=[...changed];
  active.removed=prior.nodes.filter(n=>!board.nodes.some(next=>next.id===n.id)).map(n=>n.id);
  const desk=new TeamBoard(runs,prior.runId,prior.requirementVersion,prior.team.wave,prior.nodes);
  return (pool:Snapshots,node:WorkNode,base:string,revision:string)=>{
    if(changed.has(node.id))return;
    const row=prior.team?.tasks.find(t=>t.id===node.id);
    if(!row||row.base!==revision||row.state!=='submitted'||row.contract!==node.contract)return;
    const old=desk.accepted(node.id,revision);
    if(!old||row.revision!==old.revision)return;
    const dir=pool.restore(old.files,old.revision,[],base);
    if(!active.reused.includes(node.id))active.reused.push(node.id);
    return {dir,...old.result,costCny:0,tokens:0,durationMs:0};
  };
}
