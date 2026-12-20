// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { expect, it, beforeEach, afterEach } from 'vitest';
import { FrankensteinDatabase } from '../../server/db';
import { advance, newBoard } from '../../server/lifecycle';
import { digest } from '../../server/runStore';
import { workspaceRevision } from '../../server/snapshots';
import { bindEvidence, qualifies } from '../../server/evidence';
import { assess } from '../../server/delivery';
import { INITIAL_TASKS } from './initialTasks';
import type { CandidateReport, TaskRecord } from '../types/domain';

let root: string, workspace: string, db: FrankensteinDatabase, task: TaskRecord;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kernel-'));
  workspace = path.join(root, 'project');
  fs.mkdirSync(workspace);
  db = new FrankensteinDatabase(path.join(root, 'data'), workspace);
  task = { ...structuredClone(INITIAL_TASKS[0]), id: 'test', title: 'original', stream: [],
    workspacePath: workspace, turnCount: 0, ledger: [], workflowVersion: undefined, running: false };
  db.saveTask(task);
});
afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

it('migrates once, permits lossless rollback and refuses to discard later work', () => {
  const before = db.getTask(task.id);
  expect(db.runs.migrate()).toBe(1);
  expect(db.runs.migrate()).toBe(0);
  expect(db.getTask(task.id)?.workflowVersion).toBe(2);
  expect(db.runs.rollback(task.id)).toBe(true);
  expect(db.getTask(task.id)).toEqual(before);
  expect(db.runs.migrate()).toBe(1);
  db.saveTask({ ...db.getTask(task.id)!, title: 'later edit' });
  expect(db.runs.rollback(task.id)).toBe(false);
  expect(db.getTask(task.id)?.title).toBe('later edit');
});

it('serializes events with guarded transitions, stale writes and independent subscriptions', () => {
  task.runtime = newBoard(task, 'request', workspace, workspaceRevision(workspace));
  const received: string[] = [];
  db.runs.subscribe(() => { throw new Error('client disconnected'); });
  const off = db.runs.subscribe(e => received.push(e.type));
  db.runs.record(task, 'TaskCreated', 'start', { key: 'create' });
  const stale = structuredClone(task);
  expect(db.runs.record(task, 'TaskCreated', 'start', { key: 'create' })).toBeUndefined();
  expect(() => db.runs.record(task, 'TaskCreated', 'duplicate', { key: 'create' })).toThrow();
  expect(() => db.runs.record(task, 'TaskCompleted', 'skip', { next: 'Completed' })).toThrow();
  expect(task.runtime.seq).toBe(1);
  db.runs.record(task, 'StateChanged', 'read', { next: 'Understanding' });
  off();
  expect(() => db.runs.record(stale, 'StateChanged', 'stale', { next: 'Understanding' })).toThrow();
  db.runs.record(task, 'StateChanged', 'confirm', { next: 'AwaitingConfirmation' });
  expect(() => advance(task,'Planning')).toThrow();
  expect(received).toEqual(['TaskCreated','StateChanged']);
  expect(db.runs.events(task.id, 1).map(e => e.seq)).toEqual([2,3]);
  expect(db.getTask(task.id)?.runtime?.seq).toBe(3);
});

it('survives actual process termination and never replays an unresolved operation', () => {
  const dataDir = db.dataDir;
  db.close();
  const script = [
    "import { FrankensteinDatabase } from './server/db.ts'",
    "import { newBoard } from './server/lifecycle.ts'",
    "import { workspaceRevision } from './server/snapshots.ts'",
    'const db = new FrankensteinDatabase(' + JSON.stringify(dataDir) + ')',
    "const task=db.getTask('test')",
    "task.runtime=newBoard(task,'request',task.workspacePath,workspaceRevision(task.workspacePath))",
    "db.runs.record(task,'TaskCreated','new')",
    "db.runs.record(task,'StateChanged','read',{next:'Understanding'})",
    "db.runs.begin(task.runtime.runId,'first',{n:1})",
    "db.runs.settle(task.runtime.runId,'first','done',{answer:42})",
    "db.runs.begin(task.runtime.runId,'uncertain',{n:2})",
    "process.kill(process.pid,'SIGKILL')",
  ].join('\n');
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8' });
  db = new FrankensteinDatabase(dataDir, workspace);
  expect(child.signal, child.stderr).toBe('SIGKILL');
  const board = db.getTask('test')!.runtime!;
  expect(board.state).toBe('Paused');
  expect(board.recovery?.unresolved).toEqual(['uncertain']);
  expect(db.runs.begin(board.runId,'first',{ n: 1 })).toEqual({ replay: true, result: { answer: 42 } });
  expect(() => db.runs.begin(board.runId,'first',{ n: 2 })).toThrow();
  expect(() => db.runs.begin(board.runId,'uncertain',{ n: 2 })).toThrow();
  db.runs.interruptAbandoned();
  expect(db.runs.events('test').filter(e => e.type === 'TaskInterrupted')).toHaveLength(1);
});

