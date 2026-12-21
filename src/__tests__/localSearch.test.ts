// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { executeAgentTool, type ToolExecutionContext } from '../../server/tools';
import { readLocalInput } from '../../server/localInputs';
import type { TaskRun } from '../../server/taskRun';
import type { AgentRuntime } from '../../server/agentRuntime';
import type { SecretVault } from '../../server/keychain';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';

const dirs:string[]=[];
afterEach(()=>dirs.splice(0).forEach(dir=>fs.rmSync(dir,{recursive:true,force:true})));
function searcher(){
  const workspacePath=fs.mkdtempSync(path.join(os.tmpdir(),'frank-lookup-'));
  dirs.push(workspacePath);
  fs.mkdirSync(path.join(workspacePath,'src'));
  fs.writeFileSync(path.join(workspacePath,'src/main.ts'),'word\n'+'x'.repeat(350)+' const render=true; comment\n');
  fs.writeFileSync(path.join(workspacePath,'src/other.ts'),'render();\n');
  fs.writeFileSync(path.join(workspacePath,'data.bin'),Buffer.from([0,1]));
  fs.writeFileSync(path.join(workspacePath,'.env'),'render');
  const context:ToolExecutionContext={workspacePath,mode:'frankenstein',roleTitle:'本地定位',modelName:'本地引擎',activeTier:'turbo',
    rules:INITIAL_POLICY_RULES,taskApprovedResources:new Set(),vault:{redact:(s:string)=>s.replaceAll('comment','removed')} as SecretVault,
    signal:new AbortController().signal,touchedFiles:new Set(),requestPermission:async()=>false};
  return Object.assign(
    (target:string,pattern='render',options:Record<string,number>={})=>
      executeAgentTool({id:'search',name:'search_files',arguments:{path:target,pattern,...options}},context),{
    local:(file:string,limit:number|{referenceTokens:number},checkpoint=async()=>{})=>{
      const runtime={vault:context.vault} as AgentRuntime;
      const run={task:{mode:context.mode,runtime:{workspace:workspacePath,tier:context.activeTier}},
        rules:context.rules,controller:new AbortController(),checkpoint} as unknown as TaskRun;
      return readLocalInput(runtime,run,file,undefined,undefined,limit);
    },
    write:(name:string,data:string)=>fs.writeFileSync(path.join(workspacePath,name),data),
    read:(file:string,params:Partial<Record<'startLine'|'endLine'|'startColumn',number>>={})=>
      executeAgentTool({id:'read',name:'read_file',arguments:{path:file,...params}},context),
  });
}
it('finds an exact file with line numbers and surrounding text even on long lines',async()=>{
  const search=searcher();
  const single=await search('src/main.ts');
  expect(single.status).toBe('done');
  expect(single.outputForModel).toMatch(/src\/main\.ts:2: .*render=true; removed/);
  expect(single.outputForModel).not.toContain('other.ts');
  const directory=await search('src');
  expect(directory.outputForModel).toContain('src/other.ts:1: render');
  expect(directory.outputForModel).toContain('src/main.ts:2:');
  expect((await search('.','const\\s+RENDER')).detail).toContain('1');
});
it('distinguishes missing or skipped inputs from a genuine empty result',async()=>{
  const search=searcher();
  expect((await search('gone.ts')).status).toBe('error');
  expect((await search('data.bin')).status).toBe('error');
  expect((await search('.env')).status).toBe('blocked');
  expect((await search('src/main.ts','absent')).status).toBe('done');
  expect((await search('src/main.ts','absent')).detail).toContain('0');
});

it('reads up to 2000 lines and reports real progress and invalid ranges',async()=>{
  const lab=searcher();
  lab.write('many.txt',Array.from({length:2003},(_,i)=>'val'+i).join('\n'));
  const a=await lab.read('many.txt');
  expect(a.outputForModel).toContain('2000: val1999');
  expect(a.outputForModel).not.toContain('2001: val2000');
  expect(a.outputForModel).toContain('startLine=2001');
  expect(a.textRead?.complete).toBe(false);
  const b=await lab.read('many.txt',{startLine:2001});
  expect(b.outputForModel).toContain('2003: val2002');
  expect(b.textRead?.complete).toBe(false);
  for(const args of [{startLine:2004},{startLine:40,endLine:5},{startLine:9,startColumn:300}]){
    const o=await lab.read('many.txt',args);
    expect(o.status).toBe('error');
    expect(o.textRead).toBeUndefined();
    expect(o.outputForModel).toContain('2003');
  }
  lab.write('many.txt',Array(1902).fill('short').join('\n'));
  expect((await lab.read('many.txt')).textRead?.complete).toBe(true);
});

