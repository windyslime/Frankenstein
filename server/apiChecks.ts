import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {ApiRequest,ApiObservation} from '../src/types/verification';
import {safePath} from './snapshots';
import {commandBlocker} from './failures';
import {executeAgentTool,type ToolExecutionContext} from './tools';

// Keep the oracle out of handler code. Only the requested scalar, status
// and duration can leave the transient command process.
function scriptBody(file:string,batches:ApiRequest[][],marker:string){
  const input=batches.map(batch=>batch.map(({method,url,body,pointer})=>({method,url,body,pointer})));
  return [
    'const now=process.hrtime.bigint, encode=JSON.stringify, parse=JSON.parse, log=console.log.bind(console);',
    'const {handle}=await import('+JSON.stringify('./'+file)+');',
    'async function one(q){',
    'const req=new Request("https://offline.invalid"+q.url,{method:q.method,body:q.body});',
    'const start=now(),response=await handle(req);',
    'if(!(response instanceof Response))throw new Error("expected a Response");',
    'const body=await response.text(),actualMs=Number(now()-start)/1e6;',
    'let actual;',
    'if(q.pointer!==undefined){',
    'try{actual=parse(body);for(const token of q.pointer.split("/").slice(1)){',
    'const name=token.replaceAll("~1","/").replaceAll("~0","~");',
    'if(!actual||typeof actual!=="object"||!Object.hasOwn(actual,name))throw Error();actual=actual[name];',
    '}}catch{actual=undefined}',
    'if(typeof actual==="object"&&actual!==null||typeof actual==="string"&&actual.length>2000)actual=undefined;',
    '}',
    'return {status:response.status,actualMs,actual}}',
    'for(const batch of '+JSON.stringify(input)+')for(const row of await Promise.all(batch.map(one)))log('+
      JSON.stringify(marker)+'+encode(row));',
  ].join('\n');
}

export async function runRequests(file:string,steps:ApiRequest[],ctx:ToolExecutionContext){
  const root=ctx.workspacePath;
  const stages:ApiRequest[][][]=[];
  for(const step of steps){
    if(!stages.length||step.restart)stages.push([]);
    const stage=stages.at(-1)!;
    if(!step.concurrent||!stage.length)stage.push([]);
    stage.at(-1)!.push(step);
  }
  const rows:ApiObservation[]=[];
  const handler=path.resolve(root,file);
  const original=fs.readFileSync(handler);
  for(const [stage,batches] of stages.entries()){
    ctx.signal.throwIfAborted();
    if(!safePath(root,file)||!fs.readFileSync(handler).equals(original))
      return {error:'操作期间处理器已改变，不能复用本次观测'};
    const marker=randomUUID(),script='frank-api-'+randomUUID()+'.mjs';
    const location=path.join(root,script);
    // Use an entry relative to the command CWD, which may be a container.
    const body=scriptBody(file,batches,marker);
    fs.writeFileSync(location,body,{flag:'wx'});
    const out=await executeAgentTool({id:randomUUID(),name:'run_command',arguments:{command:'node '+script}},
      {...ctx,isolateCommand:true,originWorkspacePath:ctx.originWorkspacePath??root,
        requestPermission:question=>ctx.requestPermission({...question,expectedSideEffect:
          '在隔离副本调用 '+file+' 的 handle，使用本地 Request 对象 '+
          batches.flat().map(q=>q.method+' '+q.url).join('、')})});
    ctx.signal.throwIfAborted();
    if(out.status!=='done'||out.commandResult?.exitCode!==0)
      return {error:ctx.vault.redact(out.outputForModel),blocked:commandBlocker(out.commandResult?.exitCode,out.status==='blocked')};
    const lines=out.commandResult.lines.filter(line=>line.startsWith(marker));
    if(lines.length!==batches.flat().length)return {error:'接口响应数量与计划不一致'};
    for(const line of lines){
      const row=JSON.parse(line.slice(marker.length));
      if(!Number.isInteger(row.status)||row.status<100||row.status>599||!Number.isFinite(row.actualMs)||row.actualMs<0)
        return {error:'接口测量值不合法'};
      const step=steps[rows.length];
      const actual=step.pointer===undefined||typeof row.actual==='string'&&
        (step.expected!==row.actual||ctx.vault.redact(row.actual)!==row.actual)||
        (row.actual!==null&&!['number','boolean','string'].includes(typeof row.actual))?undefined:row.actual;
      rows.push({stage,status:row.status,actualMs:row.actualMs,actual});
    }
  }
  return {rows};
}
