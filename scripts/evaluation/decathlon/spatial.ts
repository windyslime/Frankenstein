import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { runWorkBatch } from '../../../server/workBatch';
import { codeBlock, instructions, readPublic, trackTeam, understand, unitLog } from './process';
import { hash, save, type Team } from './session';

export const spatialProtocol='从 01 开始。路线只能自己根据图纸手工推演。禁止任何程序、求解器和批量试探。每次仅能明确要求对一份已手工推演的答案运行一次题面检查器，或对一条手工记录运行一次官方位置记账。由作者决定是否写入，系统不生成、补全、搜索或筛选任何移动。';
type Command='SAVE_CHECK'|'CHECK'|'SAVE'|'FINAL'|'POSITIONS'|'END';
export function parseAction(text:string,n:string) {
  const line=text.trim().match(/^(SAVE_CHECK|CHECK|SAVE|FINAL|POSITIONS|END)(?: ([A-Z]))?(?:\r?\n|$)/);
  if(!line||line[2]&&line[1]!=='POSITIONS')throw Error('首行只写规定的动作及可选参数。');
  const command=line[1] as Command;
  const body=text.trim().slice(line[0].length).trim();
  if(command==='END'){
    if(body)throw Error('END 后不附内容。');
    return {command,body:''};
  }
  const payload=codeBlock(body,'json');
  let value:unknown;
  try {value=JSON.parse(payload);}
  catch {throw Error('需要一个 UTF-8 JSON 文件，不得同时发多个动作。');}
  if(command==='POSITIONS'){
    if(!Array.isArray(value))throw Error('记账需要移动数组。');
  }else if(!value||typeof value!=='object'||!('puzzle'in value)||value.puzzle!==n||!('plan'in value)){
    throw Error('只能提交当前题目的 puzzle 和 plan。');
  }
  return {command,body:payload,piece:line[2]};
}
interface Step { log:string; command?:string; receipt?:string; file?:string }
const methods='你现在是本小题的唯一写入者。不能写脚本、程序或批量试探。根据分层图和体素手工推演，判断各轴阻挡及组合移动，核查分离后的剩余分支。遵守原题。回复首行只能写一个动作，下一行开始是单个 JSON 文件。SAVE_CHECK 写入你认为当前最好的完整或有实质进展的部分路线并要求检查一次。CHECK 对手工拟定的整条路线做一次核验，不覆盖已保存文件。POSITIONS 或 POSITIONS A 用官方记账工具核对你自己的移动记录数组。SAVE 只保存答案，仍需继续。FINAL 写下最终答案并结束本小题，END 单独成行则保留上次保存的文件结束。不要附加思考过程。不要用工具枚举试探。已保存完整合法的解答如无明确的更短推导请及时 END。';

export async function runSpatial(team:Team){
  const plan=await understand(team,spatialProtocol,'只读规则，提出手工推演的通用检查清单。逐步推进并优先保证有效答案。');
  const units=Array.from({length:8},(_,i)=>{
    const n=String(i+1).padStart(2,'0');
    const materials=readPublic(team,n+'.md')+'\n'+readPublic(team,n+'.json');
    return {n,id:'puzzle-'+n,materials,inputHash:hash(team.prompt+materials)};
  });
  const advisors=trackTeam(team);
  const notes=new Map<string,string>();
  const files=new Map<string,string>();
  const scratch=path.join(team.local,'public-tools');
  fs.mkdirSync(scratch);
  const python=process.env.FRANK_PYTHON;
  if(!python||!fs.existsSync(python))throw Error('Missing Python runtime');
  try{
    await runWorkBatch<typeof units[number],Step>({
      units,workers:4,maxAttempts:32,open:team.open,signal:team.signal,
      admit:(_,a)=>team.remaining()>(a===1?50000:35000),store:unitLog(team),
      async inspect(unit,attempt,previous) {
        const {id,n,materials}=unit;
        const prior=previous.slice(-5).map(r=>r.value.log).join('\n');
        const prompt=[instructions(team,spatialProtocol),team.statement,materials,plan,
          '现在只处理 '+n+'。已保存的文件',files.get(n)??'无',
          '之前手写的文件和工具返回',prior,'同伴的独立核对建议',notes.get(n)??'',methods].join('\n');
        const raw=await team.dispatch({role:'right_arm',operation:'execute/'+id+'/'+attempt,
          effort:attempt>1&&attempt%4!==0?'low':undefined,system:methods,prompt});
        let action;
        try { action=parseAction(raw,n); }
        catch(e) {return {settled:false,value:{log:String(e)+' 请重新按协议提交。'}};}
        const {command,body,piece}=action;
        const file='答案/第'+n+'题.json';
        if(['SAVE_CHECK','SAVE','FINAL'].includes(command)){
          team.write(file,body);
          files.set(n,body);
        }
        const step:Step={command,log:command+' '+(piece??'')+'\n'+body,file:files.has(n)?hash(files.get(n)!):undefined};
        if(command==='CHECK'||command==='SAVE_CHECK'||command==='POSITIONS'){
          const script=command==='POSITIONS'?'positions.py':'check.py';
          const digest=hash(script+'\n'+(piece??'')+'\n'+body);
          const priorReceipt=previous.find(r=>r.value.receipt===digest);
          if(priorReceipt)step.log=priorReceipt.value.log+'\n已核对过相同内容，未重复调用。';
          else{
            const filename=path.join(scratch,id+'-'+attempt+'.json');
            fs.writeFileSync(filename,body,{flag:'wx'});
            const args=script==='check.py'?[filename]:[n,filename,...(piece?['--piece',piece]:[])];
            const tool=path.join(team.publicDir!,'工具',script);
            const result=await new Promise<string>((resolve,reject)=>{
              execFile(python,['-B','-I',tool,...args],{cwd:scratch,env:{LANG:'en_US.UTF-8'},
                signal:team.signal,timeout:12000},(e,stdout,stderr)=>{
                  if(e&&e.code!==1)reject(e);
                  else resolve((stdout+'\n'+stderr).trim().replaceAll(scratch,'scratch'));
                });
            });
            step.log+='\n工具返回\n'+result;
            step.receipt=digest;
            const log={request:hash(raw),body:hash(body),action:command,piece,id,script,toolHash:hash(fs.readFileSync(tool)),result};
            save(path.join(team.record,id+'-'+attempt+'.json'),log);
            team.report({event:'public-tool',id,attempt,script,request:log.request,body:log.body});
          }
        }
        if((attempt===1||attempt===4||attempt===10)&&team.remaining()>120000&&command!=='END'&&command!=='FINAL'){
          const role=attempt===1?'left_arm':'torso';
          advisors.schedule(team.dispatch({role,operation:(role==='torso'?'blind/':'assist/')+id+'/'+attempt,
            system:'你只能使用手工空间推理，不能使用任何程序、脚本或调用任何工具。独立检查一份路线与几何图；给出有把握的局部路径建议或核查结果，不伪造检查记录，不输出思考过程。',
            prompt:[instructions(team,spatialProtocol),team.statement,materials,step.log].join('\n')})
            .then(note=>{notes.set(n,note);}));
        }
        return {settled:command==='END'||command==='FINAL',value:step};
      }});
  }finally{await advisors.settle();}
}
