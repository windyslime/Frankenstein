// A memory-only scripted provider. The host runs real file, command, package
// and publication code. No credentials, endpoint or settings are imported.
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import {createServer,type Server} from 'node:http';
import {once} from 'node:events';
import path from 'node:path';
import os from 'node:os';
import {FrankensteinDatabase} from '../../server/db';
import {SecretVault} from '../../server/keychain';
import {FrankensteinOrchestrator} from '../../server/orchestrator';
import {createEmptyRig} from '../../src/data/anatomicalSlots';
import {safePath} from '../../server/snapshots';
import type {RunProfile} from '../../src/types/runtime';
import type {TaskRecord} from '../../src/types/domain';
import {fixtureModel} from './loopTask';
import {telemetry} from './paired/development';

export type ScriptRequest={system:string;user:string;tools:string[];last:string;results:string[];
  schemas:{name:string;parameters:{properties:Record<string,{enum?:string[]}>}}[]};
export type ScriptReply=string|{name:string;args:object}[];
class LocalVault extends SecretVault{
  override getSecret(ref:string){return ref==='OFFLINE_FIXTURE'?'offline-fixture-only':null}
}
type Setup={files:Record<string,string>;prompt:string;arm:'native'|'pi-sdk';parallel:number;
  profile:(ws:string)=>RunProfile|undefined;
  loopback?:boolean;
  script:(request:ScriptRequest)=>ScriptReply|Promise<ScriptReply>};

type Inspect<T>=(task:TaskRecord,ws:string,db:FrankensteinDatabase)=>T;
export function runOffline<T>(setup:Setup,inspect:Inspect<T>) {
  return execute(setup,inspect);
}

// Only the database survives across runs. No caller can point this fixture at
// an installed profile. Each run still creates a separate empty workspace.
export async function withOfflineHistory<T>(test:(run:typeof runOffline)=>Promise<T>) {
  const data=fs.mkdtempSync(path.join(os.tmpdir(),'frank-knowledge-'));
  try {
    return await test((setup,inspect)=>execute(setup,inspect,data));
  } finally {
    fs.rmSync(data,{recursive:true,force:true});
  }
}