it('observes a 50 KiB UTF-8 page across a single long line and redacts before slicing',async()=>{
  const lab=searcher();
  const long='🎛'.repeat(12804)+'comment';
  lab.write('bundle.ts',long+'\nlast');
  const a=await lab.read('bundle.ts');
  const line=a.outputForModel.split('\n').find(x=>x.startsWith('1: '))!;
  expect(Buffer.byteLength(line)).toBeLessThanOrEqual(51200);
  expect(Buffer.byteLength(line)).toBeGreaterThan(51190);
  expect(a.textRead?.complete).toBe(false);
  expect(a.outputForModel).not.toMatch(/�|last/);
  expect(a.outputForModel).toContain('startLine=1');
  const startColumn=Number(a.outputForModel.match(/startColumn=(\d+)/)?.[1]);
  expect(startColumn).toBe([...line.slice(3)].length+1);
  const b=await lab.read('bundle.ts',{startLine:1,startColumn});
  expect(b.outputForModel).toContain('2: last');
  expect(b.textRead?.complete).toBe(false);
  expect(line.slice(3)+b.outputForModel.split('\n').find(x=>x.startsWith('1: '))!.slice(3)).toBe(long.replace('comment','removed'));
  lab.write('bundle.ts','a'.repeat(51194)+'comment');
  const masked=await lab.read('bundle.ts');
  expect(masked.outputForModel).not.toContain('com');
});

it('reports the last actual line at the byte limit and never skips the next line',async()=>{
  const lab=searcher();
  lab.write('multi.txt','一'.repeat(16500)+'\n'+'二'.repeat(800)+'\n结尾');
  const a=await lab.read('multi.txt');
  expect(a.detail).toBe('1-1 / 3 行');
  expect(a.outputForModel).toContain('startLine=2');
  expect(a.outputForModel).not.toContain('二');
  const b=await lab.read('multi.txt',{startLine:2});
  expect(b.outputForModel).toContain('3: 结尾');
});

it('paginates after 100 matches and respects UTF-8 output bounds as well as search context',async()=>{
  const lab=searcher();
  lab.write('matches.txt',Array.from({length:113},(_,i)=>'entry '+i+' '+'.'.repeat(275)+'end').join('\n'));
  const a=await lab('matches.txt','entry');
  expect(a.detail).toContain('100');
  expect(a.outputForModel).toContain('matches.txt:100: entry 99');
  expect(a.outputForModel).not.toContain('matches.txt:101:');
  expect(a.outputForModel).toContain('end');
  expect(a.outputForModel).toContain('offset=100');
  expect((await lab('matches.txt','entry',{offset:100})).detail).toContain('13');
  expect((await lab('matches.txt','entry',{limit:111})).detail).toContain('111');
  lab.write('matches.txt',Array(101).fill('文'.repeat(450)).join('\n'));
  const c=await lab('matches.txt','文');
  const index=Number(c.outputForModel.match(/offset=(\d+)/)?.[1]);
  expect(index).toBeGreaterThan(30);
  expect(index).toBeLessThan(40);
  const next=await lab('matches.txt','文',{offset:index});
  expect(next.outputForModel.startsWith('matches.txt:'+(index+1)+':')).toBe(true);
});

