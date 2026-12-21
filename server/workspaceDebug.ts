import fs from 'node:fs';
import path from 'node:path';
import {evaluateCommandPolicy,evaluateFilePolicy} from './policy';
import {safePath,type ArchivedFile} from './snapshots';
import {tryCheck} from './agentChecks';
import type {WorkContext} from './workContext';
import type {ToolExecutionContext,ToolDefinition} from './tools';

export const logTool:ToolDefinition={name:'read_log',
  description:'分页查看本次执行中已脱敏的进程输出。按 id 和日志末尾提示从指定行列续读，不会重启命令。',
  parameters:{type:'object',additionalProperties:false,required:['id'],
    properties:{id:{type:'string'},startLine:{type:'integer'},startColumn:{type:'integer'}}}};
export const debugTool:ToolDefinition={name:'debug_run',
  description:'在临时副本的隔离 Shell 启动 Node 或 Python 入口以核对启动、定位抛错位置，或运行本地 npm 构建。build 不传路径。进程有超时，所有临时改动均丢弃。仅供调试，最终验收另行运行。',
  parameters:{type:'object',additionalProperties:false,required:['action'],
    properties:{action:{type:'string',enum:['node','python','build']},path:{type:'string'}}}};

// The command is derived from the requested operation, never a shell string
// from the model. Restrict execution to a full project grant, even in Turbo.
export function debugCommand(args:Record<string,unknown>,ctx:ToolExecutionContext) {
  if(ctx.isolatedCommand?.projectCheck||ctx.activeTier==='review'||Object.keys(args).some(k=>k!=='path'&&k!=='action'))return;
  const action=args.action;
  const file=action==='build'?'package.json':args.path;
  if(typeof file!=='string'||file.length>240||!file.split('/').every(p=>/^[\p{L}\d_][\p{L}\d_.-]*$/u.test(p))||
      !safePath(ctx.workspacePath,file)||!fs.lstatSync(path.join(ctx.workspacePath,file),{throwIfNoEntry:false})?.isFile())return;
  const read=evaluateFilePolicy(file,'read',ctx.workspacePath,ctx.activeTier,ctx.rules,ctx.taskApprovedResources);
  if(read.sensitive||read.verdict!=='allow')return;
  const command=action==='node'&&/\.[cm]?js$/.test(file)?'node --trace-uncaught '+file:
    action==='python'&&file.endsWith('.py')?'python3 -X dev '+file:
    action==='build'&&args.path===undefined?'npm run build --offline':undefined;
  if(!command)return;
  const policy=evaluateCommandPolicy(command,ctx.activeTier,ctx.rules,ctx.taskApprovedResources);
  if(policy.verdict==='allow'&&!policy.sensitive)return command;
}

export async function previewCommand(command:string,ctx:ToolExecutionContext,work:WorkContext,revision:string,peers:ArchivedFile[]) {
  let transcript:{text:string;truncated:boolean}|undefined;
  const out=await tryCheck(command,{...ctx,onTranscript:(text,truncated)=>{transcript={text,truncated}}},peers);
  if(!transcript)return out;
  const id=work.saveLog(command,revision,transcript.text,transcript.truncated);
  return {...out,outputForModel:out.outputForModel+'\n输出已截断。read_log id='+id+' startLine=1 startColumn=1'+
    (transcript.truncated?'，日志超过 1 MiB，部分内容未保留。':'')};
}
