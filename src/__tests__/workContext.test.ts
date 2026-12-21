// @vitest-environment node
import {beforeEach,afterEach,it,expect} from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {FrankensteinDatabase} from '../../server/db';
import type {ChatMessage} from '../../server/adapters';
import {newBoard} from '../../server/lifecycle';
import {workspaceRevision} from '../../server/snapshots';
import {INITIAL_TASKS} from './initialTasks';
import {INITIAL_MODELS} from './models';
import {WorkContext} from '../../server/workContext';
import {projectFacts} from '../../server/projectFacts';
import {estimateRequest} from '../../server/context';
import type {TaskRecord} from '../types/domain';

let root:string,ws:string,db:FrankensteinDatabase,task:TaskRecord;
const write=(file:string,data:string)=>fs.writeFileSync(path.join(ws,file),data);
const git=(...args:string[])=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',...args],{cwd:ws,stdio:'ignore'});
const model={...INITIAL_MODELS[0],maxContextTokens:10000,effectiveContextTokens:10000};
const session=(id='build',scope?:string[])=>new WorkContext(db.runs,task,id,ws,scope,[],v=>v.replaceAll('SENSITIVE','***'));
const query=(ctx:WorkContext,kind:string,q='',extra:Record<string,unknown>={})=>{
  const output=ctx.query({kind,q,...extra});
  expect(output.status,output.detail).toBe('done');
  return JSON.parse(output.outputForModel);
};
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'contexts-'));
  ws=path.join(root,'workspace');
  fs.mkdirSync(ws);
  write('calc.js','export const toCents = n => n * 100;');
  for(const f of ['editor','report','import'])write(f+'.js',"import {toCents} from './calc.js';\ntoCents(1.001);");
  write('guide.md','parsing\n'.repeat(24000)+'金额需要按分四舍五入。SENSITIVE');
  write('.env','SENSITIVE toCents');
  fs.symlinkSync('calc.js',path.join(ws,'sym.js'));
  git('init','-q');
  git('add','calc.js');
  git('-c','user.name=Local','-c','user.email=local@example.invalid','commit','-qm','base');
  write('calc.js','export const toCents = n => Math.round(n * 100);');
  db=new FrankensteinDatabase(path.join(root,'db'),ws);
  task={...structuredClone(INITIAL_TASKS[0]),id:'t',workspacePath:ws,ledger:[],stream:[]};
  task.runtime=newBoard(task,'按 guide.md 处理金额',ws,workspaceRevision(ws));
  task.runtime.tier='auto';
});
afterEach(()=>{db.close();fs.rmSync(root,{recursive:true,force:true})});

it('finds long documentation, exact callers, resolved imports and path-scoped Git history without following links',()=>{
  const ctx=session();
  expect(query(ctx,'references','toCents').rows.map((r:{file:string})=>r.file)).toEqual(['editor.js','import.js','report.js']);
  expect(query(ctx,'definitions','toCents').rows).toEqual([expect.objectContaining({file:'calc.js',line:1})]);
  expect(query(ctx,'imports','calc.js').rows).toHaveLength(3);
  const page=query(ctx,'docs','四舍五入');
  expect(page.rows[0]).toMatchObject({line:24001,file:'guide.md'});
  expect(JSON.stringify(page)).not.toContain('SENSITIVE');
  expect(query(ctx,'diff','calc.js').rows.join(' ')).toContain('Math.round');
  expect(query(ctx,'git','calc.js').rows).toHaveLength(1);
  const limited=session('narrow',['editor.js']);
  expect(query(limited,'references','toCents').rows).toHaveLength(1);
  expect(query(limited,'docs','四舍五入').rows).toEqual([]);
  for(const file of ['calc.js','../db','sym.js','.env'])
    expect(limited.query({kind:'diff',q:file}).status).toBe('blocked');
  write('report.js','export const report = 42');
  expect(query(ctx,'references','toCents').rows).toHaveLength(2);
});

