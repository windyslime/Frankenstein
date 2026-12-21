// @vitest-environment node
import { afterEach,beforeEach,expect,it } from 'vitest';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { FrankensteinDatabase } from '../../server/db';
import { TeamBoard } from '../../server/teamBoard';
import { compileGraph } from '../../server/dag';

let root:string, db:FrankensteinDatabase,peer:FrankensteinDatabase,now:number;
const version='f'.repeat(64);
const graph=()=>compileGraph(['store','view','entry'].map((name,index)=>({
  id:name,input:'add row',output:name,owner:index?'left_arm':'right_arm',files:[name+'.js'],contract:'row.total',
  dependencies:index===2?['store','view']:[],budgetCny:1,timeoutMs:2000,retries:0,acceptance:['C1']
})),root,3,['C1']);
const open=(conn=db)=>new TeamBoard(conn.runs,'r',1,1,graph(),()=>now);
const patch=(file:string,raw:string)=>[{path:file,bytes:Buffer.from(raw).toString('base64'),mode:420}];
beforeEach(()=>{
  root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-board-'));
  now=1000;
  db=new FrankensteinDatabase(path.join(root,'data'),root);
  peer=new FrankensteinDatabase(path.join(root,'data'),root);
});
afterEach(()=>{peer.close();db.close();fs.rmSync(root,{recursive:true,force:true})});

it('serializes claims across connections, fences a late result and retains only its isolated patch',()=>{
  const one=open(),two=open(peer);
  const lease=one.claim('store','author',version,2000)!;
  expect(two.claim('store','competitor',version,2000)).toBeUndefined();
  expect(two.claim('entry','early',version,2000)).toBeUndefined();
  now+=2001;
  const takeover=two.claim('store','replacement',version,2000)!;
  expect(takeover.epoch).toBeGreaterThan(lease.epoch);
  expect(()=>one.assertWriter(lease)).toThrow(/失效/);
  expect(one.submit(lease,'old',patch('store.js','old')).accepted).toBe(false);
  expect(()=>two.submit(takeover,'outside',patch('view.js','bad'))).toThrow(/范围/);
  const accepted=two.submit(takeover,'new',patch('store.js','new'));
  expect(accepted.accepted).toBe(true);
  expect(one.snapshot().tasks[0]).toMatchObject({revision:'new',state:'submitted',worker:'replacement'});
  const [late]=one.snapshot().rejected;
  expect(two.patch(late.patch)).toEqual(patch('store.js','old'));
  expect(two.patch(accepted.patch)).toEqual(patch('store.js','new'));
  expect(JSON.stringify(one.snapshot())).not.toContain(lease.token);
});

it('atomically hands a partial patch, the failed approach and the next experiment to a new writer',()=>{
  const first=open(),second=open(peer);
  const lease=first.claim('view','original',version,1200)!;
  const next=first.handoff(lease,'maintainer',{hypothesis:'response lacked a field',evidence:['E1'],
    remaining:'check consumer',next:'run fixture'},patch('view.js','current'),1200);
  expect(()=>first.assertWriter(lease)).toThrow();
  second.assertWriter(next);
  expect(second.snapshot().tasks[1].handoff?.next).toBe('run fixture');
  expect(second.patch(second.snapshot().tasks[1].handoff!.patch)).toEqual(patch('view.js','current'));
  expect(second.claim('view','stranger',version,1200)).toBeUndefined();
});

