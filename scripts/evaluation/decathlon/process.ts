import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openTeam, type Team, type Role, experiment, read, hash } from './session';
import type { UnitRevision } from '../../../server/workBatch';

export const code=fileURLToPath(new URL('.',import.meta.url));
export function codeBlock(reply:string,language:string) {
  const fenced=Array.from(reply.matchAll(/^\x60{3,}([\w+.-]*)[^\S\n]*\r?\n([\s\S]*?)^\x60{3,}[^\S\n]*$/gm));
  const matches=fenced.filter(m=>!m[1]||m[1].toLowerCase()===language);
  return (matches.at(-1)?.[2]??(fenced.length===1?fenced[0][2]:reply)).trim()+'\n';
}
export function labDirectories(){
  const lab=fs.realpathSync(process.env.FRANK_DECATHLON_LAB!);
  const output=fs.realpathSync(process.env.FRANK_DECATHLON_RESULTS!);
  if(!fs.existsSync(path.join(lab,'source/topics/十项全能/专题.json'))||
     !fs.existsSync(path.join(output,'platform.json'))) throw Error('Missing platform registration');
  return {lab,output};
}
export function trackTeam(team:Team) {
  const pending=new Set<Promise<unknown>>();
  const errors:string[]=[];
  function schedule(work:Promise<unknown>){
    pending.add(work);
    work.catch(e=>{errors.push(String(e));team.report({event:'supplement-failed',count:errors.length});}).finally(()=>pending.delete(work));
  }
  return {schedule,errors,async settle(){await Promise.allSettled(pending);}};
}
export async function timed(key:string,tag:string,protocol:string,fn:(team:Team,lab:string)=>Promise<void>){
  const {lab,output}=labDirectories();
  const team=openTeam({lab,output,code,key,tag,protocol});
  let error:unknown;
  try { await fn(team,lab); }
  catch(e) {error=e;}
  await team.close(error);
  if(error&&Date.now()<team.deadline)process.exitCode=1;
}
export function remaining(team:Team){
  return '距离本题截止还约 '+Math.floor(Math.max(0,team.remaining())/1000)+' 秒，各小项共用截止时间。';
}
export async function understand(team:Team,brief:string,planning:string) {
  const readOnce=(role:Role,operation:string,system:string)=>team.dispatch({role,operation,system,
    prompt:[experiment,brief,team.prompt].join('\n')});
  const [primary,secondary,plan]=await Promise.allSettled([
    readOnce('head','alignment/review','独立复读用户原文。用五句话提炼正确交付所需的关键条件，尤其注意文件、评测、禁用工具和漏项风险。给可执行结论。'),
    readOnce('throat','alignment/extract','你负责首次独立需求提取。简述成果形式、验收和必须遵守的边界，最多七行，不要复述题面。'),
    readOnce('chest','batch/plan','你负责整体规划。只给能直接指导执行者的紧凑方案和风险，勿提供思考记录。\n'+planning)
  ]);
  const values=[primary,secondary,plan].map(r=>{if(r.status==='rejected')throw r.reason;return r.value;});
  team.startWork();
  return values.join('\n');
}
export function unitLog<T>(team:Team) {
  const dir=path.join(team.local,'units');
  fs.mkdirSync(dir,{recursive:true});
  return (row:UnitRevision<T>)=>{
    if(!/^[a-z0-9-]+$/.test(row.id))throw Error('Unexpected work id');
    const body=JSON.stringify(row);
    fs.writeFileSync(path.join(dir,row.id+'-'+row.attempt+'.json'),body,{flag:'wx',mode:0o600});
    team.report({event:'checkpoint',id:row.id,attempt:row.attempt,settled:row.settled,hash:hash(body)});
  };
}
export function instructions(team:Team,brief:string) {
  return [experiment,remaining(team),brief,'交付物只写当前小项。不要解释自己的思考过程。'].join('\n');
}
export function readPublic(team:Team,file:string){
  if(!team.publicDir||path.basename(file)!==file||file==='..')throw Error('Missing public material');
  return read(path.join(team.publicDir,file));
}
