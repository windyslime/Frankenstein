import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {runProbe} from './probes';
import {earlyProbe,observedChecks,type TestPlan} from './verificationPlan';
import {emptySuite,noTests} from './testDiscovery';
import {interfacePlan} from './interfacePlan';
import {runModuleCases} from './moduleChecks';
import { availableChecks, isolatedCheck } from './agentChecks';
import { commandBlocker } from './failures';
import { projectCheckName } from './projectVerifier';
import { diagnosticLocations, scopedLocations } from './projectRepair';
import { digest, type RunStore } from './runStore';
import { workspaceRevision, type Snapshots } from './snapshots';
import type { ToolExecutionContext, ToolExecutionOutput } from './tools';
import type { Evidence } from '../src/types/domain';
import type { Trial, Defect } from '../src/types/engineering';
import type { RunBoard, WorkNode } from '../src/types/runtime';

export function trialEnvironment(ctx: ToolExecutionContext) {
  return digest([process.platform,process.arch,process.versions.node,ctx.activeTier,ctx.isolatedCommand?.projectCheck,
    ctx.rules,[...ctx.taskApprovedResources].sort()]);
}

function subject(e: Evidence) {
  if (e.kind==='command' && e.command) return e.command;
  return (e.entry ? e.entry + '/' : '') + e.label + '/' + digest([e.kind,e.probe,e.page,e.checkIds]).slice(0,16);
}

function expectedExit(board:RunBoard, command:string) {
  const check=board.requirement?.acceptance.flatMap(c=>c.checks??[]).find(c=>c.kind==='command'&&c.command===command);
  return check?.kind==='command'?check.exitCode??0:0;
}

// Capture the registered check before adding peer context or recovery hints.
// A preview never discharges a mandatory acceptance check.
export function recordPreview(board:RunBoard, revision:string, ctx:ToolExecutionContext,
  member:string, id:string, command:string, out:ToolExecutionOutput) {
  const code=out.previewExitCode;
  const expected=expectedExit(board,command);
  const blockedBy=commandBlocker(code,out.status==='blocked');
  const blocked=!!out.emptySuite||!!blockedBy;
  const observation:Evidence={kind:'command',command,id,label:command,log:ctx.vault.redact(out.outputForModel),
    expectedExitCode:expected,exitCode:code,durationMs:out.durationMs,blocked,blockedBy,ok:!blocked&&code===expected};
  recordTrials(board,revision,'preview',[observation],trialEnvironment(ctx),[member]);
}

