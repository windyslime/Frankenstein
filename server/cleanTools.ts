import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { evaluateCommandPolicy,executeWorkspaceCommand } from './policy';
import type { ToolExecutionContext } from './tools';
import { safePath } from './snapshots';
import { skipSnapshotEntry } from './fileScope';

const localInstall='npm ci --offline --ignore-scripts --no-audit --no-fund --no-update-notifier';
const packageName=/^(?:@[a-z\d_.-]+\/)?[a-z\d][a-z\d_.-]*$/i;
const under=(parent:string,file:string)=>file.startsWith(parent+path.sep);
const json=(file:string)=>JSON.parse(fs.readFileSync(file,'utf8'));

// The pre-existing test runner is an environmental tool. Install just its
// runtime closure into the disposable tree. Never link the project, arbitrary
// workspace dependencies, caches, home directory or global package prefix.
function stageRunner(origin:string,dir:string,tool:'tsc'|'vitest') {
  const source=fs.realpathSync(path.join(origin,'node_modules'));
  if(path.basename(source)!=='node_modules')throw new Error('测试工具目录未登记');
  const dest=path.join(dir,'node_modules');
  const moduleName=tool==='tsc'?'typescript':'vitest';
  const copies=new Map<string,string>();
  const identity=createHash('sha256');
  let bytes=0;
  function copy(name:string,from:string):string|undefined {
    if(!packageName.test(name)||name.split('/').some(part=>part==='.'||part==='..'))throw new Error('工具依赖路径无效');
    let base=from;
    while(base===source||under(source,base)){
      const packagePath=path.join(base,path.basename(base)==='node_modules'?'':'node_modules',name);
      if(fs.existsSync(path.join(packagePath,'package.json'))){
        const actual=fs.realpathSync(packagePath);
        if(!under(source,actual)||!safePath(actual,'package.json'))throw new Error('工具来源越界');
        const saved=copies.get(actual);
        if(saved)return saved;
        if(copies.size>=256)throw new Error('测试工具依赖过多');
        const target=path.join(dest,'.runner',String(copies.size),'node_modules',name);
        copies.set(actual,target);
        const pkg=json(path.join(actual,'package.json'));
        if(pkg.name!==name)throw new Error('测试工具身份不符');
        fs.cpSync(actual,target,{recursive:true,mode:fs.constants.COPYFILE_FICLONE,filter(file){
          if(file!==actual&&skipSnapshotEntry(path.basename(file)))return false;
          const stat=fs.lstatSync(file);
          if(stat.isDirectory())return true;
          if(!stat.isFile())return false;
          bytes+=stat.size;
          if(bytes>160*1024*1024)throw new Error('测试工具超过复制额度');
          identity.update(JSON.stringify([name,pkg.version,path.relative(actual,file),stat.size])).update(fs.readFileSync(file));
          return true;
        }});
        const peers=Object.keys(pkg.peerDependencies??{}).filter(n=>['vite','vitest','typescript'].includes(n));
        for(const child of [...new Set([...Object.keys({...pkg.dependencies,...pkg.optionalDependencies}),...peers])].sort()){
          const resolved=copy(child,actual);
          if(!resolved&&!pkg.optionalDependencies?.[child]&&!peers.includes(child))throw new Error('本机测试工具依赖不完整');
          if(resolved)link(resolved,path.join(target,'node_modules',child));
        }
        return target;
      }
      base=path.dirname(base);
    }
  }
  function link(target:string,name:string){
    fs.mkdirSync(path.dirname(name),{recursive:true});
    fs.symlinkSync(path.relative(path.dirname(name),target),name);
  }
  const pkg=copy(moduleName,source);
  if(!pkg)throw new Error('找不到已批准测试工具');
  const info=json(path.join(pkg,'package.json'));
  const entry=path.resolve(pkg,info.bin[tool]);
  if(!under(pkg,entry)||!fs.statSync(entry).isFile())throw new Error('本地测试工具入口无效');
  link(pkg,path.join(dest,moduleName));
  link(entry,path.join(dest,'.bin',tool));
  return moduleName+'@'+info.version+' '+identity.digest('hex');
}

function lockedResources(dir:string) {
  if(!safePath(dir,'package-lock.json')||!fs.existsSync(path.join(dir,'package-lock.json')))return false;
  const lock=json(path.join(dir,'package-lock.json'));
  const entries=Object.entries(lock.packages??{}).filter(([name])=>name);
  if(!entries.length)return false;
  return entries.every(([name,entry])=>{
    if(!name.startsWith('node_modules/')||name.includes('..'))return false;
    const record=entry as {resolved?:string;integrity?:string};
    if(!record.resolved?.startsWith('file:')||!record.integrity?.startsWith('sha512-'))return false;
    const file=record.resolved.slice(5);
    return file.endsWith('.tgz')&&safePath(dir,file)&&fs.statSync(path.join(dir,file)).isFile()&&
      record.integrity==='sha512-'+createHash('sha512').update(fs.readFileSync(path.join(dir,file))).digest('base64');
  });
}

export async function prepareCommand(command:string,dir:string,ctx:ToolExecutionContext) {
  if(!ctx.cleanPackage||ctx.isolatedCommand)return {};
  if(process.platform!=='darwin')return {error:'本机没有可用的隔离命令环境'};
  try {
    if(lockedResources(dir)){
      const policy=evaluateCommandPolicy(localInstall,ctx.activeTier,ctx.rules,ctx.taskApprovedResources);
      if(policy.verdict!=='allow')return {error:'交付包离线安装尚未获准'};
      const setup=await executeWorkspaceCommand(localInstall,dir,ctx.vault,20000,ctx.signal,true);
      ctx.signal.throwIfAborted();
      if(setup.exitCode!==0)return {error:'锁定依赖离线安装失败 '+setup.lines.slice(0,5).join('\n')};
      return {install:localInstall};
    }
    const runner=/^vitest run(?: |$)/.test(command)?'vitest':/^tsc --noEmit(?: |$)/.test(command)?'tsc':undefined;
    if(runner)return {install:stageRunner(ctx.originWorkspacePath??ctx.workspacePath,dir,runner)};
    return {};
  }catch{
    ctx.signal.throwIfAborted();
    return {error:'无法核对本地依赖、锁文件或独立测试工具'};
  }
}