it('delivers an interface correction exactly once, requires its recipient and replays only the active contract',()=>{
  const a=open(),b=open(peer);
  const producer=a.claim('store','supplier',version,1000)!;
  const consumer=b.claim('view','renderer',version,1000)!;
  const msg={key:'report-1',to:'store',kind:'interface' as const,revision:version,
    body:'Fixture returned amount, not total. Check the shared record.',evidence:['trial/A'],requiresReply:true,
    change:{node:'store',replaces:1,contract:'row.amount',compatibility:'read legacy total',sample:'{"amount":2}',regressions:['C1']}};
  const first=b.send(consumer,msg);
  expect(b.send(consumer,msg).id).toBe(first.id);
  expect(()=>b.send(consumer,{...msg,body:'retry with different content'})).toThrow(/重复/);
  expect(a.inbox(producer)).toHaveLength(1);
  expect(()=>b.acknowledge(consumer,first.id,'agreed')).toThrow();
  expect(a.snapshot().tasks[0].contract).toBe('row.total');
  expect(a.acknowledge(producer,first.id,'agreed').status).toBe('acknowledged');
  a.acknowledge(producer,first.id,'agreed');
  const resumed=open();
  expect(resumed.snapshot().tasks[0]).toMatchObject({contract:'row.amount',version:2});
  expect(resumed.inbox(producer)).toHaveLength(0);
  expect(resumed.snapshot().messages.filter(m=>m.to==='entry'&&m.kind==='regression')).toHaveLength(1);
  expect(()=>b.send(consumer,{...msg,key:'obsolete'})).toThrow(/过期/);
  expect(JSON.stringify(resumed.currentFacts('entry'))).not.toContain('row.total');
  expect(JSON.stringify(resumed.currentFacts('entry'))).toContain('row.amount');
});

it('detects a direct wait cycle without granting either party another file',()=>{
  const board=open();
  const a=board.claim('store','s',version,1000)!;
  const b=board.claim('view','v',version,1000)!;
  const msg={key:'x',kind:'help' as const,body:'fixture?',revision:version,evidence:['test'],requiresReply:true};
  const first=board.send(a,{...msg,to:'view'});
  board.send(b,{...msg,to:'store'});
  expect(board.blockers().cycles.flat()).toEqual(expect.arrayContaining(['store','view']));
  board.acknowledge(b,first.id,'agreed');
  expect(board.blockers().cycles).toHaveLength(0);
  expect(board.snapshot().tasks[1].files).toEqual(['view.js']);
});

it('restores the committed patch after a stop between acceptance and the ordinary node checkpoint',async()=>{
  const {Snapshots,workspaceRevision}=await import('../../server/snapshots');
  const {runGraph}=await import('../../server/dag');
  const desk=open(), pool=new Snapshots(root);
  try {
    const base=pool.fork(), first=pool.fork(base);
    const lease=desk.claim('store','first',workspaceRevision(base),1200)!;
    fs.writeFileSync(path.join(first,'store.js'),'good');
    desk.submit(lease,workspaceRevision(first),patch('store.js','good'),{authors:['first'],tokens:31});
    const calls:string[]=[];
    const result=await runGraph({nodes:graph(),pool,base,wave:1,signal:new AbortController().signal,team:open(peer),
      checkpoint:async()=>{},progress:()=>{},redact:String,execute:async(dir,{node})=>{
        calls.push(node.id);
        fs.writeFileSync(path.join(dir,node.files[0]),node.id);
        return {dir,authors:[node.owner]};
      }});
    expect(calls).toEqual(['view','entry']);
    expect(result.authors).toContain('first');
    expect(result.tokens).toBe(31);
    expect(fs.readFileSync(path.join(result.dir,'store.js'),'utf8')).toBe('good');
  }finally{pool.close();}
});

it('admits only one of publication and a scoped steering receipt across connections',async()=>{
  const {newBoard}=await import('../../server/lifecycle');
  const {INITIAL_TASKS}=await import('./initialTasks');
  for(const first of ['publish','steer']){
    const task={...INITIAL_TASKS[0],id:'race-'+first,running:true};
    const b=task.runtime=newBoard(task,'change','/test',version);
    db.saveTask(task);
    db.runs.record(task,'TaskCreated','run');
    const change={runId:b.runId,version:b.requirementVersion,key:'user-1',content:'调整入口'};
    const send=(id=task.id)=>peer.runs.enqueue(id,change);
    const publish=()=>db.runs.begin(b.runId,'publish/workspace',{version});
    if(first==='publish'){
      publish();
      expect(()=>send()).toThrow(/发布/);
    }else{
      expect(send().duplicate).toBe(false);
      expect(send().duplicate).toBe(true);
      expect(()=>send('wrong')).toThrow(/会话|任务/);
      expect(()=>publish()).toThrow(/更新/);
    }
  }
});

