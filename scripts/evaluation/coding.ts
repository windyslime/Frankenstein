import { buildProjectVerifier, projectCheckName, type ProjectObjective } from '../../server/projectVerifier';
import { verifiedReport, submissionDelta } from './projectReport';
import { containerVerifier } from '../../server/containerVerifier';
import { buildAssignmentsFromPreset, FLASH_RIG } from '../../src/data/anatomicalSlots';
/** A first-run recorder. The only contestant interface is runTaskTurn.
 * The working tree and instructions are supplied before this process starts.
 * No solution-specific prompts, optimizer, automatic "confirm" or fallback. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EvaluationEngine,usage } from './engine';
import { checkFreeChannel, freeModel, freeRig, freeTransport, localFreeRate } from '../autonomy/workBuddyFree';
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
  editOnly?:string[];
  requiredCreations?:string[];
  check?:{image:string;manifest:Record<string,string>;platform?:'linux/amd64';cpus?:number;
    timeoutMs?:number;reuse?:boolean;objective?:ProjectObjective};
  directOnly?:boolean;
  freeOnly?:boolean;
}
export function checkFor(local:string,check:NonNullable<Trial['check']>){
  const root=path.join(local,'tools');
  check=structuredClone(check);
  const verify=()=>{
    if((check.platform!==undefined&&check.platform!=='linux/amd64')||
       (check.timeoutMs!==undefined&&(!Number.isSafeInteger(check.timeoutMs)||check.timeoutMs<1000||check.timeoutMs>600_000)))
      throw Error('Invalid project check settings');
    if(!/^sha256:[a-f0-9]{64}$/.test(check.image)||!check.manifest['check.sh']||
      JSON.stringify(manifest(root))!==JSON.stringify(check.manifest))throw Error('Project verifier changed');
  };
  verify();
  const run=containerVerifier(check.image,{shell:'/bin/sh',workdir:'/app',toolDir:root,platform:check.platform,cpus:check.cpus});
  return buildProjectVerifier(JSON.stringify(check),async(command,cwd,ms,signal)=>{
    const result=await run('/bin/sh -eu /opt/project-check/check.sh',cwd,check.timeoutMs??ms,signal);
    verify();
    return {...(check.objective?verifiedReport(result,check.objective):result),command};
  },{assertReady:verify,reuse:check.reuse,objective:check.objective,timeoutMs:check.timeoutMs});
}

export async function firstRun(local:string,record:string,trial:Trial) {
  const ws=path.join(local,'work');
  const data=path.join(local,'private');
  if(!trial.prompt.trim()||!Number.isInteger(trial.minutes)||trial.minutes<1||trial.minutes>1440||
    fs.existsSync(data)||fs.existsSync(record))throw Error('Invalid or already admitted trial');
  submissionDelta(trial.material,trial.material,trial.editOnly,trial.requiredCreations);
  if(JSON.stringify(manifest(ws))!==JSON.stringify(trial.material))throw Error('Unexpected input files');
  const free=trial.freeOnly===true;
  if(trial.freeOnly!==undefined && (!free||trial.directOnly!==false))throw Error('Conflicting provider selection');
  const pinned=free||trial.directOnly;
  const config=readBenchmarkConfig(undefined,free?'workbuddy-free-only':'default');
  const vault=new SecretVault(config.dataDir);
  const flash=free?freeModel:teamIds[0];
  const allowed=pinned?[flash]:teamIds;
  const slots=free?freeRig():trial.directOnly?buildAssignmentsFromPreset(FLASH_RIG):structuredClone(config.slots);
  const rig=pinned?Object.fromEntries(Object.values(slots).map(s=>[s.slotId,s.modelId])):models;
  if(pinned&&Object.values(slots).some(s=>s.modelId!==flash||!s.locked||s.backupModelId))
    throw Error('Invalid pinned preset');
  config.models=config.models.filter(m=>allowed.includes(m.id));
  config.providers=config.providers.filter(p=>config.models.some(m=>m.providerId===p.id));
  if((free ? config.providers.length!==1 : !isDirectDeepSeek(config.providers.find(p=>p.id==='deepseek')))||config.models.length!==allowed.length||
    !allowed.every(id=>config.models.some(m=>m.id===id&&m.capabilities.toolCalls))||
    !config.providers.every(p=>vault.getSecret(p.apiKeyRef))) throw Error('Missing direct or auxiliary channel');
  if(free){
    const p=config.providers[0];
    config.models=[await checkFreeChannel(p,config.models[0],vault.getSecret(p.apiKeyRef)!)];
    p.allowedModelIds=[config.models[0].modelId];
    const file = path.join(path.dirname(path.dirname(record)),'registrations','free-vision.json');
    if (fs.existsSync(file)) {
      const {visionForTest}=await import('../autonomy/freeVision');
      config.models=[visionForTest(config.models[0],p,localFreeRate(),JSON.parse(read(file)))];
    } else {
      config.models[0].capabilities={...config.models[0].capabilities, vision:false};
    }
  }
  fs.mkdirSync(path.dirname(record),{recursive:true,mode:0o700});
  fs.mkdirSync(record,{mode:0o700});
  if(!pinned)for(const slot of Object.values(slots)){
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
  let freeCalls=0, freeReceipts=0;
  const dispatch=free?freeTransport(config.providers[0],send,localFreeRate,event=>{
    freeReceipts++;
    log({...event,event:'free-receipt'});
  }):send;
  globalThis.fetch=async(input,init)=>{
    const body=typeof init?.body==='string'?JSON.parse(init.body):undefined;
    if(init?.method!=='POST'||!config.models.some(m=>m.modelId===body?.model))throw Error('Unregistered transport');
    const images=(body.messages??[]).reduce((sum:number,m:{content:unknown})=>sum+(
      Array.isArray(m.content)?m.content.filter(c=>c.type==='image_url').length:0),0);
    const entry={event:'model',model:body.model,images,cap:body.max_tokens??body.max_completion_tokens??null,
      effort:body.reasoning_effort??body.thinking?.type??'default'};
    if(free)freeCalls++;
    const response=await dispatch(input,{...init,redirect:'error'});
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
    check:trial.check,start,deadline,minutes:trial.minutes,initial:revision,inputs:trial.material,editOnly:trial.editOnly,
    requiredCreations:trial.requiredCreations,promptHash:hash(trial.prompt),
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
    const {valid,changed,altered}=submissionDelta(trial.material,original,trial.editOnly,trial.requiredCreations);
    const users=done.stream.filter(m=>m.kind==='user').length;
    const final=workspaceRevision(ws);
    const chosen=done.delivery?.candidates.find(c=>c.id===done.delivery?.selected);
    const unresolved=db.runs.unknown(board.runId);
    const published=!!(board.state==='Completed'&&board.publishedRevision===final&&chosen?.passed&&
      chosen.workspaceRevision===final&&done.delivery?.published&&users===1&&valid);
    const calls=done.ledger.filter(e=>e.type==='usage').map(e=>({operation:e.operation,model:e.modelId,identity:e.responseModels,
      role:e.slotId,input:e.inputTokens,cached:e.cachedInputTokens,cacheCreated:e.cacheCreationTokens,output:e.outputTokens,tokens:e.tokens,ms:e.latencyMs,unknown:e.outcomeUnknown}));
    const checked=!trial.check||chosen?.evidence.some(e=>e.kind==='command'&&e.command===projectCheckName&&e.ok&&e.exitCode===0);
    const admitted=published&&!!checked&&closed<=deadline&&!summary.identityUnconfirmed&&!unresolved.length&&
      (!free||(freeReceipts===freeCalls&&freeReceipts>0))&&
      calls.every(c=>c.model&&allowed.includes(c.model)&&!c.unknown);
    const submission=path.join(record,'submission');
    fs.cpSync(ws,submission,{recursive:true,errorOnExist:true,force:false,mode:fs.constants.COPYFILE_FICLONE});
    if(JSON.stringify(manifest(submission))!==JSON.stringify(original))throw Error('Submission copy mismatch');
    const audit={taskId:task.id,runId:board.runId,start,deadline,closed,elapsed:closed-start,admitted,published,checked,
      path:board.executionPath,mode:board.mode,users,roles:board.assignments,usage:summary,unresolved,calls,
      state:board.state,hash:final,inventory:original,changed,altered,
      errors:board.errors.map(e=>e.cause),questions:done.brief.openQuestions.length,
      candidates:done.delivery?.candidates.map(c=>({id:c.id,passed:c.passed,wave:c.wave,reviewer:c.reviewer,
        revision:c.workspaceRevision,evidence:c.evidence.map(e=>({id:e.id,kind:e.kind,ok:e.ok,digest:e.digest,
          measurement:e.measurement,durationMs:e.durationMs}))}))};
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
