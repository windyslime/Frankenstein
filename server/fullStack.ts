import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import type {ProbeSpec,Observation} from '../src/types/verification';
import {evaluateCommandPolicy} from './policy';
import {executeAgentTool,type ToolExecutionContext} from './tools';
import {inspectWorkspaceWebpage,renderedPage} from './headlessInspect';
import {pageSurvey,type UserFlow,type Survey} from './userFlows';
import {assertions} from './negativeControls';
import {commandBlocker} from './failures';
import {digest} from './runStore';
import {safePath} from './snapshots';

type Plan=Extract<ProbeSpec,{kind:'fullstack'}>;
type Trip=NonNullable<Observation['roundTrip']>;
type Block='permission'|'environment';

// The subprocess sees only what the page actually transmitted. The oracle,
// reopened flag and mutation remain in the host. Every call starts a fresh
// process over the same disposable server data directory.
function entrySource(p:Plan,request:string,tag:string){
  return [
    "import fs from 'node:fs';",
    "const send=console.log.bind(console),encode=JSON.stringify;",
    'const q=JSON.parse(fs.readFileSync('+JSON.stringify(request)+',"utf8"));',
    'const req=new Request('+JSON.stringify('https://local.invalid'+p.url)+',{method:q.method,',
    '...(q.method==="POST"?{body:q.body,headers:{"content-type":"application/json"}}:{})});',
    'const {handle}=await import('+JSON.stringify('./'+p.handler)+');',
    'const response=await handle(req);',
    'if(!(response instanceof Response))throw Error("expected Response");',
    'const body=await response.text();',
    'if(Buffer.byteLength(body)>8192)throw Error("response limit");',
    'send('+JSON.stringify(tag)+'+encode({status:response.status,body}));',
  ].join('\n');
}

function field(value:unknown,pointer:string){
  const keys=pointer.slice(1).split('/');
  const key=keys.pop()!;
  for(const name of keys){
    if(!value||typeof value!=='object'||!Object.hasOwn(value,name))return;
    value=(value as Record<string,unknown>)[name];
  }
  if(value&&typeof value==='object'&&Object.hasOwn(value,key))
    return {record:value as Record<string,unknown>,key};
}

