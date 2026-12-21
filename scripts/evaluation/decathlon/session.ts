import { retiredDispatch } from '../../legacyModels';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readBenchmarkConfig, teamIds } from '../../autonomy/config';
import { EvaluationEngine, usage } from '../engine';
import { FrankensteinDatabase } from '../../../server/db';
import { SecretVault } from '../../../server/keychain';
import { newBoard } from '../../../server/lifecycle';
import { digest } from '../../../server/runStore';
import { TaskRun } from '../../../server/taskRun';
import { safePath, workspaceRevision } from '../../../server/snapshots';
import { isDirectDeepSeek } from '../../../src/data/availableModels';
import type { AnatomicalSlotId, TaskRecord } from '../../../src/types/domain';

export const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
export const stamp=()=>new Date().toISOString();
export const read=(file:string)=>fs.readFileSync(file,'utf8');
export function save(file:string,data:unknown) {
  fs.writeFileSync(file,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600});
}
function append(file:string,data:unknown){
  fs.appendFileSync(file,JSON.stringify(data)+'\n',{mode:0o600});
}
export function snapshot(file:string,data:string|Buffer) {
  const temp=file+'.'+randomUUID();
  fs.writeFileSync(temp,data,{flag:'wx',mode:0o600});
  fs.renameSync(temp,file);
}
export function inside(root:string,file:string) {
  if(!file.trim()||!safePath(root,file)||path.posix.normalize(file)!==file||file==='.'||file.endsWith('/'))
    throw Error('Invalid registered path '+file);
  return path.join(root,file);
}
export function manifest(base:string) {
  const rows:Record<string,string>={};
  function walk(parent:string) {
    for(const file of fs.readdirSync(parent,{withFileTypes:true})){
      const target=path.join(parent,file.name);
      if(file.isDirectory()) walk(target);
      else if(file.isFile()) rows[path.relative(base,target)]=hash(fs.readFileSync(target));
      else throw Error('Expected regular submission files');
    }
  }
  walk(base);
  return rows;
}
const [flash,m4,glm]=teamIds;
export const models={head:flash,right_arm:flash,legs:flash,throat:m4,left_arm:m4,eyes:glm,chest:glm,torso:glm};
export type Role=keyof typeof models;
export interface Entry {
  key:string;
  name:string;
  statement:string;
  minutes:number;
  materials?: {source:string;destination:string};
  deliverable:string;
}
export const experiment='本地限时非榜单实验。仅允许实验系统预先分配的团队内部协作，这一项替代原题独立作答和禁止其他模型的相应条款。禁止自行开启代理、调用其他模型或服务、访问网络、其他题目工作区、参考答案或评分材料。只使用本次提供的原题和公开资料。回复将通过受限的文件工具写入独立工作区。无人答疑，自主决定。其他题目要求全部保留。';
interface Options {
  lab:string;
  output:string;
  code:string;
  tag:string;
  key:string;
  protocol:string;
}
interface Call {
  role:Role;
  operation:string;
  system:string;
  prompt:string;
  images?:string[];
  effort?:'low';
}
export function papers(lab:string):Entry[]{
  return JSON.parse(read(path.join(lab,'source','topics','十项全能','专题.json'))).tasks;
}
export function openTeam(opts: Options){
  retiredDispatch();
  const {lab,output,key,tag}=opts;
  if(!/^[a-z][a-z0-9-]*$/.test(tag)) throw Error('Invalid trial');
  const scope=JSON.parse(read(path.join(output,'platform.json')));
  if(!scope.questions.includes(key)||scope.referenceSha256!==hash(read(path.join(output,'reference.json'))))
    throw Error('Unregistered task or changed reference');
  const entry=papers(lab).find(t=>t.key===key)!;
  if(!entry||!entry.statement.startsWith('topics/十项全能/题面/'))throw Error('Unregistered materials');
  const source=path.join(lab,'source');
  const statement=read(inside(source,entry.statement));
  const material=entry.materials;
  if(material&&!material.source.startsWith('topics/十项全能/题面/'))throw Error('Not public material');
  const publicDir=material?inside(source,material.source):undefined;
  const record=path.join(output,'records',key,tag);
  const local=path.join(lab,'runtime',key,tag);
  if(fs.existsSync(record)||fs.existsSync(local)) throw Error('Trial exists, do not replay paid calls');
  const config=readBenchmarkConfig();
  const vault=new SecretVault(config.dataDir);
  if(!isDirectDeepSeek(config.providers.find(p=>p.id==='deepseek'))||
    JSON.stringify(teamIds)!==JSON.stringify(scope.models)||config.models.length!==3||
    !teamIds.every(id=>config.models.some(m=>m.id===id&&m.capabilities.toolCalls))||
    !config.providers.every(p=>vault.getSecret(p.apiKeyRef))) throw Error('Missing registered direct or auxiliary channel');
  const ws=path.join(local,'answer');
  fs.mkdirSync(path.dirname(record),{recursive:true});
  fs.mkdirSync(record,{mode:0o700});
  fs.mkdirSync(ws,{recursive:true,mode:0o700});
  const db=new FrankensteinDatabase(path.join(local,'db'),ws);
  const slots=structuredClone(config.slots);
  for(const slot of Object.values(slots)){
    slot.modelId=models[slot.slotId as Role]??flash;
    slot.locked=true;
  }
  db.saveProviders(config.providers);
  db.saveModels(config.models);
  db.saveRigSlots(slots);
  db.savePolicyRules(config.rules);
  db.saveSettings({mode:'frankenstein',activePermissionTier:'turbo',workspacePath:ws});
  const engine=new EvaluationEngine(db,vault);
  engine.requireModelIdentity=true;
  const ttl=entry.minutes*60000;
  const prompt=[experiment,opts.protocol,statement].join('\n');
  const task:TaskRecord={id:randomUUID(),title:entry.name,mode:'frankenstein',state:'新建',paused:false,
    workspacePath:ws,workspaceLabel:'answer',branchOrCollection:'',worktreeCount:0,turnCount:1,spentCny:0,budgetCny:20,
    preferences:{mode:'cooperate',strategy:'parallel',timeoutMs:ttl},
    coordinatorModelId:flash,pendingCoordinatorModelId:null,
    brief:{goal:entry.name,scope:'当前题目',acceptanceCriteria:[],confirmedDecisions:[],openQuestions:[]},
    stream:[],roleProfiles:[],diffFiles:[],ledger:[],terminalOutput:{command:'',exitCode:0,durationMs:0,lines:[]}};
  const board=newBoard(task,prompt,ws,workspaceRevision(ws));
  task.runtime=board;
  task.workflowVersion=2;
  const spec={request:prompt,version:1,workspace:ws,workspaceRevision:board.workspaceRevision,
    acceptance:[{id:'C1',text:entry.deliverable,met:false}],confirmedAt:stamp(),
    intent:{what:entry.name,why:'',how:[],constraints:['任务隔离'],preferences:[]}};
  db.saveTask(task);
  const journal=db.runs;
  journal.record(task,'TaskCreated','隔离分项对照');
  journal.record(task,'StateChanged','读取限定任务',{next:'Understanding'});
  journal.record(task,'StateChanged','已登记题目',{next:'AwaitingConfirmation'});
  board.requirement={...spec,digest:digest(spec)};
  task.brief.acceptanceCriteria=spec.acceptance;
  task.alignment={itemId:'registered',request:prompt,workspace:ws,confirmed:true,
    workspaceRevision:board.workspaceRevision,version:spec.version,intent:spec.intent,digest:board.requirement.digest};
  board.assignments={...models};
  journal.record(task,'RequirementConfirmed','冻结离线任务',{next:'Planning'});
  const codeHash=manifest(opts.code);
  const inputs=publicDir?manifest(publicDir):{};
  const start=Date.now();
  const deadline=start+ttl;
  save(path.join(record,'registration.json'),{key,tag,start,deadline,roles:models,
    evaluator:'Frankenstein registered work batch (not UI G)',taskId:task.id,runId:board.runId,
    platform:hash(read(path.join(output,'platform.json'))),codeHash,promptSha256:hash(prompt),
    statementSha256:hash(statement),inputs,protocol:opts.protocol,permissions:experiment});
  const run=new TaskRun(task,t=>engine.persistAndPushTask(t));
  engine.activeRuns.set(task.id,run);
  const active=new Set<string>();
  const signal=run.controller.signal;
  // A trial runs in its own process. No implicit gateway routing, redirects
  // to a fallback provider, or unaudited model requests during execution.
  const send=globalThis.fetch;
  globalThis.fetch=async(input,init)=>{
    const body=typeof init?.body==='string'?JSON.parse(init.body):undefined;
    if(init?.method!=='POST'||!config.models.some(m=>m.modelId===body?.model))throw Error('Unregistered call');
    const entry={at:stamp(),model:body.model,cap:body.max_tokens??body.max_completion_tokens??null,
      effort:body.reasoning_effort??body.thinking?.type??'default'};
    const result=await send(input,{...init,redirect:'error'});
    append(path.join(record,'transport.jsonl'),{...entry,status:result.status});
    return result;
  };
  const remaining=()=>Math.min(deadline-Date.now(),run.budget.timeLeft());
  const open=()=>!signal.aborted&&remaining()>0;
  const report=(message:object)=>{
    const row={at:stamp(),...message};
    append(path.join(record,'timeline.jsonl'),row);
    console.log(JSON.stringify(row));
  };
  const dispatch=async({role,operation,system,prompt:input,images,effort}:Call)=>{
    if(!open()) throw Error('Submission closed');
    if(active.has(operation)||!/^[\w./-]+$/.test(operation)) throw Error('Duplicate or invalid operation '+operation);
    active.add(operation);
    const model=config.models.find(m=>m.id===models[role])!;
    const provider=config.providers.find(p=>p.id===model.providerId)!;
    if(images?.length&&!model.capabilities.vision)throw Error('Not a visual model');
    const itemId=randomUUID();
    task.stream.push({id:itemId,seq:task.stream.length+1,kind:'agent',slotId:role as AnatomicalSlotId,
      content:operation,timestamp:stamp()});
    const begin=Date.now();
    report({event:'dispatch',role,operation,model:model.id,input:hash(input),system:hash(system),images:images?.map(d=>hash(d))});
    const {res,usedModel}=await engine.completeForSlot(task,role,{model,provider},{
      itemId,operation,systemPrompt:system,userPrompt:input,imageDataUrls:images,
      requireResponse:true,signal,iterationEffort:effort,onDelta:()=>{},
    },false);
    if(!res.usedRealApi||res.error||res.incompleteStream||res.finishReason==='length'||
       usedModel.id!==model.id||res.responseModels?.length!==1||res.responseModels[0]!==model.modelId)
      throw Error('Unverified reply '+operation);
    if(!open()) throw Error('Submission closed');
    report({event:'returned',operation,role,model:model.id,tokens:res.tokens,output:res.outputTokens,
      ms:Date.now()-begin,hash:hash(res.text)});
    return res.text;
  };
  const startWork=()=>{
    journal.record(task,'PlanGenerated','独立任务分配');
    journal.record(task,'ExecutionStarted','分项验证和协作',{next:'Executing'});
  };
  function write(file:string,data:string|Buffer){
    if(!open()) throw Error('Submission closed');
    const dest=inside(ws,file);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    snapshot(dest,data);
    report({event:'commit',file,sha256:hash(data)});
  }
  async function close(problem?:unknown){
    if(!signal.aborted)run.controller.abort();
    run.finish();
    engine.activeRuns.delete(task.id);
    await engine.stopAll();
    globalThis.fetch=send;
    const calls=task.ledger.filter(e=>e.type==='usage').map(e=>({
      operation:e.operation,modelId:e.modelId,responseModels:e.responseModels,identityUnconfirmed:e.identityUnconfirmed,
      tokens:e.tokens,input:e.inputTokens,output:e.outputTokens,latencyMs:e.latencyMs,outcomeUnknown:e.outcomeUnknown}));
    const unresolved=journal.unknown(board.runId);
    const inventory=manifest(ws);
    const dest=path.join(record,'submission');
    fs.cpSync(ws,dest,{recursive:true,force:false,errorOnExist:true,mode:fs.constants.COPYFILE_FICLONE});
    if(JSON.stringify(inventory)!==JSON.stringify(manifest(dest))) throw Error('Freeze mismatch');
    const reason=problem?vault.redact(String(problem)).slice(0,360):undefined;
    const audit={key,start,deadline,closed:Date.now(),elapsed:Date.now()-start,reason,unresolved,usage:usage(task),calls,inventory};
    save(path.join(record,'frozen.json'),audit);
    report({event:'frozen',files:Object.keys(inventory).length,usage:audit.usage,reason});
    db.close();
  }
  return {entry,local,ws,record,publicDir,statement,prompt,dispatch,startWork,report,open,write,remaining,deadline,signal,close};
}
export type Team=ReturnType<typeof openTeam>;