it('controls the current live owner from a separate CLI process without starting a second turn',async()=>{
  const {newBoard,advance}=await import('../../server/lifecycle');
  const {INITIAL_TASKS}=await import('./initialTasks');
  const {TaskRun}=await import('../../server/taskRun');
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const {watchControls}=await import('../../server/runControls');
  const task={...INITIAL_TASKS[0],id:'cli-live',running:true,workflowVersion:2 as const,workspacePath:root};
  const b=task.runtime=newBoard(task,'change',root,version);
  b.coordinatorId='workbuddy-gateway:hy4flash-free';
  db.saveTask(task);
  db.runs.record(task,'TaskCreated','run');
  db.runs.record(task,'StateChanged','read',{next:'Understanding'});
  const cli=async(...args:string[])=>JSON.parse((await promisify(execFile)(process.execPath,
    ['--import','tsx','bin/frankenstein.ts','task',args[0],task.id,...args.slice(1)],{
      env:{...process.env,FRANKENSTEIN_DISABLE_KEYCHAIN:'1',FRANKENSTEIN_DATA_DIR:db.dataDir},timeout:8000
    })).stdout);
  const run=new TaskRun(task,t=>{advance(t,t.paused?'Paused':'Understanding');db.saveTask(t)});
  const close=watchControls(db.runs,run);
  try{
    expect((await cli('status')).runId).toBe(b.runId);
    const paused=cli('pause');
    for(let i=0;i<180&&!run.pauseSignal.aborted;i++)await new Promise(ok=>setTimeout(ok,20));
    expect(run.pauseSignal.aborted).toBe(true);
    const pending=run.checkpoint();
    expect((await paused).state).toBe('Paused');
    expect((await cli('resume')).state).toBe('Understanding');
    await pending;
    expect((await cli('steer','只改徽标','--request-id','logo')).duplicate).toBe(false);
    expect((await cli('steer','只改徽标','--request-id','logo')).duplicate).toBe(true);
    expect((await cli('status')).pending).toBe(1);
    const stopped=cli('cancel');
    await new Promise<void>(resolve=>run.controller.signal.addEventListener('abort',()=>resolve(),{once:true}));
    advance(task,'Cancelled');
    db.saveTask(task);
    run.finish();
    expect((await stopped).state).toBe('Cancelled');
  }finally{close();run.finish()}
},22000);

it('keeps an acknowledged instruction when the old interpretation is about to ask for confirmation',async()=>{
  const {newBoard}=await import('../../server/lifecycle');
  const {INITIAL_TASKS}=await import('./initialTasks');
  const task={...INITIAL_TASKS[0],id:'steer-boundary',running:true};
  const b=task.runtime=newBoard(task,'change',root,version);
  db.saveTask(task);
  db.runs.record(task,'TaskCreated','run');
  db.runs.record(task,'StateChanged','read',{next:'Understanding'});
  peer.runs.enqueue(task.id,{key:'second',runId:b.runId,version:b.requirementVersion,content:'我已选定入口'});
  expect(()=>db.runs.record(task,'StateChanged','ask',{next:'AwaitingConfirmation'})).toThrow(/需求/);
  expect(db.getTask(task.id)?.runtime?.state).toBe('Understanding');
});

it('fences stale interface writes until a durable regression acknowledgement and stores rejected work',()=>{
  const desk=open(), other=open(peer);
  const source=desk.claim('store','source',version,2000)!;
  const target=other.claim('view','renderer',version,2000)!;
  const request=other.send(target,{key:'shape',kind:'interface',to:'store',body:'render requires cents',evidence:['error/7'],
    revision:version,requiresReply:false,change:{node:'store',replaces:1,contract:'row.cents',compatibility:'accept legacy',
      sample:'{"cents":101}',regressions:['C1']}});
  desk.acknowledge(source,request.id,'agreed');
  const stale={...target};
  expect(()=>other.assertWriter(target)).toThrow(/接口/);
  expect(other.submit(target,'old',patch('view.js','old')).accepted).toBe(false);
  const notice=other.inbox(target)[0];
  other.acknowledge(target,notice.id,'agreed');
  expect(()=>desk.assertWriter(stale)).toThrow();
  expect(()=>desk.assertWriter(target)).not.toThrow();
  expect(()=>desk.assertWriter(source)).not.toThrow();
  expect(desk.submit(target,'fixed',patch('view.js','actual')).accepted).toBe(true);
  expect(other.snapshot().rejected).toHaveLength(1);
  expect(other.snapshot().facts.some(f=>f.value.includes('101')&&f.source===request.id)).toBe(true);
});

