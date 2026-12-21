// Build the inventory from the files that reached the actual renderer and
// host outputs. Keep the compiler, other development tools and user paths out.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const hash=value=>createHash('sha256').update(value).digest('hex');
function moduleRoot(id) {
  const parts=path.resolve(id.replace(/^\0+/,'').split('?')[0]).split(path.sep);
  const index=parts.lastIndexOf('node_modules');
  if(index<0)return;
  const count=parts[index+1].startsWith('@')?2:1;
  return parts.slice(0,index+1+count).join(path.sep);
}

function notice(dir,meta){
  const files=fs.readdirSync(dir).filter(n=>/^(?:licen[cs]e|notice|copying)(?:\.(?:md|txt))?$/i.test(n)).sort();
  if(files.length)return files.map(n=>fs.readFileSync(path.join(dir,n),'utf8').trim()).join('\n\n');
  // The SVG tarball omits LICENSE. Its registry gitHead is
  // lobehub/lobe-icons@979a584b5e04a0354532c3ec296092ce57d9a9c9.
  // Verify the local MIT text against the whitespace-normalized upstream file.
  if(meta.name==='@lobehub/icons-static-svg'&&meta.version==='1.107.0'&&meta.license==='MIT'){
    const template=fs.readFileSync('node_modules/react/LICENSE','utf8');
    const body='MIT License\n\nCopyright (c) 2023 LobeHub\n\n'+template.slice(template.indexOf('Permission is hereby granted')).trim();
    if(hash(body.replace(/\s+/g,' '))==='4ef804a68a5ef0567573cea6a3f9cd059c7e8e1f8063b175c7a27571d77afff1')return body;
  }
  throw Error('License notice not found for '+meta.name+'@'+meta.version);
}
export function inventory(staging,host,web){
  const inputs=new Map();
  function use(id,component){
    const dir=moduleRoot(id);
    if(!dir)return;
    if(!inputs.has(dir))inputs.set(dir,new Set());
    inputs.get(dir).add(component);
  }
  use('node_modules/electron/package.json','runtime');
  for(const output of Object.values(host.metafile.outputs)){
    for(const [id,row] of Object.entries(output.inputs))if(row.bytesInOutput)use(id,'host');
  }
  for(const bundle of [web].flat())for(const chunk of bundle.output){
    if(chunk.type==='chunk'){
      for(const [id,row] of Object.entries(chunk.modules))if(row.renderedLength)use(id,'renderer');
    }else if(chunk.fileName.endsWith('.css')&&String(chunk.source).includes('tailwindcss v')){
      use('node_modules/tailwindcss/package.json','renderer');
    }
  }
  const packages=new Map();
  for(const [dir,components] of inputs){
    const meta=JSON.parse(fs.readFileSync(path.join(dir,'package.json'),'utf8'));
    const {name,version,license}=meta;
    if(!name||!version||typeof license!=='string')throw Error('Missing package metadata for '+name);
    const key=name+'@'+version;
    const text=notice(dir,meta);
    const prev=packages.get(key);
    if(prev&&prev.notice!==hash(text))throw Error('Conflicting licenses for '+key);
    const source='https://www.npmjs.com/package/'+name+'/v/'+version;
    packages.set(key,{name,version,license,source,notice:hash(text),
      components:[...new Set([...(prev?.components??[]),...components])].sort(),text});
  }
  const rows=[...packages.entries()].sort(([a],[b])=>a<b?-1:a>b?1:0);
  const body=rows.map(([key,item])=>key+' ('+item.license+')\n'+item.source+'\n\n'+item.text).join('\n\n------------\n\n')+'\n';
  fs.writeFileSync(path.join(staging,'THIRD-PARTY-NOTICES.txt'),body);
  fs.writeFileSync(path.join(staging,'dependencies.json'),JSON.stringify({
    digest:hash(body),packages:rows.map(([, {text,...meta}])=>meta)
  },null,2)+'\n');
}