it('compacts only complete tool exchanges, supports recovery and private scoped history, and keeps latest failures',()=>{
  const ctx=session();
  const messages:ChatMessage[]=[{role:'system',content:'do not edit reports'},{role:'user',content:task.runtime!.originalRequest}];
  for(let i=0;i<13;i++){
    messages.push({role:'assistant',content:'',reasoning:'NEVER-STORE',contextTokens:9000,
      toolCalls:[{id:'t'+i,name:'read_file',arguments:{path:'calc.js'}}]},
      {role:'tool',toolCallId:'t'+i,name:'read_file',content:'PAYLOAD'+i+' SENSITIVE '+'abc'.repeat(3200)});
  }
  messages.push({role:'assistant',content:'',toolCalls:[{id:'end',name:'run_check',arguments:{command:'node --test'}}]},
    {role:'tool',toolCallId:'end',name:'run_check',content:'TypeError at editor.js:9'});
  const compact=ctx.fit(messages,model,[],14);
  expect(estimateRequest(compact,[])).toBeLessThan(9500);
  expect(compact.slice(0,2)).toEqual(messages.slice(0,2));
  expect(compact.at(-1)?.content).toContain('editor.js:9');
  const text=JSON.stringify(compact);
  expect(text).not.toContain('NEVER-STORE');
  for(const entry of compact)if(entry.role==='tool')expect(compact.some(m=>m.role==='assistant'&&m.toolCalls?.some(c=>c.id===entry.toolCallId))).toBe(true);
  const reopened=session();
  expect(reopened.fit(messages,model,[],14)).toEqual(compact);
  const archive=JSON.stringify(query(reopened,'history','PAYLOAD0'));
  expect(archive).toContain('PAYLOAD0');
  expect(archive).not.toMatch(/NEVER-STORE|SENSITIVE/);
  expect(query(session('competitor'),'history','PAYLOAD0').rows).toEqual([]);
  expect(task.runtime?.compactions).toHaveLength(1);
  expect(()=>reopened.fit([...messages,{role:'user',content:'different'}],model,[],14)).toThrow(/上下文/);
});

it('filters scoped facts after supersession and keeps observations and hypotheses separate from decisions',()=>{
  const b=task.runtime!;
  const record={key:'contract/store',owner:'store',kind:'decision' as const,scope:['store','view'],requirement:b.requirementVersion,
    value:'rows',revision:'rev',source:'plan',version:1};
  b.team={tasks:[],facts:[record,{...record,value:'entries',version:2,replaces:1,source:'approved'},
    {...record,key:'diagnosis',kind:'hypothesis',value:'rounding',scope:['store']}],
    messages:[],requirement:b.requirementVersion,wave:1,rejected:[]};
  const current=projectFacts(task,'view');
  expect(current.some(f=>f.value==='rows'||f.value==='rounding')).toBe(false);
  expect(current).toContainEqual(expect.objectContaining({value:'entries',kind:'decision',replaces:1}));
  expect(projectFacts(task,'store')).toContainEqual(expect.objectContaining({value:'rounding',kind:'hypothesis'}));
  expect(projectFacts(task,'store')).toContainEqual(expect.objectContaining({value:b.originalRequest,source:'user',kind:'decision'}));
  b.requirementVersion++;
  expect(projectFacts(task,'store').some(f=>f.key==='contract/store')).toBe(false);
});

it('uses the immutable local baseline for a new project with no Git and reports an absent peer file without denying access',()=>{
  fs.rmSync(path.join(ws,'.git'),{recursive:true,force:true});
  const copy=path.join(root,'work');fs.mkdirSync(copy);
  fs.writeFileSync(path.join(copy,'draft.mjs'),'export const draft=1;');
  const ctx=new WorkContext(db.runs,task,'new',copy,['draft.mjs','peer.mjs','calc.js'],[],v=>v);
  expect(query(ctx,'diff','draft.mjs').rows.join('')).toContain('export const draft');
  expect(query(ctx,'diff','peer.mjs').rows.join('')).toContain('未合入');
  expect(query(ctx,'git','draft.mjs').rows.join('')).toContain('没有 Git');
  expect(ctx.query({kind:'diff',q:'../oops'}).status).toBe('blocked');
  expect(ctx.query({kind:'diff',q:'report.js'}).status).toBe('blocked');
});