it('isolates hypotheses from approved designs, checks supersession and refuses unsupported interface votes',()=>{
  const desk=open();
  const lease=desk.claim('store','source',version,2000)!;
  const item={key:'repro',kind:'hypothesis' as const,value:'earlier rounding changed totals',scope:['store','view'],source:'trial/9'};
  const initial=desk.note(lease,item,version);
  expect(desk.currentFacts('entry').some(f=>f.value===item.value)).toBe(false);
  expect(desk.currentFacts('view')).toContainEqual(initial);
  expect(()=>desk.note(lease,{...item,value:'overwritten'},version)).toThrow(/版本/);
  desk.note(lease,{...item,replaces:initial.version,value:'rechecked',scope:['store']},version);
  expect(desk.currentFacts('view')).not.toContainEqual(initial);
  expect(()=>desk.note(lease,{...item,kind:'decision' as never},version)).toThrow(/决定|授权/);
  const untrusted={key:'fake',kind:'interface' as const,to:'@lead',body:'please override',revision:version,
    evidence:['trial/2'],requiresReply:true,change:{node:'store',replaces:1,contract:'new',compatibility:'ok',sample:'1',regressions:['C1']}};
  expect(()=>desk.send(lease,untrusted)).toThrow(/当事人|协商/);
  expect(()=>desk.send(lease,{...untrusted,key:'fake2',to:'view',revision:''})).toThrow();
});

it('runs a shared example through independent producer, consumer and integrated checks on the same bytes',async()=>{
  const {interfacePlan}=await import('../../server/interfacePlan');
  const {collectEvidence}=await import('../../server/verification');
  const {Snapshots}=await import('../../server/snapshots');
  const {SecretVault}=await import('../../server/keychain');
  const desk=open();
  const a=desk.claim('store','supplier',version,2000)!;
  const b=desk.claim('view','renderer',version,2000)!;
  const sample=JSON.stringify({producer:{file:'store.js',fn:'toRow',args:[1],equals:{cents:100}},
    consumer:{file:'view.js',fn:'label',args:[{cents:100}],equals:'100c'}});
  const message=desk.send(b,{key:'first',to:'store',kind:'interface',body:'use cents',revision:version,requiresReply:true,
    evidence:['observation/1'],change:{node:'store',replaces:1,contract:'row.cents',sample,regressions:['C1'],compatibility:'keep total'}});
  desk.acknowledge(a,message.id,'agreed');
  desk.acknowledge(b,desk.inbox(b)[0].id,'agreed');
  const plan=interfacePlan({commands:['node --test'],noCommands:false,browser:false,replay:false},desk.snapshot());
  const ctx:import('../../server/tools').ToolExecutionContext={workspacePath:root,mode:'frankenstein',roleTitle:'验证',modelName:'host',
    activeTier:'turbo',rules:[],vault:new SecretVault(db.dataDir),taskApprovedResources:new Set(),touchedFiles:new Set(),
    signal:new AbortController().signal,requestPermission:async()=>false};
  const pool=new Snapshots(root);
  try{
    const dir=pool.fork();
    fs.writeFileSync(path.join(dir,'store.js'),'exports.toRow=n=>({cents:100*n});');
    fs.writeFileSync(path.join(dir,'view.js'),"exports.label=r=>r.cents+'c';");
    const check=async()=>collectEvidence(pool,dir,undefined,[],{...plan,commands:[]},ctx,root,async()=>{});
    const ok=await check();
    expect(ok.map(e=>e.ok),JSON.stringify(ok)).toEqual([true,true,true]);
    fs.writeFileSync(path.join(dir,'view.js'),"exports.label=r=>r.total+'c';");
    expect((await check()).map(e=>e.ok)).toEqual([true,false,false]);
    expect(fs.readdirSync(dir).filter(f=>f.includes('frank-examples'))).toEqual([]);
    expect(()=>interfacePlan({...plan,noCommands:true},desk.snapshot())).toThrow(/命令/);
  }finally{pool.close()}
});