it('rejects stale, forged, duplicate and tampered evidence with all five item statuses', () => {
  const criteria = ['a','b','c','d','e'].map(id => ({ id, text: id, met: false }));
  const result = assess(criteria, JSON.stringify({ passed: true, blockers: [], checks: [
    { id: 'a', status: 'passed', evidence: ['E1'] },
    { id: 'b', status: 'failed' }, { id: 'c', status: 'passed', evidence: ['E3'] },
    { id: 'd', status: 'blocked' }, { id: 'e', status: 'notApplicable', reason: 'unsupported' },
  ] }), [{ id: 'E1', kind: 'diff', label: 'file', ok: true, log: 'content' }]);
  expect(result.passed).toBe(false);
  expect(result.checks.map(c => c.status)).toEqual(['passed', 'failed', 'unverified', 'blocked', 'notApplicable']);
  const binding = { candidateId: 'x', requirementVersion: 2, workspaceRevision: digest('file'), verifiedAt: new Date().toISOString() };
  const evidence = bindEvidence([{ id: 'E1', kind: 'diff', label: 'file', ok: true, log: 'content' }], binding);
  const report: CandidateReport = { ...binding, id: 'x', wave: 1, passed: true, score: 90, evidence,
    checks: [{ ...result.checks[0], ...binding }], blockers: [] };
  expect(qualifies(report, [criteria[0]], 2)).toBe(true);
  expect(qualifies(report, [criteria[0]], 3)).toBe(false);
  expect(() => bindEvidence(evidence, { ...binding, candidateId: 'other' })).toThrow();
  expect(() => bindEvidence([...evidence, ...evidence], binding)).toThrow();
  evidence[0].log = 'changed';
  expect(qualifies(report, [criteria[0]], 2)).toBe(false);
});

it('protects a live engine in the same process and releases its lease on close', () => {
  const dir = db.dataDir;
  task.workflowVersion = 2;
  task.runtime = newBoard(task, 'request', workspace, workspaceRevision(workspace));
  db.runs.record(task, 'TaskCreated', 'new');
  db.runs.record(task, 'StateChanged', 'read', { next: 'Understanding' });
  const observer = new FrankensteinDatabase(dir, workspace);
  try {
    expect(observer.getTask(task.id)?.runtime?.state).toBe('Understanding');
    expect(observer.getTask(task.id)?.running).toBe(true);
  } finally { observer.close(); }
  db.close();
  db = new FrankensteinDatabase(dir, workspace);
  expect(db.getTask(task.id)?.runtime?.state).toBe('Paused');
  expect(db.getTask(task.id)?.runtime?.ownerInstance).toBeUndefined();
});

it.runIf(process.platform === 'darwin' || process.platform === 'linux')('rejects a reused PID with a different process start time', () => {
  task.runtime = newBoard(task, 'request', workspace, workspaceRevision(workspace));
  db.runs.record(task, 'TaskCreated', 'new');
  db.runs.record(task, 'StateChanged', 'read', { next: 'Understanding' });
  task.runtime.ownerStart = 'different boot';
  db.saveTask(task);
  db.runs.interruptAbandoned();
  expect(db.getTask(task.id)?.runtime?.state).toBe('Paused');
});

it('protects the owner of the first event and resumes an interrupted startup as Understanding',async()=>{
  const {checkResume}=await import('../../server/recovery');
  task.runtime=newBoard(task,'start',workspace,workspaceRevision(workspace));
  task.running=true;
  db.runs.record(task,'TaskCreated','new');
  const data=db.dataDir;
  const observer=new FrankensteinDatabase(data,workspace);
  try {expect(observer.getTask(task.id)?.runtime?.state).toBe('Created');}
  finally {observer.close();}
  db.close();
  db=new FrankensteinDatabase(data,workspace);
  const stopped=db.getTask(task.id)!;
  const board=stopped.runtime!;
  expect(board.recovery?.previousState).toBe('Understanding');
  expect(()=>checkResume(stopped,db.runs,{runId:board.runId,turnCount:stopped.turnCount,seq:board.seq})).not.toThrow();
});