async function execute<T>(setup:Setup,inspect:Inspect<T>,history?:string) {
  if(process.platform!=='darwin')throw Error('离线集成对照要求 macOS');
  let base='http://127.0.0.1:9/v1';
  let bridge:Server|undefined;
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'frank-host-')),ws=path.join(temp,'work');
  fs.mkdirSync(ws);
  const db=new FrankensteinDatabase(history??path.join(temp,'data'),ws);
  try {
    for(const [name,text] of Object.entries(setup.files)){
      if(!safePath(ws,name))throw Error('非法夹具文件');
      const dst=path.join(ws,name);
      fs.mkdirSync(path.dirname(dst),{recursive:true});
      fs.writeFileSync(dst,text,{flag:'wx'});
    }
    const vault=new LocalVault(db.dataDir);
    const id='fixture:'+fixtureModel;
    db.saveProviders([{id:'fixture',name:'Local control',protocol:'openai-compatible',baseUrl:base,
      apiKeyRef:'OFFLINE_FIXTURE',status:'connected',accentColor:'#336699',
      cacheProfile:{verifiedDate:'',sessionContinuity:'',responseIdTtl:'',cacheType:'stateless',cacheTtl:'',notes:''}}]);
    db.saveModels([{id,providerId:'fixture',providerName:'Local control',modelId:fixtureModel,name:'Local control',
      capabilities:{toolCalls:true,streaming:true,reasoning:false,promptCache:false,localCli:false},accentColor:'#336699',
      inputPricePer1M:0,outputPricePer1M:0,cachedInputPricePer1M:0,benchTokPerSec:1,benchLatencyMs:0,tierLabel:'fixture',
      maxConcurrency:setup.parallel,maxContextTokens:300000,effectiveContextTokens:300000,maxOutputTokens:64000}]);
    const rig=createEmptyRig();
    for(const slot of Object.values(rig))Object.assign(slot,{modelId:id,locked:true});
    db.saveRigSlots(rig);
    db.saveSettings({mode:'frankenstein',workspacePath:ws,activePermissionTier:'turbo'});
    let calls=0,issue:unknown,inFlight=0,peak=0;
    const transport:typeof fetch=async(input,init)=>{
      if(issue||input!==base+'/chat/completions'||init?.method!=='POST'||typeof init.body!=='string'||++calls>100)
        throw Error('未登记的夹具调用');
      const sequence=calls;
      const body=JSON.parse(init.body);
      if(!body.stream||body.model!==fixtureModel)throw Error('夹具模型不符');
      const schemas=(body.tools??[]).map((t:{function:object})=>t.function);
      const messages=body.messages as {role:string;content:unknown}[];
      const content=(role:string)=>messages.filter(m=>m.role===role).map(m=>String(m.content));
      const results=content('tool');
      peak=Math.max(peak,++inFlight);
      try{
        const reply=await setup.script({system:content('system').join('\n'),user:content('user').join('\n'),
          tools:schemas.map((s:{name:string})=>s.name),last:results.at(-1)??'',results,schemas});
        const delta=typeof reply==='string'?{content:reply}:{tool_calls:reply.map((r,i)=>({
          id:'step-'+sequence+'-'+i,index:i,type:'function',function:{name:r.name,arguments:JSON.stringify(r.args)}}))};
        const packet={model:fixtureModel,choices:[{delta,finish_reason:typeof reply==='string'?'stop':'tool_calls'}],
          usage:{prompt_tokens:200,completion_tokens:100,total_tokens:300}};
        return new Response('data: '+JSON.stringify(packet)+'\n\ndata: [DONE]\n\n',
          {headers:{'Content-Type':'text/event-stream'}});
      }catch(e){issue=e;throw e}finally{inFlight--}
    };
    // Older snapshots predate the injected transport. For a matched pair
    // both versions speak HTTP to their own ephemeral local fixture.
    if(setup.loopback){
      bridge=createServer(async(req,res)=>{
        try{
          if(req.method!=='POST'||req.url!=='/v1/chat/completions'||req.headers.authorization!=='Bearer offline-fixture-only')
            throw Error('未登记的夹具请求');
          req.setEncoding('utf8');
          let body='';
          for await(const chunk of req){body+=chunk;if(body.length>2_000_000)throw Error('夹具请求过长')}
          const reply=await transport(base+'/chat/completions',{method:'POST',body});
          res.writeHead(reply.status,{'content-type':'text/event-stream'});
          res.end(Buffer.from(await reply.arrayBuffer()));
        }catch(error){issue=error;res.writeHead(400);res.end()}
      });
      bridge.listen(0,'127.0.0.1');
      await once(bridge,'listening');
      const address=bridge.address();
      if(!address||typeof address==='string')throw Error('未能开通本地夹具');
      base='http://127.0.0.1:'+address.port+'/v1';
      const provider=db.getProviders().find(p=>p.id==='fixture')!;
      db.saveProviders([{...provider,baseUrl:base}]);
    }
    const profile=setup.profile(ws);
    const engine=new FrankensteinOrchestrator(db,vault,undefined,undefined,{transport:bridge?undefined:transport,profile,
      executor:setup.arm==='pi-sdk'?{kind:'pi',root:path.resolve('scripts/experimental/pi-sdk')}:{kind:'native'}});
    engine.requireModelIdentity=true;
    const task:TaskRecord={id:history?randomUUID():'offline',title:setup.prompt,mode:'frankenstein',state:'新建',paused:false,
      workspacePath:ws,workspaceLabel:'work',branchOrCollection:'',worktreeCount:0,turnCount:0,spentCny:0,budgetCny:1,
      preferences:{mode:'auto',timeoutMs:60000,tokenLimit:100000},coordinatorModelId:id,pendingCoordinatorModelId:null,
      brief:{goal:setup.prompt,scope:'',acceptanceCriteria:[],confirmedDecisions:[],openQuestions:[]},
      stream:[],roleProfiles:[],diffFiles:[],ledger:[],terminalOutput:{command:'',exitCode:0,durationMs:0,lines:[]}};
    db.saveTask(task);
    const start=performance.now();
    const t=await engine.runTaskTurn(task.id,setup.prompt,{policy:'turbo'});
    const ms=Math.round(performance.now()-start);
    if(issue)throw issue;
    if(!t?.runtime||t.running)throw Error('未取得执行终态');
    const record=telemetry(t,db.runs.unknown(t.runtime.runId));
    return {calls,ms,peak,record,output:inspect(t,ws,db)};
  } finally {
    if(bridge){bridge.closeAllConnections();bridge.close()}
    db.close();
    fs.rmSync(temp,{recursive:true,force:true});
  }
}
