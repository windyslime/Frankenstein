import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {pairedTests,testPath} from './localInputs';
import {isolatedCheck} from './agentChecks';
import {safePath} from './snapshots';
import {commandBlocker} from './failures';
import {digest} from './runStore';
import {evaluateFilePolicy} from './policy';
import type {Snapshots} from './snapshots';
import type {ToolExecutionContext} from './tools';
import type {Evidence} from '../src/types/domain';

// This check has no writer for the candidate. Limit it to a single, public
// entry point whose tests the user asked us to deliver. A loader failure,
// a crash or a mutant that never ran is not a successful negative control.
function altered(text:string,marker:string,python:boolean){
  if(python){
    const matches=[...text.matchAll(/^(?:async )?def [a-zA-Z]\w*\([^\n]*\)(?:\s*->[^:\n]+)?:[ \t]*\r?\n([ \t]+)/gm)];
    if(matches.length!==1)return;
    const row=matches[0],index=row.index!+row[0].length;
    return text.slice(0,index)+'print("'+marker+'")\n'+row[1]+'return None\n'+row[1]+text.slice(index);
  }
  const functionStart=/^(?:export (?:default )?(?:async )?function(?:\s+\w+)?|(?:(?:module\.)?exports(?:\.\w+)?|export (?:const|let|var) \w+)\s*=\s*(?:async\s+)?(?:function\s*\w*)?)\s*(?:\([^()\n]*\)|\w+)\s*(?:=>\s*)?\{/gm;
  const arrow=/^(?:(?:module\.)?exports(?:\.\w+)?|export const \w+)\s*=\s*(?:async\s+)?(?:\([^()\n]*\)|\w+)\s*=>[ \t]*([^\s{;][^;\n]*);?[ \t]*$/gm;
  const blocks=[...text.matchAll(functionStart)],arrows=[...text.matchAll(arrow)];
  if(blocks.length+arrows.length!==1)return;
  const statement='console.log("'+marker+'");return null;';
  if(blocks.length){
    const i=blocks[0].index!+blocks[0][0].length;
    return text.slice(0,i)+statement+text.slice(i);
  }
  const row=arrows[0];
  const i=row.index!+row[0].lastIndexOf(row[1]);
  return text.slice(0,i)+'{'+statement+'}'+text.slice(i+row[1].length);
}

function pairedSources(test:string) {
  const dir=path.posix.dirname(test);
  const name=path.posix.basename(test).replace(/^test_(?=.*\.py$)/,'')
    .replace(/_test\.py$/,'.py').replace(/\.(spec|test)(?=\.[cm]?js$)/,'');
  const candidates=[path.posix.join(dir,name)];
  if(['tests','test','__tests__'].includes(path.posix.basename(dir)))
    candidates.push(path.posix.join(path.posix.dirname(dir),name));
  return candidates.filter(file=>pairedTests(file).includes(test));
}

type TestControl = {target:string;marker:string;modified:string};
export function* testChallenges(command:string,files:string[],dir:string,ctx:ToolExecutionContext):Generator<TestControl> {
  const python=command==='python3 -m unittest'||command==='python3 -m pytest';
  if(!python&&command!=='node --test')return;
  const tests=files.filter(f=>testPath.test(f)&&(python?/\.py$/:/\.[cm]?js$/).test(f));
  const targets=new Set(tests.flatMap(pairedSources));
  for(const target of targets){
    if(testPath.test(target)||!safePath(dir,target))continue;
    const rule=evaluateFilePolicy(target,'read',dir,ctx.activeTier,ctx.rules,ctx.taskApprovedResources);
    if(rule.verdict!=='allow'||rule.sensitive)continue;
    const source=path.join(dir,target);
    const stat=fs.lstatSync(source,{throwIfNoEntry:false});
    if(!stat?.isFile()||stat.size>2*1024*1024)continue;
    const marker='frank-counterexample-'+randomUUID();
    const modified=altered(fs.readFileSync(source,'utf8'),marker,python);
    if(modified)yield {target,marker,modified};
  }
}
export async function challengeTestSuite(pool:Snapshots,dir:string,ctx:ToolExecutionContext,command:string,
  control:TestControl):Promise<Omit<Evidence,'id'>>{
  const copy=pool.fork(dir);
  const {target,marker,modified}=control;
  if(!safePath(copy,target))throw Error('反例路径超出副本');
  fs.writeFileSync(path.join(copy,target),modified);
  const out=await isolatedCheck(command,copy,{...ctx,onCommandResult:undefined});
  const code=out.commandResult?.exitCode;
  const blockedBy=commandBlocker(code,out.status==='blocked');
  const log=out.commandResult?.lines.join('\n')??'';
  const reached=log.includes(marker);
  const assertion=/\b(?:ERR_ASSERTION|AssertionError)\b|^E\s+assert\b/m.test(log);
  const detected=!blockedBy&&reached&&assertion&&code===1;
  return {kind:'workflow',target,ok:detected,label:'用错误返回值检验测试 · '+target,
    ...(blockedBy&&{blocked:true,blockedBy}),
    observation:{negativeControl:{kind:'wrongResult',detected,scenario:digest([target,command]),
      observation:digest([reached,assertion,code,blockedBy])}},
    log:detected?'原测试通过，替换返回值后检测到断言失败。':
      blockedBy?'隔离副本无法执行反例检查。':!reached?'未观测到测试调用目标入口，请增加覆盖。':
      code===0?'错误返回值未触发失败，请补充与用户要求对应的结果断言。':
      '错误返回值触发进程异常，尚未证明结果断言有辨别力。'};
}