it('requires a new confirmation before resuming a legacy text-only requirement', async () => {
  const { checkResume } = await import('../../server/recovery');
  const board = task.runtime = newBoard(task, '请打开页面并截图', workspace, workspaceRevision(workspace));
  board.state = 'Paused';
  board.recovery = { previousState: 'Reviewing', reason: 'interrupted', unresolved: [] };
  board.requirement = {
    version: 1, workspace, workspaceRevision: board.workspaceRevision, request: board.originalRequest,
    acceptance: [{ id: 'C1', text: board.originalRequest, met: false, requires: 'browser' }],
    intent: { what: board.originalRequest, why: '', how: [], constraints: [], preferences: [] },
    digest: 'legacy', confirmedAt: new Date().toISOString(),
  };
  expect(() => checkResume(task, db.runs, {
    runId: board.runId, seq: board.seq, turnCount: task.turnCount,
  })).toThrow(/旧任务缺少.*重新确认/);
  expect(board.state).toBe('Paused');
});

it('materializes a repair from the frozen base after a partial publication and replacement',async()=>{
  const {Recovery}=await import('../../server/recovery');
  const {Snapshots}=await import('../../server/snapshots');
  const original=new Snapshots(workspace);
  task.runtime=newBoard(task,'two changes',workspace,original.revision);
  task.runtime.requirement={version:1,workspace,workspaceRevision:original.revision,request:'two changes',
    acceptance:[],intent:{what:'two changes',why:'',how:[],constraints:[],preferences:[]},
    digest:'intent',confirmedAt:new Date().toISOString()};
  db.runs.record(task,'TaskCreated','start');
  const recovery=new Recovery(task,db.runs);
  try {
    const dir=original.fork();
    fs.writeFileSync(path.join(dir,'a'),'original A');
    fs.writeFileSync(path.join(dir,'keep'),'first file');
    const first={dir,authors:['a']};
    recovery.save(original,1,'main','executed','c1',first,original.diff(dir));
    original.publish(dir);
    task.runtime.publishedRevision=workspaceRevision(workspace);
    recovery.save(original,1,'published','published','c1',first,original.diff(dir));
    const resumed=new Snapshots(workspace);
    try {
      const updated=resumed.fork();
      fs.writeFileSync(path.join(updated,'a'),'replacement');
      fs.writeFileSync(path.join(updated,'b'),'new file');
      const cp=recovery.save(resumed,2,'main','executed','c2',{dir:updated,authors:['a']},resumed.diff(updated));
      const restored=recovery.artifact(original,'c2').dir;
      expect(fs.readdirSync(restored).sort()).toEqual(['a','b','keep']);
      expect(workspaceRevision(restored)).toBe(cp.workspaceRevision);
      expect(fs.readFileSync(path.join(restored,'a'),'utf8')).toBe('replacement');
      expect(fs.readFileSync(path.join(workspace,'a'),'utf8')).toBe('original A');
    } finally {resumed.close();}
  } finally {original.close();}
});

it('reuses a successful sibling after graph failure but invalidates it when contracts change',async()=>{
  const {Recovery}=await import('../../server/recovery');
  const {Snapshots}=await import('../../server/snapshots');
  const {runGraph,compileGraph}=await import('../../server/dag');
  const pool=new Snapshots(workspace);
  task.runtime=newBoard(task,'graph',workspace,pool.revision);
  task.runtime.requirement={version:1,workspace,workspaceRevision:pool.revision,request:'graph',
    acceptance:[],intent:{what:'graph',why:'',how:[],constraints:[],preferences:[]},
    digest:'intent',confirmedAt:new Date().toISOString()};
  db.runs.record(task,'TaskCreated','start');
  const graph=compileGraph(['api','ui','join'].map((id,i)=>({id,owner:i===1?'left_arm':'right_arm',
    contract:'same-',input:'write',output:id+'.js',files:[id+'.js'],acceptance:['C1'],dependencies:i===2?['api','ui']:[],
    budgetCny:1,timeoutMs:4000,retries:0})),workspace,3,['C1']);
  const calls:string[]=[];
  const execute=(wave:number)=>runGraph({wave,base:pool.fork(),pool,nodes:graph,recovery:new Recovery(task,db.runs),
    checkpoint:async()=>{},signal:new AbortController().signal,redact:String,progress:()=>{},
    async execute(dir,{node}) {
      calls.push(node.id);
      if (wave===1 && node.id==='ui') throw new Error('temporary');
      fs.writeFileSync(path.join(dir,node.output),node.id+' '+wave);
      return {dir,authors:[node.owner],tokens:10,costCny:0.2};
    }});
  try {
    await expect(execute(1)).rejects.toThrow('temporary');
    const done=await execute(2);
    expect(calls).toEqual(['api','ui','ui','join']);
    expect(graph[0].reusedFromWave).toBe(1);
    expect(fs.readFileSync(path.join(done.dir,'api.js'),'utf8')).toBe('api 1');
    expect(fs.readFileSync(path.join(done.dir,'ui.js'),'utf8')).toBe('ui 2');
    graph[0].contract='new interface';
    const changed=await execute(3);
    expect(fs.readFileSync(path.join(changed.dir,'api.js'),'utf8')).toBe('api 3');
    expect(calls.slice(4)).toEqual(['api','ui','join']);
    expect(fs.readdirSync(workspace)).toEqual([]);
  } finally {pool.close();}
});

