import { freeBilling } from '../src/services/freeBilling';
import { randomUUID } from 'node:crypto';
import type { TaskRun } from './taskRun';
import type { TaskRecord } from '../src/types/domain';
import type { RunStore } from './runStore';
import type { FrankensteinDatabase } from './db';
import { RunFailure } from './failures';
import { pendingChanges } from './steering';

export type Control = 'pause' | 'resume' | 'cancel';
interface Receipt {
  id:string;
  action:Control;
  owner:string;
  handled?:boolean;
}
const key='control/live';

export function taskStatus(db:FrankensteinDatabase, task:TaskRecord) {
  const b=task.runtime;
  return {
    id:task.id, billing:freeBilling(task), turn:task.turnCount, runId:b?.runId, version:b?.requirementVersion,
    state:b?.state ?? task.state, running:task.running, paused:task.paused, seq:b?.seq,
    pending:b ? pendingChanges(db.runs,b.runId).length : 0,
    unresolved:b ? db.runs.unknown(b.runId) : [], recovery:b?.recovery?.reason,
    published:b?.publishedRevision, superseded:b?.superseded, steering:b?.steering?.reopened,
    nodes:b?.nodes.map(n=>({id:n.id,status:n.status,owner:n.owner})),
  };
}

// A command is for one live process instance, never for a future recovery.
// Only the owner touches its abort signals. Waiting clients verify the
// persisted state, since a request alone does not prove an interruption.
export async function controlOwner(db:FrankensteinDatabase,task:TaskRecord,action:Control,timeoutMs=15000){
  const {runId,ownerInstance:owner}=task.runtime??{};
  if(!runId||!owner||!task.running)throw new RunFailure('conflict','此运行当前没有在线执行者');
  const id=db.runs.update<Partial<Receipt>,string>(runId,key,()=>({}),prior=>{
    const current=db.getTask(task.id);
    const b=current?.runtime;
    if(!current?.running||b?.runId!==runId||b.ownerInstance!==owner||b.publishedRevision||
       db.runs.unknown(runId).some(op=>op.startsWith('publish/')))
      throw new RunFailure('conflict','任务已结束、变更或正在发布');
    if(prior.id&&prior.owner===owner&&prior.handled===undefined){
      if(prior.action===action)return prior.id;
      if(action!=='cancel')throw new RunFailure('conflict','请先等待上次控制生效');
    }
    if(action!=='cancel' && current.paused===(action==='pause')) return '';
    const id=randomUUID();
    Object.assign(prior,{owner,action,id,handled:undefined});
    return id;
  });
  const deadline=Date.now()+timeoutMs;
  do{
    const current=db.getTask(task.id);
    if(!current || current.runtime?.runId!==runId)break;
    if(action==='cancel'?current.runtime.state==='Cancelled':current.running&&current.paused===(action==='pause'))
      return taskStatus(db,current);
    const reply=db.runs.get<Receipt>(runId,key);
    if(!current.running||reply?.id!==id||reply.handled===false)break;
    await new Promise(resolve=>setTimeout(resolve,40));
  }while(Date.now()<deadline);
  throw new RunFailure('conflict','尚未确认控制结果，请用 task status 核对');
}

export function watchControls(runs:RunStore,run:TaskRun){
  const board=run.task.runtime!;
  const runId=board.runId;
  let last='',closed=false;
  function dispatch(){
    if(closed||run.controller.signal.aborted)return;
    const c=runs.get<Receipt>(runId,key);
    if(!c||c.handled!==undefined||c.id===last||c.owner!==board.ownerInstance)return;
    last=c.id;
    const handle=c.action==='cancel'?run.stop():c.action==='pause'?run.requestPause():Promise.resolve(run.resume());
    void handle.then(ok=>{
      if(!closed)runs.update<Partial<Receipt>,void>(runId,key,()=>({}),row=>{
        if(row.id===c.id)row.handled=ok;
      });
    }).catch(()=>{ /* The requester also checks durable state. */ });
  }
  // Check both before dispatching new work and while a call or pause is pending.
  run.checkControls=dispatch;
  const timer=setInterval(()=>{
    try{dispatch()}catch{ /* A locked DB will be retried at the next safe boundary. */ }
  },150);
  timer.unref?.();
  return ()=>{closed=true;run.checkControls=undefined;clearInterval(timer)};
}
