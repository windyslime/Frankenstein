// Requires the original local snapshot. Refuse a missing or substituted tree.
// No stale user worktree, settings database, credentials or paid adapter.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../../',import.meta.url));
const snapshot='11098758d957d9d342effc029c42209c77eddb0c';
const git=args=>execFileSync('git',args,{cwd:root,maxBuffer:50_000_000,env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:''}});
if(process.platform!=='darwin'||process.argv.length!==2)throw Error('Use node scripts/evaluation/compareSnapshots.mjs on macOS');
assert.equal(String(git(['cat-file','-t',snapshot])).trim(),'tree');
const staging=path.join(root,'.release-work');
fs.mkdirSync(staging,{recursive:true});
const harness=['offlineHost.ts','revisionControl.ts','loopTask.ts','integrity.ts','paired/development.ts','paired/statistics.ts','paired/registration.ts']
  .map(name=>'scripts/evaluation/'+name);
function hash(base,files){
  const h=createHash('sha256');
  for(const name of files){
    const body=fs.readFileSync(path.join(base,name));
    h.update(JSON.stringify([name,body.length])).update(body);
  }
  return h.digest('hex');
}
function run(before) {
  const base=fs.mkdtempSync(path.join(staging,'revision-pair-'));
  try{
    const source=['src','server','tsconfig.json','package.json'];
    if(before){
      const tar=git(['archive','--format=tar',snapshot,'--',...source]);
      execFileSync('tar',['-xf','-','-C',base],{input:tar});
    }else for(const name of source)fs.cpSync(path.join(root,name),path.join(base,name),{recursive:true,
      filter:f=>!['node_modules','.DS_Store','__tests__'].includes(path.basename(f))});
    for(const name of harness){
      fs.mkdirSync(path.dirname(path.join(base,name)),{recursive:true});
      fs.copyFileSync(path.join(root,name),path.join(base,name));
    }
    const code=fs.readdirSync(base,{recursive:true}).filter(name=>
      /^(src|server)\//.test(name)&&!name.includes('__tests__/')&&fs.statSync(path.join(base,name)).isFile()).sort();
    const home=fs.mkdtempSync(path.join(base,'home-'));
    const output=execFileSync(process.execPath,['--import','tsx','scripts/evaluation/revisionControl.ts'],{
      timeout:90000,cwd:base,encoding:'utf8',env:{HOME:home,LANG:'en_US.UTF-8',TZ:'UTC',TMPDIR:os.tmpdir(),
        PATH:[path.dirname(process.execPath),'/usr/bin','/bin','/usr/sbin','/sbin'].join(':')}});
    const report=JSON.parse(output);
    return {arm:before?'opening-snapshot':'working',snapshot:before?snapshot:undefined,source:hash(base,code),
      harness:hash(base,harness),...report};
  }finally{fs.rmSync(base,{recursive:true,force:true})}
}
const first=run(true),second=run(false);
for(const [a,b] of [[first.harness,second.harness],[first.output.scenario,second.output.scenario],
    [first.record.request,second.record.request],[first.record.base,second.record.base]])assert.equal(a,b);
for(const row of [first,second])console.log(JSON.stringify(row));
