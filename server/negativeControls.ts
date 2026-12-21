import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inspectWorkspaceWebpage, renderedPage } from './headlessInspect';
import { pageSurvey,type UserFlow,type PageTarget,type Survey } from './userFlows';
import type { Observation } from '../src/types/verification';
import type { Snapshots } from './snapshots';
import { digest } from './runStore';

export function assertions(flow:UserFlow,result:unknown):NonNullable<Observation['assertions']>{
  const trace=(result as Survey|undefined)?.trace;
  return flow.steps.flatMap((s,index)=>{
    if(s.act!=='assert')return [];
    const row=trace?.[index];
    return [{step:index+1,expected:s.equals,actual:row?.actual,
      passed:row?.act==='assert'&&row.ok&&row.actual===s.equals}];
  });
}

// Only a saved value that was supplied on this path can disprove persistence.
// Blank rendering, an unavailable engine or a missing control proves nothing.
export async function challengeSave(flow:UserFlow,page:PageTarget,pool:Snapshots,dir:string,
  output:string,signal:AbortSignal):Promise<Observation['negativeControl']>{
  const reopen=flow.steps.findIndex(s=>s.act==='reopen');
  if(reopen<1)return;
  const values=flow.steps.slice(0,reopen).flatMap(s=>s.act==='fill'||s.act==='select'?[s.value]:[]);
  const targets=flow.steps.flatMap((s,i)=>i>reopen&&s.act==='assert'&&typeof s.equals==='string'&&
    values.some(v=>v.length>0&&String(s.equals).includes(v))?[i+1]:[]);
  if(!targets.length)return;
  signal.throwIfAborted();
  const control=await inspectWorkspaceWebpage({workspacePath:pool.fork(dir),entryPath:page.entry,
    viewportWidth:page.width,viewportHeight:page.height,signal,isolatedWorld:true,driveInput:true,
    clearBeforeReopen:true,evalScript:pageSurvey(flow.steps),screenshotAbsPath:path.join(output,randomUUID()+'.png')});
  signal.throwIfAborted();
  const rows=assertions(flow,control.evalResult);
  const failure=rows.find(r=>targets.includes(r.step)&&!r.passed&&r.actual!==undefined&&r.actual!==r.expected);
  const detected=renderedPage(control)&&!!failure;
  return {kind:'clearStorage',detected,scenario:digest([page,flow.steps]),failedAt:failure?.step,
    observation:digest([control.mode,control.ok,rows])};
}
