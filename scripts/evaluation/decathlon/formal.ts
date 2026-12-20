import fs from 'node:fs';
import path from 'node:path';
import { runWorkBatch } from '../../../server/workBatch';
import { hash, manifest, read, save, type Team } from './session';
import { codeBlock, instructions, remaining, trackTeam, understand, unitLog } from './process';
import { compileProof, proofFiles } from './proof';

export const formalProtocol='在 macOS ARM64 的 Lean 4.35.0 和 Mathlib 4.35.0 离线环境工作。主动迭代直至通过内核验证。每个文件均可查询已安装 Mathlib 的声明。只提交题面规定的 .lean 文件。不要联网、自定义公理或更改任何命题。';
interface Pass {source:string;output:string;errors:number;ok:boolean}
interface Name {name:string;module:string;signature:string}
export function declarations(lab:string) {
  const root=path.join(lab,'lean/mathlib');
  const built=path.join(root,'.lake/build/lib/lean/Mathlib');
  const entries:Name[]=[];
  const modules=new Set<string>();
  for(const filename of fs.readdirSync(built,{recursive:true,encoding:'utf8'})){
    if(!filename.endsWith('.olean'))continue;
    const module='Mathlib.'+filename.slice(0,-6).replaceAll('/','.');
    modules.add(module);
    const file=path.join(root,'Mathlib',filename.slice(0,-6)+'.lean');
    if(!fs.existsSync(file))continue;
    for(const m of read(file).matchAll(/^(?:(?:private|protected|noncomputable|public)\s+)*(?:theorem|lemma|def|abbrev)\s+([\w'.\p{L}₀-₉]+)([^\n]*)(?:\n +[^\n]+){0,4}/gmu)){
      entries.push({name:m[1].toLowerCase(),module,signature:m[0].split(':=')[0].replace(/\s+/g,' ').slice(0,450)});
    }
  }
  return {entries,modules};
}
function search(index:ReturnType<typeof declarations>,pass:Pass) {
  const terms=Array.from(pass.source.matchAll(/^-- SEARCH (.+)$/gm),m=>m[1].trim()).flatMap(s=>s.split(/\s+/));
  for(const m of pass.output.matchAll(/(?:Unknown (?:constant|identifier)|Invalid field)\s*[: ]?\s*[\x60'‘]([a-zA-Z₀-₉_0-9.']+)/gi))
    terms.push(m[1]);
  const results=new Set<string>();
  for(const term of [...new Set(terms)].slice(0,12)){
    const word=term.split('.').at(-1)!.toLowerCase();
    if(word.length<3)continue;
    const found=index.entries.filter(e=>e.name.includes(word)).sort((a,b)=>a.name.length-b.name.length);
    for(const item of found.slice(0,5))results.add(item.module+' · '+item.signature);
  }
  return [...results].join('\n');
}
export function diagnostics(log:string) {
  const lines=log.split('\n');
  if(log.length<20000)return log;
  const withoutWarnings=lines.filter(s=>!s.includes('warning:')&&!s.includes('note:')).join('\n');
  return withoutWarnings.length<=20000?withoutWarnings:
    withoutWarnings.slice(0,14000)+'\n… 中间的诊断可在下一次编译时继续核对 …\n'+withoutWarnings.slice(-5500);
}

export async function runFormal(team:Team,lab:string){
  const proofs=proofFiles(team.statement);
  if(proofs.length!==8||proofs.some((p,i)=>p.i!==i+1))throw Error('Expected eight numbered declarations');
  const imports=read(path.join(lab,'lean/test.lean')).split('\n').filter(l=>l.startsWith('import ')).join('\n');
  const background=trackTeam(team);
  const index=declarations(lab);
  team.report({event:'library',modules:index.modules.size,signatures:index.entries.length});
  const plan=await understand(team,formalProtocol,'为每个编号各给一条可实现的证明路线和可能有用的库定理。尽量具体精炼，按编号逐行写。');
  const supplementary=new Map<number,string>();
  const queue=proofs.map(p=>({...p,id:'proof-'+p.i,inputHash:hash(team.prompt+p.section+imports)}));
  const rules=team.statement.slice(team.statement.indexOf('## 作答格式'));
  const system='你负责撰写可编译并且数学正确的 Lean4 源文件。全程遵守题面工具限制，不依赖外部调用。只返回一份完整 lean 代码块，写出 import 和全部证明。可以声明前置引理，但主定理从 open 或 theorem 开始直到 := by 必须逐字保留。不要附加 # 命令、占位证明或宏。可在代码注释单独写 -- SEARCH 名称片段 列表，系统会查询本地可用库并在下一次编译出错时返回结果。';
  try{
    await runWorkBatch<typeof queue[number],Pass>({units:queue,workers:4,maxAttempts:24,signal:team.signal,
      open:team.open,admit:()=>team.remaining()>35000,store:unitLog(team),
      async inspect(p,attempt,prior){
        const best=prior.filter(r=>r.value.errors>=0).sort((a,b)=>a.value.errors-b.value.errors||b.attempt-a.attempt)[0];
        const prev=prior.at(-1);
        const help=supplementary.get(p.i);
        const reset=!!prev&&!!best&&best!==prev&&(prev.value.errors<0||best.value.errors*2<prev.value.errors);
        const base=reset?best:prev;
        const feedback=base?[
          '先前尝试的代码',base.value.source,'真实内核输出',diagnostics(base.value.output),
          '本地声明搜索',search(index,base.value),reset?'后一版退步，请基于这版重新选择修复。':'',
          '逐个排除首个类型错误和未解目标，保留已经编译的步骤。给出完整修订后的文件。'
        ].join('\n'):'给出独立完整证明，先把最有把握的引理和主命题写全。';
        const raw=await team.dispatch({role:'right_arm',operation:'execute/proof-'+p.i+'/'+attempt,system,
          effort:base&&base.value.errors>=0&&attempt%4!==0?'low':undefined,
          prompt:[instructions(team,formalProtocol),rules,p.section,
            '以下模块组合已在本机通过原命题类型检查，可直接整块导入或选用其中一部分。',imports,
            '独立读题与规划建议，仅参考',plan,help??'',feedback,remaining(team)].join('\n')});
        const source=codeBlock(raw,'lean');
        const identical=prior.find(x=>x.value.source===source);
        const test=identical?identical.value:await compileProof(lab,p,source,team.signal);
        const errors=test.ok?0:test.output.includes('error:')?
          (test.output.match(/error:/g)??[]).length:-1;
        const pass={source,output:test.output,ok:test.ok,errors};
        team.report({event:'kernel',unit:p.i,attempt,ok:test.ok,errors,source:hash(source),reused:!!identical});
        if(test.ok){
          team.write('Problem'+p.i+'.lean',source);
          save(path.join(team.record,'kernel-'+p.i+'.json'),{source:hash(source),output:test.output});
          if(team.remaining()>60000)background.schedule(team.dispatch({role:'torso',operation:'blind/proof-'+p.i+'/review',
            system:'独立复核编码规范、日志和定理声明，给简短合规意见。',prompt:[p.section,rules,source,test.output].join('\n')}));
        }else if((attempt===1||attempt%4===0)&&team.remaining()>100000){
          background.schedule(team.dispatch({role:attempt===1?'left_arm':'chest',operation:'assist/proof-'+p.i+'/'+attempt,
            system:'你是 Lean 4 专家。独立核查同一数学题的一个实现和真实编译器反馈。给具体可用的修复片段或更短证明思路，不必抄录完整文件。全程离线。',prompt:[instructions(team,formalProtocol),p.section,source,diagnostics(test.output),search(index,pass)].join('\n')})
            .then(text=>{supplementary.set(p.i,text);}));
        }
        return {value:pass,settled:test.ok};
      }});
  }finally{
    await background.settle();
    team.report({event:'supplemental',errors:background.errors.length});
  }
}
export async function gradeFormal(lab:string,record:string,statement:string) {
  const frozen=JSON.parse(read(path.join(record,'frozen.json')));
  const submission=path.join(record,'submission');
  if(JSON.stringify(frozen.inventory)!==JSON.stringify(manifest(submission)))throw Error('Changed submission');
  const signal=new AbortController().signal;
  const items=[];
  for(const proof of proofFiles(statement)){
    const file='Problem'+proof.i+'.lean';
    if(!frozen.inventory[file]){items.push({file,score:0,reason:'未交卷'});continue;}
    const source=read(path.join(submission,file));
    const plain=await compileProof(lab,proof,source,signal,true);
    const inspected=await compileProof(lab,proof,source,signal);
    items.push({file,source:hash(source),plain,inspected,score:plain.ok&&inspected.ok?12.5:0});
  }
  if(items.length!==8)throw Error('Incomplete paper');
  return {items,score:items.reduce((n,r)=>n+r.score,0),method:'kernel'};
}