// Receipts are for diagnosis. The independent verifier still checks all mandatory
// assertions against the exact candidate, including after a handoff or a fusion.
export function recordTrials(board: RunBoard, revision: string, phase: Trial['phase'],
  evidence: Evidence[], environment: string, members = board.nodes.map(n=>n.id)) {
  const requirement = board.requirementVersion;
  const failed=evidence.filter(e=>!e.ok);
  const locations = phase==='preview'
    ? scopedLocations(failed,new Set(board.nodes.filter(n=>members.includes(n.id)||members.includes('@lead')).flatMap(n=>n.files)))
    : diagnosticLocations(evidence,failed,board.nodes.flatMap(n=>n.files));
  const trials: Trial[] = [];
  const checked = evidence.filter(e=>e.kind==='command' && e.command || e.kind==='browser' || e.kind==='assertion');
  for (const e of checked) {
    const scenario = subject(e);
    const expected = e.kind==='command' && e.command ? '退出码 ' + (e.expectedExitCode ?? 0) :
      board.requirement?.acceptance.find(c=>c.id===e.criterion)?.text ?? e.label;
    const outcome = e.blocked ? 'blocked' : e.ok ? 'passed' : 'failed';
    const sample: Trial = {revision,requirement,phase,environment,members,scenario,expected,
      evidence:e.digest ?? digest([revision,requirement,environment,e.kind,e.id,scenario,e.log,e.exitCode]),
      outcome, actual:e.log.slice(0,1800),time:e.verifiedAt ?? new Date().toISOString(),
      exitCode:e.exitCode,durationMs:e.durationMs};
    trials.push(sample);
    const history = board.trials ??= [];
    if (history.some(x=>x.evidence===sample.evidence && x.phase===phase)) continue;
    history.push(sample);
    const id=digest([board.runId,requirement,environment,scenario,expected]);
    let defect = board.defects?.find(d=>d.id===id);
    if (!defect && outcome==='passed') continue;
    const loc = locations.find(l=>l.source===e.id);
    const file = loc?.file ?? e.target;
    if (!defect) {
      const owner=board.nodes.find(n=>file&&n.files.includes(file))?.id ?? (phase==='preview'?members[0]:'head');
      defect={id,requirement,scenario,owner,assignedTo:owner,firstRevision:revision,
        file,line:loc?.line,attempts:[],status:'open',next:''};
      (board.defects??=[]).push(defect);
    }
    if (outcome!=='passed') {
      if (loc) {
        defect.line=loc.line;
        defect.file=loc.file;
        defect.owner=board.nodes.find(n=>n.files.includes(loc.file))?.id ?? 'head';
      }
      // A partial join missing a dependency is not a final implementation verdict.
      defect.assignedTo=phase==='integration' ? 'head' : defect.owner;
      defect.verifiedRevision=undefined;
      defect.status=outcome==='blocked'?'blocked':'open';
      const repeats=defect.attempts.filter(t=>t.outcome==='failed'&&t.revision!==revision).length;
      defect.next=outcome==='blocked'?'先核对权限、运行时和依赖，再运行原场景':
        (repeats ? '原假设未解决，主控核对调用方与数据流，换实验或接管。' : '')+
        '用当前日志定位并修改，重跑 '+scenario+' 及相邻回归';
    } else if (phase==='acceptance'||phase==='package') {
      const failedOnSameSource=defect.attempts.some(a=>a.outcome==='failed'&&a.revision===revision);
      const clean=checked.every(item=>item.ok&&!item.blocked);
      if (clean && !failedOnSameSource) {
        defect.status='verified';
        defect.verifiedRevision=revision;
        defect.next='原场景已复测，交付仍取决于全部必验项';
      } else {
        defect.status='retest';
        defect.next=failedOnSameSource?'同版结果不一致，核查稳定性':'仍需相邻回归';
      }
    } else {
      defect.status='retest';
      defect.next='由独立验收重跑原场景和相邻回归';
    }
    if (!defect.attempts.some(t=>t.evidence===sample.evidence&&t.phase===phase)) defect.attempts.push(sample);
  }
  return trials;
}

export function defectAdvice(defect:Defect) {
  const last=defect.attempts.at(-1);
  return [defect.scenario,defect.file,defect.line,last?.expected,last?.actual,defect.next].filter(Boolean).join(' · ');
}

