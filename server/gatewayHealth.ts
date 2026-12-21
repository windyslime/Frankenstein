import fs from 'node:fs';
import path from 'node:path';

function localDay(timestamp:number){
  const d=new Date(timestamp);
  return [String(d.getFullYear()),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
}

// A failed stream can leave both rateUsage and lastStatus pointing at a
// previous successful call. Treat newer completion metadata as a veto only.
// No log text, prompt, request ID or account name leaves this function.
export function noNewerGap(dir:string,model:string,sample:number,now:number){
  const root=path.join(dir,'logs');
  const stat=fs.lstatSync(root,{throwIfNoEntry:false});
  if(!stat)return true;
  if(!stat.isDirectory())return false;
  for(const day of new Set([localDay(sample),localDay(now)])){
    const file=path.join(root,'gateway-'+day+'.log');
    const meta=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!meta)continue;
    if(!meta.isFile())return false;
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try{
      const size=fs.fstatSync(fd).size;
      const data=Buffer.alloc(Math.min(size,4*1024*1024));
      if(fs.readSync(fd,data,0,data.length,size-data.length)!==data.length)return false;
      const rows=data.toString('utf8').split('\n');
      if(size>data.length){
        rows.shift();
        const first=Date.parse((rows[0]??'').slice(0,19).replaceAll('/','-').replace(' ','T'));
        if(!Number.isFinite(first)||first>=sample)return false;
      }
      for(const row of rows){
        if(!row.includes('[请求统计]')||!row.split(/\s+/).includes('模型='+model))continue;
        const when=Date.parse(row.slice(0,19).replaceAll('/','-').replace(' ','T'));
        if(!Number.isFinite(when)||localDay(when)!==day||when>now+5000)return false;
        if(when+1000<=sample)continue;
        const fields=row.split(/\s+/);
        if(!['状态=200','完整=true','有Token=true','有积分=true'].every(f=>
          fields.includes(f)&&fields.filter(k=>k.startsWith(f.split('=')[0]+'=')).length===1))return false;
      }
    }finally{fs.closeSync(fd)}
  }
  return true;
}