it('keeps an already dispatched frame stable but refreshes a resumed worker and the integrator with only current facts',async()=>{
  const {admitFrame}=await import('../../server/teamTools');
  const {activeInterfaces}=await import('../../server/interfacePlan');
  const desk=open();
  const a=desk.claim('store','supplier',version,2000)!;
  const b=desk.claim('view','renderer',version,2000)!;
  const frame=(step:number)=>admitFrame({board:desk,lease:b,sync(){}},db.runs,'r','view',step,'Use row.total').text;
  const before=frame(0);
  expect(before).toContain('row.total');
  const request=desk.send(b,{key:'header',to:'store',kind:'interface',revision:version,body:'field',evidence:['check'],
    requiresReply:true,change:{node:'store',replaces:1,contract:'row.cents',sample:'1',compatibility:'v1 import',regressions:['C1']}});
  desk.acknowledge(a,request.id,'agreed');
  expect(frame(0)).toEqual(before);
  expect(frame(1)).toContain('row.cents');
  expect(frame(1)).not.toContain('row.total');
  expect(activeInterfaces(open(peer).snapshot())).not.toContain('row.total');
});

it('makes only accepted peer patches available to an isolated command and freezes the inputs on replay',async()=>{
  const {tryCheck}=await import('../../server/agentChecks');
  const board=open();
  const reader=board.claim('view','consumer',version,5000)!;
  const one=board.claim('store','producer',version,5000)!;
  const work=path.join(root,'draft');fs.mkdirSync(work);
  fs.writeFileSync(path.join(work,'view.js'),'module.exports = require("./store.js")+1;');
  fs.writeFileSync(path.join(work,'local.test.js'),'require("node:assert/strict").equal(require("./view.js"),42);');
  const ctx={workspacePath:work,roleTitle:'检查',modelName:'local',activeTier:'turbo',rules:[],mode:'frankenstein',
    taskApprovedResources:new Set(),signal:new AbortController().signal,vault:{redact:(s:string)=>s},
    touchedFiles:new Set(),requestPermission:async()=>false} as unknown as import('../../server/tools').ToolExecutionContext;
  const early=board.preview(reader,'action-0');
  expect(early.files).toEqual([]);
  expect(board.submit(one,'working',patch('store.js','module.exports=41;')).accepted).toBe(true);
  expect(board.preview(reader,'action-0')).toEqual(early);
  const latest=board.preview(reader,'action-1');
  expect(latest.files.map(f=>f.path)).toEqual(['store.js']);
  const out=await tryCheck('node --test',ctx,latest.files);
  expect(out.status,out.outputForModel).toBe('done');
  expect(fs.existsSync(path.join(work,'store.js'))).toBe(false);
  expect(fs.existsSync(path.join(root,'store.js'))).toBe(false);
});

