import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

interface Proof { i:number; declaration:string; section:string }

export function proofFiles(text:string):Proof[] {
  return Array.from(text.matchAll(/^## 第 (\d+) 题[\s\S]*?(?=^## |(?![\s\S]))/gm),m=>{
    const i=Number(m[1]);
    const block=m[0].match(/\x60{3}lean4?\s*([\s\S]*?)\s*\x60{3}/);
    if(!block||!block[1].includes('theorem problem'+i+' ')||!/\s+sorry\s*$/.test(block[1]))throw Error('Invalid Lean statement');
    return {i,declaration:block[1].replace(/\s+sorry\s*$/,''),section:m[0].trim()};
  });
}
export function proofSafety(proof: Proof, source:string){
  if(source.split(proof.declaration).length!==2)return '必须原样包含一次题目的完整命题及 open 前缀，只替换最后的 sorry。';
  if(/^\s*import\s+(?!Mathlib\.)/m.test(source))return '请显式导入当前提供的 Mathlib 子模块。';
  if(/^\s*set_option\s+(?!maxHeartbeats\s+[1-9]\d{0,6}\b|maxRecDepth\s+[1-9]\d{0,4}\b)/m.test(source))
    return '只允许有限的 maxHeartbeats 和 maxRecDepth 设置。';
  if(/#(?:exit|eval|print|check|reduce|run|guard|include|compile|synth|lint)|\b(?:native_decide|axiom|sorryAx|admit|unsafe|partial|initialize|builtin_initialize|elab|macro|macro_rules|notation|syntax|run_tac|run_cmd|run_elab|implemented_by|extern|IO|trace_state|dbg_trace|sorry)\b/.test(source))
    return '请使用纯证明，不含未完成证明、公理声明、计算捷径、元编程、调试指令或改变命题的记号。';
  return '';
}
export function kernelResult(i:number,status:number,output:string) {
  if(status!==0||/declaration uses .sorry.|sorryAx|ofReduceBool|error:/i.test(output))return false;
  const name='problem'+i;
  const lines=output.split(/\r?\n/);
  const records=lines.filter(line=>line.startsWith("'"+name+"' "));
  if(records.length!==1||!lines.some(line=>new RegExp('^@?'+name+'(?: |:|$)').test(line)))return false;
  if(records[0]==="'"+name+"' does not depend on any axioms")return true;
  const axioms=records[0].match(/depends on axioms: \[([^\]]*)\]$/);
  return !!axioms&&axioms[1].split(',').every(a=>['propext','Classical.choice','Quot.sound'].includes(a.trim()));
}
export function compileProof(lab:string,proof:Proof,source:string,signal:AbortSignal,original=false) {
  const error=proofSafety(proof,source);
  if(error)return Promise.resolve({status:1,ok:false,output:error});
  const base=path.join(lab,'lean');
  const executable=path.join(base,'lean-4.35.0-darwin_aarch64/bin/lean');
  const sb=fileURLToPath(new URL('./lean.sb', import.meta.url));
  const dir=fs.mkdtempSync(path.join(lab,'check-lean-'));
  const file='Problem'+proof.i+'.lean';
  const name='problem'+proof.i;
  fs.writeFileSync(path.join(dir,file),source+(original?'':'\n#print axioms '+name+'\n#check @'+name+'\n'));
  const args=['-D','ROOT='+lab,'-D','PARENT='+lab,'-D','TOOL='+base,'-D','JOB='+dir,
    '-D','LEAN='+executable,'-f',sb,executable,'-j2','-M3072',file];
  const env={LEAN_PATH:fs.readFileSync(path.join(base,'leanpath'),'utf8').trim(),LANG:'en_US.UTF-8',HOME:dir,PATH:'/usr/bin:/bin'};
  return new Promise<{status:number;ok:boolean;output:string}>((resolve,reject)=>{
    execFile('/usr/bin/sandbox-exec',args,{cwd:dir,env,signal,timeout:120000,maxBuffer:4*1024*1024},
      (failure,out,err)=>{
        fs.rmSync(dir,{recursive:true,force:true});
        if(signal.aborted)return reject(signal.reason);
        const status=failure?Number(failure.code)||-1:0;
        const output=(out+'\n'+err+(failure&&status===-1?'\nLean reached the local process limit.':'')).trim();
        const ok=original?status===0&&!/declaration uses .sorry.|error:/i.test(output):kernelResult(proof.i,status,output);
        resolve({status,ok,output});
      });
  });
}