// A project-check may require a complete package or private comparison data.
// It runs only on the complete submission via its registered host protocol.
export async function tryAssembly(phase:'baseline'|'join', pool:Snapshots, dir:string, members:WorkNode[],
  board:RunBoard, runs:RunStore, ctx:ToolExecutionContext, commands:string[], plan?:TestPlan) {
  const allowed=availableChecks(commands,ctx).filter(c=>c!==projectCheckName);
  const focus=members.find(n=>n.focus)?.focus;
  const probe=plan&&earlyProbe(plan,focus);
  if (!allowed.length&&!probe) return '';
  const revision=workspaceRevision(dir);
  const environment=trialEnvironment(ctx);
  const results:Evidence[]=members.flatMap(n=>n.files.map(file=>({
    kind:'diff' as const,target:file,id:file,label:file,log:'',ok:true
  })));
  for (const command of allowed) {
    ctx.signal.throwIfAborted();
    const input=[board.requirement?.digest,revision,environment,command];
    const key='assembly/'+digest(input);
    const ticket=runs.begin<Evidence>(board.runId,key,input);
    if(ticket.replay) { results.push(ticket.result); continue; }
    try {
      const out=await isolatedCheck(command,pool.fork(dir),{...ctx,onCommandResult:undefined,requestPermission:async()=>false});
      const code=out.commandResult?.exitCode;
      const blockedBy=commandBlocker(code,out.status==='blocked');
      const expected=expectedExit(board,command);
      const empty=expected===0&&code===0&&emptySuite(command,out.outputForModel);
      const row:Evidence={id:key,kind:'command',command,expectedExitCode:expected,label:command,ok:!empty&&!blockedBy&&code===expected,
        log:(empty?noTests+"\n":"")+ctx.vault.redact(out.outputForModel),blocked:empty||!!blockedBy,blockedBy,exitCode:code,durationMs:out.durationMs};
      runs.settle(board.runId,key,'done',row);
      results.push(row);
    } catch(error) {
      runs.settle(board.runId,key,'unknown');
      throw error;
    }
  }
  // Execute exactly one pre-authorized public assertion, never planner text.
  // Discard screenshots and writes. Final proof still runs from the package.
  if(plan&&probe){
    ctx.signal.throwIfAborted();
    const input=[board.requirement?.digest,revision,environment,'workflow',probe];
    const key='assembly/'+digest(input);
    const ticket=runs.begin<Evidence>(board.runId,key,input);
    if(ticket.replay)results.push(ticket.result);
    else {
      const out=fs.mkdtempSync(path.join(os.tmpdir(),'frank-workflow-'));
      try{
        const fork=()=>pool.fork(dir);
        const trial=await runProbe(probe,{...ctx,workspacePath:fork(),onCommandResult:undefined,requestPermission:async()=>false},
          out,results,plan.noCommands&&!(plan.apiOnly&&probe.kind==='api'),fork);
        ctx.signal.throwIfAborted();
        const {criterion,...params}=probe;
        const row:Evidence={id:key,kind:'assertion',criterion,validator:probe.kind,probe:params,ok:trial.ok,
          label:trial.label,blocked:trial.blocked,blockedBy:trial.blockedBy,log:ctx.vault.redact(trial.log)};
        row.checkIds=observedChecks(plan,row);
        runs.settle(board.runId,key,'done',row);
        results.push(row);
      }catch(error){
        runs.settle(board.runId,key,'unknown');
        throw error;
      }finally{fs.rmSync(out,{recursive:true,force:true})}
    }
  }
  // A consumer of the first merge may itself own the test suite. Exercise
  // the pairs already present, without marking the absent tests as failures
  // or reusing a partial-tree observation as final acceptance evidence.
  if(phase==='join'&&board.team&&allowed.some(c=>/^node --test(?: |$)/.test(c))){
    const files=new Set(members.flatMap(m=>m.files));
    const plan=interfacePlan({commands:allowed,noCommands:false,browser:false,replay:false},board.team);
    for(const {id,cases} of plan.bridges??[]){
      if(!cases.every(c=>files.has(c.file)))continue;
      ctx.signal.throwIfAborted();
      const input=[board.requirement?.digest,revision,environment,'bridge',id,cases];
      const key='assembly/'+digest(input);
      const ticket=runs.begin<Evidence>(board.runId,key,input);
      if(ticket.replay){results.push(ticket.result);continue}
      try{
        const out=await runModuleCases(cases,pool,dir,
          {...ctx,onCommandResult:undefined,requestPermission:async()=>false},'bridge');
        const row={...out,id:key,label:'跨模块联调 · '+id.slice(0,10),log:ctx.vault.redact(out.log)};
        runs.settle(board.runId,key,'done',row);
        results.push(row);
      }catch(error){
        runs.settle(board.runId,key,'unknown');
        throw error;
      }
    }
  }
  const rows=recordTrials(board,revision,phase,results,environment,members.map(n=>n.id));
  return rows.map(row=>[phase==='baseline'?'修改前基线':'上游合并试跑（仅含上游，缺少下游时不能定性）',
    row.scenario,row.outcome,row.expected,row.actual].join('\n')).join('\n');
}