it('merges only whole lines of the current redacted version when reporting read progress',async()=>{
  const {trackReads}=await import('../../server/projectProgress');
  const progress=trackReads(), lab=searcher();
  lab.write('a.txt','one\ntwo\nthree\nfour');
  const initial=await lab.read('a.txt',{startLine:2,endLine:3});
  expect(progress(initial)).toBe('');
  const repeat=progress(await lab.read('a.txt',{startLine:2,endLine:2}));
  expect(repeat).toContain('2–3');
  expect(repeat).toContain('重复');
  expect(progress(await lab.read('a.txt',{endLine:2}))).toContain('1–3');
  const done=await lab.read('a.txt',{startLine:4});
  expect(progress(done)).toContain('1–4');
  // A combined coverage hint never promotes a partial read into proof.
  expect(done.textRead?.complete).toBe(false);
  expect(progress(await lab.read('none.txt'))).toBe('');
  lab.write('a.txt','one\ntwo\nthree\nzero');
  expect(progress(await lab.read('a.txt',{startLine:4}))).toBe('');
  expect(progress(await lab.read('a.txt',{endLine:1}))).toContain('1、4');
});
it('does not count fragments of a long line as covered, or reveal a file digest to the model',async()=>{
  const {trackReads}=await import('../../server/projectProgress');
  const progress=trackReads(),lab=searcher();
  lab.write('bundle.js','x'.repeat(53000)+'\ntail');
  const head=await lab.read('bundle.js');
  expect(progress(head)).toBe('');
  const tail=await lab.read('bundle.js',{startColumn:51198});
  const status=progress(tail);
  expect(status).not.toContain('1–2');
  expect(tail.outputForModel+status).not.toMatch(/[a-f\d]{64}/);
  expect(progress(await lab.read('bundle.js',{startLine:2}))).toContain('重复');
});
it('keeps a stable dispatch-time hint across resume, and omits it for untimed tasks',async()=>{
  const {assignmentTime}=await import('../../server/projectProgress');
  const data=new Map<string,unknown>();
  const store={get:<T>(r:string,k:string)=>data.get(r+k) as T|undefined,put:(r:string,k:string,v:unknown)=>{data.set(r+k,v)}};
  const first=assignmentTime(store,'a','one',723456);
  expect(first).toContain('12');
  expect(assignmentTime(store,'a','one',61234)).toEqual(first);
  expect(assignmentTime(store,'b','one',123456)).not.toEqual(first);
  expect(assignmentTime(store,'a','two',Infinity)).toBe('');
});

it('reports elapsed minutes to long tool loops only once and reuses both quiet and visible turns on replay',async()=>{
  const {assignmentTime,turnTime}=await import('../../server/projectProgress');
  const data=new Map<string,unknown>();
  const store={get:<T>(r:string,k:string)=>data.get(r+k) as T|undefined,put:(r:string,k:string,v:unknown)=>{data.set(r+k,v)}};
  assignmentTime(store,'a','exec',723456);
  expect(turnTime(store,'a','exec',1,722000)).toBe('');
  const one=turnTime(store,'a','exec',2,650000);
  expect(one).toContain('10 分钟');
  expect(turnTime(store,'a','exec',3,646789)).toBe('');
  expect(turnTime(store,'a','exec',1,12000)).toBe('');
  expect(turnTime(store,'a','exec',2,4000)).toBe(one);
  expect(turnTime(store,'a','exec',3,4000)).toBe('');
  expect(turnTime(store,'a','exec',4,32000)).toContain('不足一分钟');
  expect(turnTime(store,'a','exec',5,3200)).toBe('');
  expect(turnTime(store,'a','exec',6,Infinity)).toBe('');
  // Older and untimed runs have no per-turn clock. Do not mutate their replay prompts.
  data.set('bprogress/time/exec',15);
  const n=data.size;
  expect(turnTime(store,'b','exec',1,410000)).toBe('');
  expect(turnTime(store,'b','other',1,410000)).toBe('');
  expect(data.size).toBe(n);
});

it('joins only authorized, redacted pages with exact Unicode boundaries and one set of line numbers',async()=>{
  const lab=searcher();
  const source=['start','🚲'.repeat(12797)+'comment'+'街道'.repeat(16500),'comment',''];
  lab.write('region.md',source.join('\n'));
  const reference=await lab.local('region.md',{referenceTokens:100000});
  const expected=source.map((s,i)=>(i+1)+': '+s.replaceAll('comment','removed')).join('\n');
  expect(reference?.text.endsWith('\n'+expected)).toBe(true);
  expect(reference?.text.includes('comment')).toBe(false);
  expect(reference?.tool.detail).toContain('页');
  expect(await lab.local('region.md',51200)).toBeUndefined();
  expect(await lab.local('region.md',{referenceTokens:55000})).toBeUndefined();
  expect(await lab.local('data.bin',{referenceTokens:100000})).toBeUndefined();
  expect(await lab.local('.env',{referenceTokens:100000})).toBeUndefined();
});
it('aborts a reference on a same-size substitution between permitted pages',async()=>{
  const lab=searcher();
  const source='a\n'.repeat(2000);
  lab.write('ref.txt',source+'b');
  let checks=0;
  const reference=await lab.local('ref.txt',{referenceTokens:20000},async()=>{
    if(++checks===2)lab.write('ref.txt',source+'c');
  });
  expect(checks).toBe(2);
  expect(reference).toBeUndefined();
});
