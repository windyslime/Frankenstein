import type { WorkNode } from '../src/types/runtime';
import { compileGraph } from './dag';
import { RunFailure } from './failures';
import { digest } from './runStore';

export const changeGuidance='确需增删、拆分、合并或重开节点时，可用 replacement 完整节点数组代替 revisions，并在 instruction 写明依据。'+
  '沿用原节点字段，不增减已有文件总范围、验收、已授权角色与总预算，不提高单文件重试或时限。可加 reopen 编号数组。';

function definition(n:WorkNode){
  return [n.id,n.owner,n.files,n.dependencies,n.acceptance,n.contract,n.input,n.output,n.budgetCny,n.retries,n.timeoutMs,...(n.focus?[n.focus]:[])];
}
function reject(detail:string):never{throw new RunFailure('planning','分工变更被拒绝，'+detail)}

// Changes are admitted only at a scheduler boundary with a fixed file universe.
// A revoked writer cannot quietly remove its file or acceptance obligation.
export function reshapeGraph(current:WorkNode[],replacement:unknown,workspace:string,checks:string[],reopen:unknown=[]){
  if(!current.length||!Array.isArray(replacement)||!replacement.length)reject('缺少完整分工');
  if(current.some(n=>n.status==='running'))reject('仍有节点运行中');
  const limit=current.reduce((s,n)=>s+n.budgetCny,0);
  const nodes=compileGraph(replacement,workspace,limit,checks);
  const old=new Map(current.map(n=>[n.id,n]));
  const coverage=new Map(current.flatMap(n=>n.files.map(f=>[f,n] as const)));
  if(!Array.isArray(reopen)||reopen.some(x=>!nodes.some(n=>n.id===x)))reject('重开了不存在的节点');
  const affected=new Set<string>(reopen);
  for(const n of nodes){
    if(!current.some(prior=>n.owner===prior.owner))reject('引入了未授权角色');
    for(const f of n.files){
      const prev=coverage.get(f)??reject('超出原定文件范围');
      if(n.timeoutMs>prev.timeoutMs||n.retries>prev.retries)reject('提高了时限或重试额度');
      if(prev.acceptance.some(id=>!n.acceptance.includes(id)))reject('移除了文件对应的必验项');
      coverage.delete(f);
    }
    const prev=old.get(n.id);
    if(!prev||digest(definition(n))!==digest(definition(prev)))affected.add(n.id);
  }
  if(coverage.size)reject('遗漏文件');
  let size=-1;
  while(size!==affected.size){
    size=affected.size;
    for(const n of nodes)if(n.dependencies.some(id=>affected.has(id)))affected.add(n.id);
  }
  for(const n of nodes)if(!affected.has(n.id))Object.assign(n,old.get(n.id));
  const retired=current.filter(n=>!nodes.some(m=>m.id===n.id)).map(n=>n.id);
  const reopened=nodes.filter(n=>affected.has(n.id)).map(n=>n.id);
  return {nodes,retired,reopened,before:digest(current.map(definition)),after:digest(nodes.map(definition))};
}

// The planner's input is durable. An interrupted wave must not replan on
// its own output or charge another call after an accepted response.
export function planGraphChange(board:import('../src/types/runtime').RunBoard,runs:import('./runStore').RunStore,wave:number){
  const key='graph/input/'+wave;
  const prior=runs.get<{nodes:WorkNode[];requests:unknown[]}>(board.runId,key);
  if(prior)return prior;
  const history=board.graphChanges??[];
  const nodes=board.nodes.map(n=>{
    const agreed=board.team?.tasks.find(t=>t.id===n.id);
    return !history.length&&agreed?{...n,contract:agreed.contract}:n;
  });
  const requests=(board.team?.messages??[]).filter(m=>m.status==='disputed'||m.to==='@lead'&&(m.status==='pending'||m.resolution==='integrate'))
    .map(({id,kind,revision,from,body,evidence})=>({id,kind,revision,from,body,evidence}));
  const value={nodes,requests};
  runs.put(board.runId,key,value);
  return value;
}

export function admitGraphChange(board:import('../src/types/runtime').RunBoard,runs:import('./runStore').RunStore,
  wave:number,update:Record<string,unknown>){
  if(update.replacement===undefined&&update.reopen===undefined)return;
  if(typeof update.instruction!=='string'||!update.instruction.trim()||update.instruction.length>8000||
      update.action==='observe')reject('需要可核实的重排依据');
  const {nodes}=planGraphChange(board,runs,wave);
  const plan=reshapeGraph(nodes,update.replacement??nodes,board.workspace,
    board.requirement!.acceptance.map(c=>c.id),update.reopen);
  if(!plan.reopened.length)return;
  const {nodes:next,...change}=plan;
  const history=board.graphChanges??=[];
  const prior=history.find(x=>x.wave===wave);
  if(prior&&prior.after!==change.after)reject('同一轮已批准其他分工');
  if(!prior)history.push({...change,wave,reason:update.instruction});
  board.nodes=next;
  runs.put(board.runId,'graph/approved/'+wave,plan);
}