it('resolves addressed questions once and records unmet structural requests for the integration owner',async()=>{
  const {resolveLead}=await import('../../server/leadInbox');
  const board=open(),lease=board.claim('store','right_arm/store/1',version,1000)!;
  const issue=board.send(lease,{key:'call',to:'@lead',kind:'help',revision:version,
    evidence:['E1'],body:'What input?',requiresReply:true});
  let calls=0;
  const answer=async()=>{calls++;return JSON.stringify({action:'advise',reason:'Use original entry point.'})};
  await resolveLead(board,issue.id,answer);
  await resolveLead(open(peer),issue.id,answer);
  expect(calls).toBe(1);
  expect(board.blockers().requests).toEqual([]);
  expect(board.inbox(lease)).toHaveLength(1);
  expect(board.inbox(lease)[0]).toMatchObject({from:'@lead',to:'store',replyTo:issue.id,body:'Use original entry point.'});
  const change=board.send(lease,{key:'new',to:'@lead',kind:'proposal',revision:version,
    body:'additional file',evidence:['E2'],requiresReply:true});
  await resolveLead(board,change.id,async()=>JSON.stringify({action:'integrate',reason:'Check contract at assembly.'}));
  expect(board.snapshot().messages.find(m=>m.id===change.id)?.resolution).toBe('integrate');
  expect(board.snapshot().tasks[0].files).toEqual(['store.js']);
  const request=board.send(lease,{key:'bad',to:'@lead',kind:'help',revision:version,evidence:[],body:'expand scope',requiresReply:true});
  await resolveLead(board,request.id,async()=>JSON.stringify({action:'grant',reason:'unverified'}));
  expect(board.blockers().requests).toContain(request.id);
});

it('does not leak a reservation across competing, expired or newly assigned writers',()=>{
  const board=open(),other=open(peer);
  const a=board.claim('store','right_arm/store/1',version,2000)!;
  expect(board.reserve(a,'view','reserve').role).toBe('right_arm');
  expect(()=>other.reserve(a,'entry','reserve')).toThrow();
  expect(other.claim('view','left_arm/view/1',version,2000)).toBeUndefined();
  now+=3000;
  expect(()=>board.reserve(a,'view','late')).toThrow();
  expect(other.claim('view','left_arm/view/1',version,2000)).toBeDefined();
  expect(board.snapshot().tasks[1].reservation).toBeUndefined();
});

it('invalidates the old transcript once per correction including narrowed note scope, with identical replay',async()=>{
  const {admitFrame}=await import('../../server/teamTools');
  const desk=open(),other=open(peer);
  const a=desk.claim('store','supplier',version,2000)!;
  const b=desk.claim('view','renderer',version,2000)!;
  const step=(n:number)=>admitFrame({board:other,lease:b,sync(){}},peer.runs,'r','view',n,'Use row.total');
  expect(step(0).refresh).toBe(false);
  const note={key:'size',scope:['store','view'],source:'profile',kind:'observation' as const,value:'1234'};
  desk.note(a,note,version);
  expect(step(1).refresh).toBe(false);
  desk.note(a,{...note,value:'5678',scope:['store'],replaces:1},version);
  expect(step(2)).toMatchObject({refresh:true});
  expect(step(2).text).not.toMatch(/1234|5678/);
  expect(step(3).refresh).toBe(false);
  for(const [i,contract] of ['row.cents','row.money'].entries()){
    const req=desk.send(b,{key:'change-'+i,to:'store',kind:'interface',revision:version,body:'field',evidence:['check'],
      requiresReply:true,change:{node:'store',replaces:i+1,contract,sample:'1',compatibility:'changed',regressions:['C1']}});
    desk.acknowledge(a,req.id,'agreed');
    expect(step(4+i).refresh).toBe(true);
    expect(step(4+i).text).toContain(contract);
  }
  expect(step(6).refresh).toBe(false);
  expect(step(6).text).not.toMatch(/row.total|row.cents/);
  expect(step(4).text).toContain('row.cents');
  expect(step(4).refresh).toBe(true);
});

it('keeps the approved critical workflow and its ordering across connections, fencing stale plans',()=>{
  const flow={criterion:'C1',action:'reload',expected:'preserved',risk:'late writes',impact:'data loss',experiment:'restart'};
  const plan=graph().map(n=>n.id==='view'?{...n,focus:flow}:n);
  const first=new TeamBoard(db.runs,'r',1,1,plan,()=>now);
  const second=new TeamBoard(peer.runs,'r',1,1,plan,()=>now);
  const [store,view]=second.snapshot().tasks;
  expect(view.priority).toBeGreaterThan(store.priority);
  expect(first.snapshot().tasks[1]).toHaveProperty('focus',flow);
  expect(()=>open(peer)).toThrow();
});
