import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { Evidence,PackageReceipt } from '../src/types/domain';
import { safePath,workspaceRevision,type Snapshots,type ArchivedFile } from './snapshots';
import { RunFailure } from './failures';

export function patchDigest(files:ArchivedFile[]){
  const hash=createHash('sha256');
  for(const {path:name,mode,bytes} of files){
    const data=Buffer.from(bytes,'base64');
    hash.update(JSON.stringify([name,mode,data.length])).update(data);
  }
  return hash.digest('hex');
}

// Absolute references can contain personal paths. Emit only a location in
// the product, never the referenced path, full URL or credential material.
function portability(root:string,name:string){
  if(!/\.(?:html?|css|[cm]?[jt]sx?|py)$/i.test(name))return [];
  const data=fs.readFileSync(path.join(root,name),'utf8');
  const issues:string[]=[];
  if(/(?:src\s*=|href\s*=|\b(?:open|fetch|require|readFileSync|readFile|createReadStream)\s*\(|\bfrom\s+)\s*["'`](?:file:\/\/|\/(?:Users|home|private\/var\/folders|tmp|var\/folders)\/|[A-Z]:[\\/])/i.test(data))
    issues.push(name+' 使用了工作站绝对路径');
  if(/\b(?:fetch|import)\s*\(\s*["']https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(?:5173|8080|3000)\//i.test(data))
    issues.push(name+' 固定依赖本机开发服务，需要在交付环境核对');
  if(!/\.html?$|\.css$/i.test(name))return issues;
  const references=/\.css$/i.test(name) ? [...data.matchAll(/url\(\s*["']?([^"')\s]+)["']?\s*\)/gi)].map(m=>m[1]):
    [...data.replace(/<!--[\s\S]*?-->/g,'').matchAll(/<(script|img|source|video|audio|link|iframe)\b([^>]*)>/gi)]
      .flatMap(([,tag,attributes])=>{
        const link=tag.toLowerCase()==='link';
        if(link&&!/\brel\s*=\s*['"]?stylesheet\b/i.test(attributes))return [];
        const value=(link?/\bhref\s*=\s*["']([^"']+)["']/i:/\bsrc\s*=\s*["']([^"']+)["']/i).exec(attributes)?.[1];
        return value?[value]:[];
      });
  for(const ref of references){
    if(/^(?:https?:)?\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\//i.test(ref)){
      issues.push(name+' 依赖本机开发服务');continue;
    }
    if(/^(?:[a-z][a-z\d+.-]*:|\/\/|[?#])|[{}$%]\{|\{\{/i.test(ref))continue;
    let part:string;
    try{part=decodeURIComponent(ref.split(/[?#]/)[0])}catch{issues.push(name+' 资源地址无法解析');continue}
    const resolved=path.posix.normalize(part.startsWith('/')?part.slice(1):path.posix.join(path.posix.dirname(name),part));
    if(!safePath(root,resolved))issues.push(name+' 引用了包外资源');
    else if(!fs.statSync(path.join(root,resolved),{throwIfNoEntry:false})?.isFile())
      issues.push(name+' 缺少本地资源 '+path.posix.basename(resolved).slice(0,100));
  }
  return issues;
}

/** Reconstruct precisely what publication can write, starting with the frozen
 * input. A candidate's own caches and untracked runtime state cannot follow it. */
export function preparePackage(pool:Snapshots,candidate:string,allowed?:string[]){
  const source=workspaceRevision(candidate);
  const patch=pool.archive(candidate);
  if(allowed&&patch.some(f=>!allowed.includes(f.path)))throw new RunFailure('permission','交付改动超出资源范围');
  const rebuilt=pool.restore(patch,source);
  const dir=allowed?pool.subset(rebuilt,allowed):rebuilt;
  let bytes=0,count=0;
  const tree=workspaceRevision(dir,name=>{count++;bytes+=fs.statSync(path.join(dir,name)).size});
  const issues=patch.flatMap(f=>portability(dir,f.path));
  const manifest={version:1 as const,source,tree,patch:patchDigest(patch),count,bytes,
    scope:allowed?'selected' as const:'project' as const};
  return {dir,manifest,issues};
}

export function packageCheck(prepared:ReturnType<typeof preparePackage>,evidence:Evidence[],environment:string,install?:string):Evidence{
  const {dir,manifest,issues}=prepared;
  if(workspaceRevision(dir)!==manifest.tree)throw new RunFailure('conflict','干净交付包在验证时发生变更');
  const observed=evidence.filter(e=>['browser','command','assertion'].includes(e.kind));
  const receipt:PackageReceipt={...manifest,environment,observations:observed.map(e=>e.id),...(install&&{install})};
  return {id:'E'+(evidence.length+1),kind:'workflow',label:'干净目录复建',package:receipt,ok:!issues.length,
    log:issues.length?issues.slice(0,32).join('\n'):
      '按发布补丁恢复 '+manifest.count+' 个文件，摘要 '+manifest.tree+'。'+
      (observed.length?'运行结果 '+receipt.observations.join('、'):'只核对文件，未执行行为检查。')};
}

export function checkPackage(e:Evidence,source:string){
  const receipt=e.package;
  return !!receipt&&e.ok&&!e.blocked&&receipt.version===1&&receipt.source===source&&
    (receipt.scope==='selected'||receipt.scope==='project'&&receipt.tree===source)&&
    [receipt.tree,receipt.patch,source].every(x=>/^[0-9a-f]{64}$/.test(x))&&!!receipt.environment&&
    Number.isSafeInteger(receipt.count)&&receipt.count>0;
}
