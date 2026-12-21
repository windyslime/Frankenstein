import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {run as administer} from './administration';

function usage(text:string){return text.replaceAll('pnpm study','node study.mjs')}

export function run(args:string[]){
  const result=administer(args);
  return typeof result==='string'?usage(result):result;
}

if(process.argv[1]&&fs.existsSync(process.argv[1])&&fileURLToPath(import.meta.url)===fs.realpathSync(process.argv[1])){
  try{
    const result=run(process.argv.slice(2));
    console.log(typeof result==='string'?result:JSON.stringify(result,null,2));
  }catch(error){
    console.error(usage(error instanceof Error?error.message:'评测保管失败'));
    process.exitCode=1;
  }
}