it('preserves a multi-wave recovery branch and replays the exact replan input after a second interruption',async()=>{
  const {Recovery}=await import('../../server/recovery');
  const {tournament}=await import('../../server/tournament');
  const board=task.runtime=newBoard(task,'three waves',workspace,workspaceRevision(workspace));
  const criteria=['a','b','c'].map(id=>({id,text:id,met:false}));
  board.requirement={version:1,workspace,workspaceRevision:board.workspaceRevision,request:'three waves',
    acceptance:criteria,intent:{what:'three waves',why:'',how:[],constraints:[],preferences:[]},
    digest:'intent',confirmedAt:new Date().toISOString()};
  db.runs.record(task,'TaskCreated','start');
  let phase=1;
  const paid:number[]=[];
  const attempts:number[]=[];
  task.delivery={mode:'standard',tier:'auto',maxWaves:3,candidates:[]};
  const run=()=>tournament({
    workspace,criteria,delivery:task.delivery!,signal:new AbortController().signal,
    recovery:new Recovery(task,db.runs),expectedRevision:board.publishedRevision ?? board.workspaceRevision,
    checkpoint:async()=>{},progress:()=>{},redact:String,
    exhausted:()=>phase===1 && attempts.length===1,
    mustStop:err=>String(err).includes('interrupted') || String(err).includes('检查点'),
    replan:async(feedback,wave)=>{
      const op=db.runs.begin<string>(board.runId,'replan/'+wave,feedback);
      if (op.replay) return op.result;
      paid.push(wave);
      db.runs.settle(board.runId,'replan/'+wave,'done','hint '+wave);
      return 'hint '+wave;
    },
    work:async(dir,_lane,_feedback,_document,wave)=>{
      if (wave===3 && phase===2) throw new Error('interrupted');
      attempts.push(wave);
      fs.writeFileSync(path.join(dir,'wave'+wave),'answer '+wave);
      return {dir,authors:['m']};
    },
    verify:async(_pool,c)=>[{id:'E1',kind:'diff',ok:true,label:'result',log:String(fs.readdirSync(c.dir).length)}],
    review:async(_candidate,evidence)=>{
      const count=Number(evidence[0].log);
      return {passed:count===3,score:count,blockers:count===3?[]:['missing'],checks:criteria.map((c,i)=>({
        ...c,met:i<count,status:i<count?'passed':'failed',evidence:['E1'],
      }))};
    },
  });
  expect((await run())?.report.wave).toBe(1);
  expect(task.delivery.published).toBe(false);
  expect(fs.readdirSync(workspace)).toEqual([]);
  phase=2;
  board.recovering=true;
  task.delivery.stop=undefined;
  await expect(run()).rejects.toThrow('interrupted');
  expect(paid).toEqual([2,3]);
  expect(attempts).toEqual([1,2]);
  expect(fs.readdirSync(workspace)).toEqual([]);
  phase=3;
  const done=await run();
  expect(done?.report.passed).toBe(true);
  expect(paid).toEqual([2,3]);
  expect(attempts).toEqual([1,2,3]);
  expect(fs.readdirSync(workspace).sort()).toEqual(['wave1','wave2','wave3']);
});

it('binds pathless sessions once during migration, retaining the untouched original for rollback',()=>{
  const other=path.join(root,'other');
  fs.mkdirSync(other);
  const session={...task,workspacePath:undefined};
  db.saveTask(session);
  db.saveTask({...session,id:'v2',workflowVersion:2});
  db.saveTask({...session,id:'associated',workflowVersion:2,runtime:newBoard(task,'',other,'')});
  db.close();
  db=new FrankensteinDatabase(path.join(root,'data'),workspace);
  expect(db.getTask(task.id)?.workspacePath).toBe(workspace);
  expect(db.getTask('v2')?.workspacePath).toBe(workspace);
  expect(db.getTask('associated')?.workspacePath).toBe(other);
  db.saveSettings({workspacePath:other});
  db.close();
  db=new FrankensteinDatabase(path.join(root,'data'),other);
  expect(db.getTask(task.id)?.workspacePath).toBe(workspace);
  expect(db.getTask('v2')?.workspacePath).toBe(workspace);
  expect(db.runs.rollback(task.id)).toBe(true);
  expect(db.getTask(task.id)?.workspacePath).toBeUndefined();
});