it.runIf(process.platform==='darwin')('uses a packaged read-only MCP server and releases only field shape within this seat',async()=>{
  const {extensionTool}=await import('../../server/extensions');
  write('events.json',JSON.stringify([{added:1,id:'SENSITIVE'},{id:2,sku:{name:'HIDE_VALUE'}}]));
  const ctx=session('mcp',['events.json']);
  const inspect=(file:string,extra:Record<string,unknown>={})=>extensionTool('mcp_schema',{path:file,...extra},ctx,AbortSignal.timeout(4000));
  const output=await inspect('events.json');
  expect(output.status,output.detail).toBe('done');
  const rows=JSON.parse(output.outputForModel);
  expect(rows).toMatchObject({protocol:'2025-06-18',count:2,complete:true});
  expect(rows.fields).toContainEqual({pointer:'/id',types:['number','string'],present:2});
  expect(rows.fields).toContainEqual({pointer:'/added',types:['number'],present:1});
  expect(rows.fields).toContainEqual({pointer:'/sku/name',types:['string'],present:1});
  expect(JSON.stringify(output)).not.toMatch(/SENSITIVE|HIDE_VALUE/);
  write('outside.json','{"secret":1}');
  fs.symlinkSync('events.json',path.join(ws,'events-link.json'));
  for(const target of ['outside.json','events-link.json','../events.json','guide.md','.env'])
    expect((await inspect(target)).status).toBe('blocked');
  expect((await inspect('events.json',{server:'external'})).status).toBe('blocked');
  write('events.json','[invalid');
  expect((await inspect('events.json')).status).toBe('error');
  const abort=new AbortController();abort.abort();
  await expect(extensionTool('mcp_schema',{path:'events.json'},ctx,abort.signal)).rejects.toMatchObject({name:'AbortError'});
},15000);

it('loads only reviewed project skills with an immutable release digest',async()=>{
  const {extensionTool,extensionTools}=await import('../../server/extensions');
  write('SKILL.md','outside scope');
  const skill=(name:string)=>extensionTool('skill_read',{name},session(),new AbortController().signal);
  expect(extensionTools(false).map(d=>d.name)).toEqual(['skill_read']);
  const text=await skill('trace-contract');
  expect(text.status).toBe('done');
  expect(text.outputForModel).toContain('project_query');
  expect(text.outputForModel).not.toContain('outside scope');
  expect(text.detail).toMatch(/[a-f0-9]{12}/);
  for(const name of ['../SKILL.md','unregistered','constructor'])expect((await skill(name)).status).toBe('blocked');
});

it.runIf(process.platform==='darwin')('runs a scoped debug process in a disposable tree and retrieves the middle of a long log without another launch',async()=>{
  const {SecretVault}=await import('../../server/keychain');
  const {debugCommand,previewCommand}=await import('../../server/workspaceDebug');
  write('broken.cjs',[
    "require('node:fs').writeFileSync('generated.json','{}')",
    "console.log('s'.repeat(65000))",
    "console.log('MIDDLE SENSITIVE')",
    "console.log('e'.repeat(70000))",
    "throw Error('unfinished')",
  ].join('\n'));
  const tools={workspacePath:ws,activeTier:'turbo' as const,rules:[],vault:new SecretVault(root),
    taskApprovedResources:new Set<string>(),roleTitle:'测试',modelName:'本机',mode:'frankenstein' as const,
    touchedFiles:new Set<string>(),requestPermission:async()=>false,signal:new AbortController().signal};
  const work=session();
  const run={action:'node',path:'broken.cjs'};
  const command=debugCommand(run,tools);
  expect(command).toBe('node --trace-uncaught broken.cjs');
  for(const args of [{...run,path:'../broken.cjs'},{...run,path:'sym.js'},{...run,path:'--inspect.cjs'},
    {...run,path:';echo.cjs'},{...run,command:'echo'},{action:'npm'}])
    expect(debugCommand(args,tools)).toBeUndefined();
  expect(debugCommand(run,{...tools,activeTier:'review'})).toBeUndefined();
  const result=await previewCommand(command!,tools,work,'task-rev',[]);
  expect(result.status).toBe('error');
  expect(result.outputForModel).toContain('broken.cjs:5');
  const id=/read_log id=([0-9a-f]{64})/.exec(result.outputForModel)?.[1];
  expect(id).toBeTruthy();
  expect(fs.existsSync(path.join(ws,'generated.json'))).toBe(false);
  fs.unlinkSync(path.join(ws,'broken.cjs'));
  const mid=session().readLog({id,startLine:2});
  expect(mid.status).toBe('done');
  expect(mid.outputForModel).toContain('MIDDLE ***');
  expect(mid.outputForModel).not.toContain('SENSITIVE');
  expect(session('other').readLog({id}).status).toBe('blocked');
  expect(work.readLog({id,startLine:-1}).status).toBe('blocked');
  expect(work.readLog({id,startLine:1}).outputForModel).toContain('startColumn=');
});

