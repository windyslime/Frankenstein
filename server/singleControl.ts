import fs from 'node:fs';
import path from 'node:path';
import {safePath,workspaceRevision} from './snapshots';
import {digest} from './runStore';
import {forbidsExecution,forbidsEdits,requiresReadChoice,testPath} from './localInputs';
import {RunFailure} from './failures';
import type {PublicScope} from '../src/types/runtime';
import type {VerificationCheck} from '../src/types/verification';

const name=/^(?:[\p{L}\d_][\p{L}\d_.-]*\/)*[\p{L}\d_][\p{L}\d_.-]*\.(?:[cm]?js|py)$/u;
const invalid=():never=>{throw new RunFailure('requirement','单会话对照需要原题明确指定的源码、测试命令和相同初始目录')};
export function parsePublicScope(value:unknown):PublicScope{
  if(!value||typeof value!=='object'||Array.isArray(value))return invalid();
  const {request,base,command,targets,fresh}=value as PublicScope;
  if(('fresh' in value&&fresh!==true)||Object.keys(value).length!==(fresh?5:4)||
    ![request,base].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))||
    typeof command!=='string'||command.length>256||!Array.isArray(targets)||targets.length<1||
    targets.some(t=>typeof t!=='string'||!name.test(t)||!fresh&&testPath.test(t))||
    new Set(targets.map(t=>t.toLowerCase())).size!==targets.length)return invalid();
  const parts=/^(node --test|python3 -m unittest)(?: (\S+))?$/u.exec(command);
  if(!parts||parts[0]!==command)return invalid();
  const [,main,test]=parts;
  if(test&&(targets.length!==1||!testPath.test(test)||!name.test(test))||
    [...targets,...test?[test]:[]].some(t=>t.endsWith('.py')!==main.startsWith('python')))return invalid();
  if(fresh&&(!targets.some(t=>testPath.test(t))||targets.every(t=>testPath.test(t))))return invalid();
  return {request,base,command,targets:[...targets],...(fresh&&{fresh})};
}

// Only public, explicitly scoped repairs or a genuinely empty folder. It cannot
// derive acceptance criteria from a solution, task ID or hidden evaluator.
export function publicScope(request:string,root:string,command:string,targets:string[]):PublicScope {
  const fresh=fs.readdirSync(root).length===0;
  const spec=parsePublicScope({request:digest(request.trim()),base:workspaceRevision(root),command,targets,...fresh&&{fresh:true}});
  if(requiresReadChoice(request)||forbidsExecution.test(request)||forbidsEdits.test(request))return invalid();
  const literal=(s:string)=>s.replace(/[.*+?^$()|[\]{}\\]/g,'\\$&');
  if(!new RegExp('(?:^|[^a-zA-Z0-9_./-])'+literal(command)+'(?=$|[。！？；，\\n]|\\s*\\p{Script=Han}|[.!,](?:\\s|$)|[\x27"\x60])','u').test(request))return invalid();
  for(const file of targets){
    if(!new RegExp('(?:^|[^a-zA-Z0-9_./-])'+literal(file)+'(?![a-zA-Z0-9_/-]|\\.[a-zA-Z0-9])','u').test(request)||
      !safePath(root,file)||!fresh&&!fs.lstatSync(path.join(root,file),{throwIfNoEntry:false})?.isFile())return invalid();
  }
  const test=command.replace(/^(node --test|python3 -m unittest) ?/,'');
  if(test&&(!safePath(root,test)||!fs.lstatSync(path.join(root,test),{throwIfNoEntry:false})?.isFile()))return invalid();
  return spec;
}

export function singleScope(spec:PublicScope,request:string,root:string) {
  const current=publicScope(request,root,spec.command,spec.targets);
  if(current.base!==spec.base||current.request!==spec.request||current.fresh!==spec.fresh)return invalid();
  const checks:VerificationCheck[]=spec.targets.map((target,i)=>({kind:'diff',target,id:'K'+(i+1),operation:spec.fresh?'create':'modify'}));
  checks.push({kind:'command',id:'K'+(checks.length+1),command:spec.command});
  const reason=spec.fresh?'空目录单会话开发对照，仅新建题面指定的文件':'公开范围内的单会话开发对照，已有测试文件只读';
  return {inputs:[],reason,targets:spec.targets,checks};
}
