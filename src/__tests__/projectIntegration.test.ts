// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {Snapshots} from '../../server/snapshots';
import {refineBuild,readFindings} from '../../server/projectIntegration';
import type {Candidate} from '../../server/tournament';

const close:(()=>void)[]=[];
afterEach(()=>{for(const fn of close.splice(0))fn();});
const read=(c:Candidate)=>fs.readFileSync(path.join(c.dir,'app.js'),'utf8');
function fixture(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'integrate-'));
  const pool=new Snapshots(root);
  close.push(()=>{pool.close();fs.rmSync(root,{force:true,recursive:true});});
  const initial={dir:pool.fork(),authors:['writer'],authorIds:['model'],operations:['app.js']};
  fs.writeFileSync(path.join(initial.dir,'app.js'),'v0');
  fs.writeFileSync(path.join(initial.dir,'helper.js'),'constant');
  const inspected:string[]=[];
  const options={
    pool,initial,files:['app.js','helper.js'],rounds:4,
    ready:async()=>{},admit:()=>true,
    observe:async(c:Candidate)=>{
      inspected.push(read(c));
      return {failures:read(c)==='v0'?1:0,feedback:read(c)==='v0'?'call mismatch':'',blocking:0};
    },
    edit:async(dir:string,feedback:string,i:number)=>{
      fs.writeFileSync(path.join(dir,'app.js'),'v'+i);
      return {dir,authors:['integrator'],authorIds:['other'],operations:[feedback]};
    },
  };
  return {options,pool,inspected,initial};
}

it('repairs a complete merged tree and retests the changed revision without touching a passing sibling',async()=>{
  const {options,inspected,initial}=fixture();
  const result=await refineBuild(options);
  expect(inspected).toEqual(['v0','v1']);
  expect(read(initial)).toBe('v0');
  expect(read(result)).toBe('v1');
  expect(fs.readFileSync(path.join(result.dir,'helper.js'),'utf8')).toBe('constant');
  expect(result.authors).toEqual(['writer','integrator']);
  expect(result.authorIds).toEqual(['model','other']);
  expect(result.operations).toEqual(['app.js','call mismatch']);
});

it('keeps the last working revision if a refinement breaks the build',async()=>{
  const {options}=fixture();
  const result=await refineBuild({...options,rounds:1,observe:async c=>({
    failures:read(c)==='v1'?1:0,blocking:0,feedback:'polish'
  })});
  expect(read(result)).toBe('v0');
});

it('retains the verified version on a cycle and does not do unpaid work after a budget stop',async()=>{
  const {options,inspected}=fixture();
  const result=await refineBuild({...options,edit:async dir=>({dir,authors:[]})});
  expect(read(result)).toBe('v0');
  expect(inspected).toEqual(['v0']);
  await refineBuild({...options,admit:()=>false});
  expect(inspected).toEqual(['v0']);
});

it('rejects scope changes including deleted files, even in a repair',async()=>{
  for(const file of ['app.js','other.js']){
    const {options}=fixture();
    await expect(refineBuild({...options,edit:async dir=>{
      const target=path.join(dir,file);
      if(file==='app.js')fs.unlinkSync(target);else fs.writeFileSync(target,'stray');
      return {dir,authors:[]};
    }})).rejects.toThrow(/范围|删除/);
  }
});

it('uses only concrete, scoped review findings as advice, never as a release verdict',()=>{
  const issue={files:['app.js'],level:'blocking',evidence:'start() calls missing init()',action:'call boot()',test:'reload'};
  expect(readFindings(JSON.stringify({issues:[issue,{...issue,files:['elsewhere']},'passed',{...issue,level:'ok'}]}),['app.js'])).toEqual([issue]);
  expect(readFindings('{"score":100}',[])).toEqual([]);
});

it('keeps a reviewed clean version over an uninspected edit with identical automatic results',async()=>{
  const {options}=fixture();
  const checked=await refineBuild({...options,rounds:1,observe:async c=>({
    failures:0,blocking:0,reviewed:read(c)==='v0',feedback:'review'
  })});
  expect(read(checked)).toBe('v0');
  const fixed=await refineBuild({...options,rounds:1,observe:async c=>({
    failures:read(c)==='v0'?1:0,blocking:0,reviewed:read(c)==='v0',feedback:'repair'
  })});
  expect(read(fixed)).toBe('v1');
});
it('reserves enough time for independent verification and factors in observed command and model latency',async()=>{
  const {developmentTime}=await import('../../server/projectIntegration');
  const t=developmentTime(3600000,true,{check:71000,inspect:220000,edit:170000});
  expect(t.edit).toBeGreaterThanOrEqual(71000*2+220000+170000);
  expect(t.check).toBeGreaterThanOrEqual(71000*2+220000);
  expect(t.inspect).toBeGreaterThanOrEqual(71000+2*220000);
  expect(t.walk).toBeGreaterThanOrEqual(t.inspect);
  expect(developmentTime(3600000,false,{}).check).toBeLessThan(t.check);
  expect(developmentTime(60000,false,{}).edit).toBeGreaterThan(60000);
});
