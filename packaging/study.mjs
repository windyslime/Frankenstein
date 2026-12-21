// Build the assessor's kit. No solver, provider, account discovery, tests,
// hidden tasks, development telemetry or privileged machine data are copied.
import {build} from 'esbuild';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

if(process.argv.length!==3)throw Error('请指定一个新目录保存评测保管工具');
const dest=path.resolve(process.argv[2]);
if(fs.existsSync(dest))throw Error('输出位置已存在，保留原件');
const source='scripts/evaluation/paired';
const result=await build({entryPoints:[source+'/standalone.ts'],platform:'node',format:'esm',target:'node22',
  bundle:true,metafile:true,write:false,charset:'utf8',legalComments:'none'});
const allowed=new Set(['node:url','node:path','node:sqlite','node:fs','node:crypto']);
const outputs=Object.values(result.metafile.outputs);
if(outputs.length!==1 || outputs[0].imports.some(i=>!allowed.has(i.path)) ||
    Object.keys(result.metafile.inputs).some(k=>k!=='scripts/evaluation/integrity.ts'&&!k.startsWith(source+'/')) ||
    /\b(?:fetch|XMLHttpRequest|WebSocket|process\.env)\b|\/Users\//.test(result.outputFiles[0].text))
  throw Error('独立工具意外引入外部功能或机器配置');
const stage=fs.mkdtempSync(path.join(path.dirname(dest),'.assessor-'));
try{
  const write=(name,data)=>fs.writeFileSync(path.join(stage,name),data,{flag:'wx',mode:0o600});
  write('study.mjs',result.outputFiles[0].contents);
  for(const name of ['README.md','self-check.mjs'])write(name,fs.readFileSync(path.join(source,name)));
  const {run}=await import(pathToFileURL(path.join(stage,'study.mjs')).href);
  write('template.json',JSON.stringify(run(['template']),null,2)+'\n');
  write('SHA256SUMS.txt',fs.readdirSync(stage).sort().map(name=>
    createHash('sha256').update(fs.readFileSync(path.join(stage,name))).digest('hex')+'  '+name+'\n').join(''));
  if(fs.existsSync(dest))throw Error('输出位置已存在，保留原件');
  fs.renameSync(stage,dest);
}finally{fs.rmSync(stage,{force:true,recursive:true})}
