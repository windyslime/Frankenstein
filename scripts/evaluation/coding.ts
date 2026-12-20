import { buildProjectVerifier, projectCheckName } from '../../server/projectVerifier';
import { containerVerifier } from '../../server/containerVerifier';
import { buildAssignmentsFromPreset, FLASH_RIG } from '../../src/data/anatomicalSlots';
/** A first-run recorder. The only contestant interface is runTaskTurn.
 * The working tree and instructions are supplied before this process starts.
 * No solution-specific prompts, optimizer, automatic "confirm" or fallback. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EvaluationEngine,usage } from './engine';
import { readBenchmarkConfig,teamIds } from '../autonomy/config';
import { FrankensteinDatabase } from '../../server/db';
import { SecretVault } from '../../server/keychain';
import { isDirectDeepSeek } from '../../src/data/availableModels';
import { workspaceRevision } from '../../server/snapshots';
import type { TaskRecord } from '../../src/types/domain';
import { hash, manifest, read, save, models, stamp } from './decathlon/session';

export interface Trial {
  name:string;
  minutes:number;
  prompt:string;
  material:Record<string,string>;
  version?:string;
  check?:{image:string;manifest:Record<string,string>};
  directOnly?:boolean;
}
export function checkFor(local:string,check:NonNullable<Trial['check']>){
  const root=path.join(local,'tools');
  const verify=()=>{
    if(!/^sha256:[a-f0-9]{64}$/.test(check.image)||!check.manifest['check.sh']||
      JSON.stringify(manifest(root))!==JSON.stringify(check.manifest))throw Error('Project verifier changed');
  };
  verify();
  const run=containerVerifier(check.image,{shell:'/bin/sh',workdir:'/app',toolDir:root});
  return buildProjectVerifier(JSON.stringify(check),async(command,cwd,ms,signal)=>{
    verify();
    const result=await run('/bin/sh -eu /opt/project-check/check.sh',cwd,ms,signal);
    return {...result,command};
  });
}

export async function firstRun(local:string,record:string,trial:Trial) {
  const ws=path.join(local,'work');
  const data=path.join(local,'private');
  if(!trial.prompt.trim()||!Number.isInteger(trial.minutes)||trial.minutes<1||trial.minutes>1440||
    fs.existsSync(data)||fs.existsSync(record))throw Error('Invalid or already admitted trial');
  if(JSON.stringify(manifest(ws))!==JSON.stringify(trial.material))throw Error('Unexpected input files');
  const config=readBenchmarkConfig();
  const vault=new SecretVault(config.dataDir);
  const [flash]=teamIds;
  const allowed=trial.directOnly?[flash]:teamIds;
  const slots=trial.directOnly?buildAssignmentsFromPreset(FLASH_RIG):structuredClone(config.slots);
  const rig=trial.directOnly?Object.fromEntries(Object.values(slots).map(s=>[s.slotId,s.modelId])):models;
  if(trial.directOnly&&Object.values(slots).some(s=>s.modelId!==flash||!s.locked||s.backupModelId))
    throw Error('Invalid direct Flash preset');
  config.models=config.models.filter(m=>allowed.includes(m.id));
  config.providers=config.providers.filter(p=>config.models.some(m=>m.providerId===p.id));
  if(!isDirectDeepSeek(config.providers.find(p=>p.id==='deepseek'))||config.models.length!==allowed.length||
    !allowed.every(id=>config.models.some(m=>m.id===id&&m.capabilities.toolCalls))||
    !config.providers.every(p=>vault.getSecret(p.apiKeyRef))) throw Error('Missing direct or auxiliary channel');
  fs.mkdirSync(path.dirname(record),{recursive:true,mode:0o700});
  fs.mkdirSync(record,{mode:0o700});
  if(!trial.directOnly)for(const slot of Object.values(slots)){
    slot.modelId=rig[slot.slotId as keyof typeof models]??flash;
    slot.locked=true;
  }
  const db=new FrankensteinDatabase(data,ws);
  db.saveProviders(config.providers);
  db.saveModels(config.models);
  db.saveRigSlots(slots);
  db.savePolicyRules(config.rules);
  db.saveSettings({mode:'frankenstein',activePermissionTier:'turbo',workspacePath:ws});
  const engine=new EvaluationEngine(db,vault,trial.check?checkFor(local,trial.check):undefined);
  engine.requireModelIdentity=true;
  const ttl=trial.minutes*60000;
  const task:TaskRecord={id:randomUUID(),title:trial.name,mode:'frankenstein',state:'新建',paused:false,
    workspacePath:ws,workspaceLabel:'work',branchOrCollection:'',worktreeCount:0,turnCount:0,spentCny:0,budgetCny:20,
    preferences:{mode:'auto',timeoutMs:ttl},coordinatorModelId:flash,pendingCoordinatorModelId:null,
    brief:{goal:trial.name,scope:'',acceptanceCriteria:[],confirmedDecisions:[],openQuestions:[]},
    stream:[],roleProfiles:[],diffFiles:[],ledger:[],terminalOutput:{command:'',exitCode:0,durationMs:0,lines:[]}};
  db.saveTask(task);
  const log=(value:object)=>{
    const line=JSON.stringify({at:stamp(),...value});
    fs.appendFileSync(path.join(record,'timeline.jsonl'),line+'\n',{mode:0o600});
    console.log(line);
  };
  const send=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const body=typeof init?.body==='string'?JSON.parse(init.body):undefined;
    if(init?.method!=='POST'||!config.models.some(m=>m.modelId===body?.model))throw Error('Unregistered transport');
    const images=(body.messages??[]).reduce((sum:number,m:{content:unknown})=>sum+(
      Array.isArray(m.content)?m.content.filter(c=>c.type==='image_url').length:0),0);
    const entry={event:'model',model:body.model,images,cap:body.max_tokens??body.max_completion_tokens??null,
      effort:body.reasoning_effort??body.thinking?.type??'default'};
    const response=await send(input,{...init,redirect:'error'});
    log({...entry,status:response.status});
    return response;
  };
  const updates=new Set<string>();
  function logOnce(row:object) {
    const id=JSON.stringify(row);
    if(!updates.has(id)){updates.add(id);log(row);}
  }
  engine.events.on('sse',({type:event,payload:t}:{type:string;payload:TaskRecord})=>{
    if(event!=='task_updated'||t?.id!==task.id||!t.runtime)return;
    const board=t.runtime;
    logOnce({event:'state',state:board.state,path:board.executionPath,mode:board.mode});
    for(const n of board.nodes)logOnce({event:'node',id:n.id,owner:n.owner,files:n.files,status:n.status,attempt:n.attempts});
    for(const r of board.roleRequests??[])logOnce({event:'dispatch',operation:r.operation,model:r.modelId,state:r.state});
    for(const e of t.ledger)if(e.type==='usage')
      logOnce({event:'usage',operation:e.operation,seq:e.seq,model:e.modelId,tokens:e.tokens,ms:e.latencyMs});
    for(const c of t.delivery?.candidates??[])logOnce({event:'candidate',id:c.id,wave:c.wave,passed:c.passed});
  });
  const revision=workspaceRevision(ws);
  const start=Date.now(),deadline=start+ttl;
  save(path.join(record,'registration.json'),{version:trial.version,taskId:task.id,name:trial.name,roles:rig,
    check:trial.check,start,deadline,minutes:trial.minutes,initial:revision,inputs:trial.material,promptHash:hash(trial.prompt),
    mode:'auto',entry:'runTaskTurn',policy:'turbo',fallback:false});
  const stop=()=>{void engine.abortTaskRun(task.id);};
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  const timer=setTimeout(stop,ttl);
  try{
    const done=await engine.runTaskTurn(task.id,trial.prompt);
    const closed=Date.now();
    if(!done?.runtime)throw Error('No task run');
    const board=done.runtime;
    const summary=usage(done);
    const original=manifest(ws);
    const changed=Object.entries(original).filter(([p,h])=>trial.material[p]!==h);
    const altered=Object.keys(trial.material).filter(k=>original[k]!==trial.material[k]);
    const users=done.stream.filter(m=>m.kind==='user').length;
    const final=workspaceRevision(ws);
    const chosen=done.delivery?.candidates.find(c=>c.id===done.delivery?.selected);
    const unresolved=db.runs.unknown(board.runId);
    const published=!!(board.state==='Completed'&&board.publishedRevision===final&&chosen?.passed&&
      chosen.workspaceRevision===final&&done.delivery?.published&&users===1&&changed.length&&!altered.length);
    const calls=done.ledger.filter(e=>e.type==='usage').map(e=>({operation:e.operation,model:e.modelId,identity:e.responseModels,
      role:e.slotId,input:e.inputTokens,output:e.outputTokens,tokens:e.tokens,ms:e.latencyMs,unknown:e.outcomeUnknown}));
    const checked=!trial.check||chosen?.evidence.some(e=>e.kind==='command'&&e.command===projectCheckName&&e.ok&&e.exitCode===0);
    const admitted=published&&!!checked&&closed<=deadline&&!summary.identityUnconfirmed&&!unresolved.length&&
      calls.every(c=>c.model&&allowed.includes(c.model)&&!c.unknown);
    const submission=path.join(record,'submission');
    fs.cpSync(ws,submission,{recursive:true,errorOnExist:true,force:false,mode:fs.constants.COPYFILE_FICLONE});
    if(JSON.stringify(manifest(submission))!==JSON.stringify(original))throw Error('Submission copy mismatch');
    const audit={taskId:task.id,runId:board.runId,start,deadline,closed,elapsed:closed-start,admitted,published,checked,
      path:board.executionPath,mode:board.mode,users,roles:board.assignments,usage:summary,unresolved,calls,
      state:board.state,hash:final,inventory:original,changed:changed.map(([file])=>file),altered,
      errors:board.errors.map(e=>e.cause),questions:done.brief.openQuestions.length,
      candidates:done.delivery?.candidates.map(c=>({id:c.id,passed:c.passed,wave:c.wave,reviewer:c.reviewer,
        revision:c.workspaceRevision,evidence:c.evidence.map(e=>({id:e.id,kind:e.kind,ok:e.ok,digest:e.digest}))}))};
    save(path.join(record,'frozen.json'),audit);
    log({event:'frozen',admitted,published,users,state:board.state,elapsed:closed-start,files:changed.length,usage:summary});
  } finally {
    process.off('SIGINT',stop);process.off('SIGTERM',stop);
    clearTimeout(timer);
    await engine.stopAll();
    globalThis.fetch=send;
    db.close();
  }
}
if(process.argv[2]==='--first'){
  const [local,record]=process.argv.slice(3).map(p=>path.resolve(p));
  const trial=JSON.parse(read(path.join(local,'request.json')));
  firstRun(local,record,trial).catch(e=>{console.error(e?.name??'error',String(e?.message??'').slice(0,180));process.exitCode=1;});
}