export async function verifyRoundTrip(p:Plan,ctx:ToolExecutionContext,outDir:string,fork:()=>string){
  const entry='frank-local-'+randomUUID()+'.mjs',request=randomUUID()+'.json';
  const command='node '+entry;
  const blocked=(cause:Block,message:string)=>({ok:false,blocked:true,blockedBy:cause,log:message});
  if(ctx.vault.redact(p.value)!==p.value)return blocked('permission','需要可公开的合成测试数据');
  const permission=evaluateCommandPolicy(command,ctx.activeTier,ctx.rules,ctx.taskApprovedResources);
  if(permission.verdict==='deny'||permission.verdict==='ask'&&!await ctx.requestPermission({
    commandOrResource:command,matchedRule:permission.matchedRule,approvalKey:command,
    expectedSideEffect:'仅在隔离副本中启动 '+p.handler+'，检查页面保存、重开及篡改响应的反例。只允许 GET 和 POST '+p.url,
  }))return blocked('permission','禁止在隔离副本中运行后端');
  const allowed=new Set(ctx.taskApprovedResources);
  allowed.add(command);
  const flow:UserFlow={goal:'check round trip',steps:[
    {act:'assert',target:p.target,field:'text',equals:p.beforeText},
    {act:'fill',target:p.input,value:p.value},{act:'click',target:p.click},
    {act:'wait',ms:900},{act:'assert',target:p.target,field:'text',equals:p.text},
    {act:'reopen'},{act:'assert',target:p.target,field:'text',equals:p.text},
  ]};
  const tag=randomUUID();
  const source=entrySource(p,request,tag);
  const original=path.join(ctx.workspacePath,p.handler);
  if(!safePath(ctx.workspacePath,p.handler)||!fs.statSync(original,{throwIfNoEntry:false})?.isFile())
    return {ok:false,log:'找不到服务端处理器 '+p.handler};
  const bytes=fs.readFileSync(original);
  async function attempt(mutation?:string){
    const server=fork(),web=fork();
    const runner=path.join(server,entry),input=path.join(server,request);
    fs.writeFileSync(runner,source,{flag:'wx'});
    let reason:Block|undefined;
    let failed=false;
    const trip:Trip={sent:false,readBack:false,changedRead:false};
    const fail=()=>{failed=true;return {status:502,body:'{}'}};
    const probe=await inspectWorkspaceWebpage({workspacePath:web,entryPath:p.file,
      viewportWidth:p.width,viewportHeight:p.height,signal:ctx.signal,
      waitMs:950,timeoutMs:30000,driveInput:true,isolatedWorld:true,clearBeforeReopen:true,
      screenshotAbsPath:path.join(outDir,randomUUID()+'.png'),evalScript:pageSurvey(flow.steps),
      service:{route:p.url,async handle(method,body,reopened,signal){
        try{
          if(failed||reason||!safePath(server,entry)||fs.readFileSync(runner,'utf8')!==source||
            !safePath(server,p.handler)||!fs.readFileSync(path.join(server,p.handler)).equals(bytes))return fail();
          if(method==='POST'){
            if(reopened||trip.post!==undefined)return fail();
            const slot=field(JSON.parse(body),p.pointer);
            trip.sent=slot?.record[slot.key]===p.value;
          }
          fs.writeFileSync(input,JSON.stringify({method,body}),{flag:'wx',mode:0o600});
          const result=await executeAgentTool({id:randomUUID(),name:'run_command',arguments:{command,timeoutMs:6000}},
            {...ctx,workspacePath:server,taskApprovedResources:allowed,signal,isolateCommand:true,
              onCommandResult:undefined,requestPermission:async()=>false});
          fs.unlinkSync(input);
          const output=result.commandResult;
          if(result.status!=='done'||output?.exitCode!==0){
            reason=commandBlocker(output?.exitCode,result.status==='blocked');
            return fail();
          }
          const lines=output.lines.filter(l=>l.startsWith(tag));
          if(lines.length!==1)return fail();
          const reply=JSON.parse(lines[0].slice(tag.length));
          if(!Number.isInteger(reply.status)||reply.status<200||reply.status>599||
            typeof reply.body!=='string'||Buffer.byteLength(reply.body)>8192)return fail();
          const data=reply.body?JSON.parse(reply.body):null;
          if(method==='POST')trip.post=reply.status;
          if(reopened&&method==='GET'){
            if(trip.reload!==undefined||trip.post===undefined)return fail();
            trip.reload=reply.status;
            const slot=field(data,p.pointer);
            trip.readBack=slot?.record[slot.key]===p.value;
            if(mutation&&slot&&trip.readBack){
              slot.record[slot.key]=mutation;
              trip.changedRead=true;
            }
          }
          return {status:reply.status,body:data===null?'':JSON.stringify(data)};
        }catch{return fail()}
      }},
    });
    ctx.signal.throwIfAborted();
    if(probe.unavailable||probe.mode!=='electron-webgl')reason??='environment';
    const rows=assertions(flow,probe.evalResult);
    const pathOK=!failed&&!reason&&renderedPage(probe)&&probe.viewport?.width===p.width&&
      probe.viewport.height===p.height&&trip.sent&&trip.readBack&&trip.post===p.status&&trip.reload===200;
    return {probe,trip,rows,reason,pathOK};
  }
  const primary=await attempt();
  if(primary.reason)return blocked(primary.reason,'页面或服务端隔离环境不可用');
  const complete=(primary.probe.evalResult as Survey|undefined)?.complete===true;
  const good=primary.pathOK&&complete&&primary.rows.every(row=>row.passed);
  // Keep the first save and the HTTP success code identical. Only the
  // reloaded field changes. An exception or a blank page is not detection.
  const mutation='alternate-'+randomUUID().slice(0,10);
  const alternate=good?await attempt(mutation):undefined;
  if(alternate?.reason)return blocked(alternate.reason,'反例未执行，不能确认页面确实使用了服务端数据');
  const detected=!!alternate?.pathOK&&alternate.trip.changedRead&&alternate.rows[0].passed&&
    alternate.rows[1].passed&&!alternate.rows[2].passed&&
    alternate.rows[2].actual===p.text.replace(p.value,mutation);
  const observation:Observation={viewport:primary.probe.viewport,flowComplete:complete,
    roundTrip:{...primary.trip,changedRead:!!alternate?.trip.changedRead},
    assertions:primary.rows.map(row=>({...row,actual:row.passed?row.actual:undefined})),
    ...(alternate&&{negativeControl:{kind:'wrongResult',detected,scenario:digest(p),
      failedAt:detected?7:undefined,observation:detected?'重开后页面显示了替换值':'未见对应的字段变化'}})};
  return {ok:good&&detected,log:JSON.stringify({route:p.url,...observation}),observation,
    screenshot:primary.probe.screenshotSaved??undefined};
}
