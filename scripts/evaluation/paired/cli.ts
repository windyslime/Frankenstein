import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {publicScope} from '../../../server/singleControl';
import {inspect,summarize} from './development';
import {freezeVariants,readVariantReview} from './variants';
import {run as administer,help as guide} from './administration';

export const help=[guide,
  'pnpm study scope <原始题面> <工作目录> <原题测试命令> <待改源码> [其他待改源码...]',
  'pnpm study telemetry <开发运行数据库> <任务编号>',
  'pnpm study variants <开发运行数据库> <任务编号> <起始目录> <实收目录或-> <量表摘要> <新目录>',
  'pnpm study unblind <冻结目录> <独立评测回执 JSON>',
  'pnpm study development <开发清单 JSON> <诊断回执数组 JSON>',
].join('\n');
export function run(args:string[]){
  const [cmd,root,id,file]=args;
  if(!cmd||cmd==='help'||cmd==='--help')return help;
  if(cmd==='scope'&&args.length>=5)return publicScope(fs.readFileSync(root,'utf8'),id,file,args.slice(4));
  if(cmd==='telemetry'&&args.length===3)return inspect(root,id);
  if(cmd==='variants'&&args.length===7)return freezeVariants(root,id,file,args[4],args[5],args[6]);
  if(cmd==='unblind'&&args.length===3)return readVariantReview(root,JSON.parse(fs.readFileSync(id,'utf8')));
  if(cmd==='development'&&args.length===3)
    return summarize(JSON.parse(fs.readFileSync(root,'utf8')),JSON.parse(fs.readFileSync(id,'utf8')));
  return administer(args);
}
if(process.argv[1]&&fs.existsSync(process.argv[1])&&fileURLToPath(import.meta.url)===fs.realpathSync(process.argv[1])){
  try{
    const result=run(process.argv.slice(2));
    console.log(typeof result==='string'?result:JSON.stringify(result,null,2));
  }catch(error){
    console.error(error instanceof Error?error.message:'保管操作失败');process.exitCode=1;
  }
}