it('withdraws superseded decisions and old mail even below the window limit, preserving newly arrived mail across restarts',()=>{
  const ctx=session();
  const board=task.runtime!;
  const f={key:'contract/lines',value:'v1_obsolete_units',kind:'decision' as const,version:1,
    requirement:board.requirementVersion,scope:['*'],source:'plan',revision:'r',owner:'lines'};
  board.team={facts:[f],tasks:[],rejected:[],messages:[],wave:1,requirement:f.requirement};
  const old=ctx.query({kind:'decisions',q:'contract/'}).outputForModel;
  board.team.facts.push({...f,value:'v2_in_cents',version:2,replaces:1});
  const turns:ChatMessage[]=[{role:'system',content:'no network'},{role:'user',content:'原话\nv2_in_cents'},
    {role:'user',content:'earlier mail '+f.value},
    {role:'assistant',content:f.value,toolCalls:[{id:'dec',name:'project_query',arguments:{kind:'decisions',q:''}}]},
    {role:'tool',toolCallId:'dec',name:'project_query',content:old},
    {role:'assistant',content:'',toolCalls:[{id:'check',name:'run_check',arguments:{command:'node --test'}}]},
    {role:'tool',toolCallId:'check',name:'run_check',content:'TypeError at parse.js:4'},
    {role:'user',content:'arrived after correction'}];
  expect(ctx.fit(turns,model,[],1)).toBe(turns);
  const corrected=ctx.fit(turns,model,[],2,7);
  expect(JSON.stringify(corrected)).not.toContain(f.value);
  expect(corrected.slice(0,2)).toEqual(turns.slice(0,2));
  expect(corrected.at(-1)).toEqual(turns.at(-1));
  expect(JSON.stringify(corrected)).toContain('parse.js:4');
  db.close();db=new FrankensteinDatabase(path.join(root,'db'),ws);
  expect(session().fit(turns,model,[],2,7)).toEqual(corrected);
  expect(query(session(),'history',f.value).rows).toEqual([]);
  expect(query(session(),'logs','parse.js:4').rows).toHaveLength(1);
  expect(task.runtime!.compactions).toHaveLength(1);
});

it('retains log matches straddling pages through 128 turns, repeated compaction and four database reopenings',()=>{
  let ctx=session();
  let turns:ChatMessage[]=[{role:'system',content:'constraints'},{role:'user',content:task.runtime!.originalRequest}];
  for(let n=0;n<128;n++){
    const name=['debug_run','read_log','run_check','read_file'][n%4];
    const before=turns.concat({role:'assistant',content:'',reasoning:'NEVER-STORE',
        toolCalls:[{id:'t'+n,name,arguments:{path:'parser.js'}}]},
      {role:'tool',toolCallId:'t'+n,name,content:'a'.repeat(797)+'CrossPage-'+n+'!'+'b'.repeat(3900)});
    turns=ctx.fit(before,model,[],n);
    if(n%32===31){
      db.close();db=new FrankensteinDatabase(path.join(root,'db'),ws);
      ctx=session();
      expect(ctx.fit(before,model,[],n)).toEqual(turns);
    }
  }
  expect(task.runtime!.compactions!.length).toBeGreaterThan(8);
  for(const n of [0,1,2,90]){
    const matches=query(ctx,'logs','CrossPage-'+n+'!').rows;
    expect(matches).toHaveLength(1);
    expect(matches[0].text).toContain('CrossPage-'+n+'!');
  }
  expect(query(ctx,'logs','CrossPage-3!').rows).toEqual([]);
  expect(query(ctx,'history','CrossPage-3!').rows).toHaveLength(1);
  expect(query(ctx,'history','NEVER-STORE').rows).toEqual([]);
},15000);
