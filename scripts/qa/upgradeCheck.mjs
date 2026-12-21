// Cross-version drill. Never opens a user's profile. Uses precisely the
// locally frozen development tree, with no external Git or model transport.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

const prior='11098758d957d9d342effc029c42209c77eddb0c';
if(process.argv.length!==2)throw Error('Use node scripts/qa/upgradeCheck.mjs without arguments');
const repo=fileURLToPath(new URL('../../',import.meta.url));
const stage=path.join(repo,'.release-work');
fs.mkdirSync(stage,{recursive:true});
const root=fs.mkdtempSync(path.join(stage,'upgrade-'));
const work=path.join(root,'work'),data=path.join(root,'data'),old=path.join(root,'original');
const db=path.join(data,'frankenstein.db'),backup=path.join(root,'before.db');
const env={PATH:process.env.PATH,HOME:root,TMPDIR:root,FRANKENSTEIN_DATA_DIR:data,FRANKENSTEIN_DISABLE_KEYCHAIN:'1',
  GIT_ALLOW_PROTOCOL:'',GIT_NO_LAZY_FETCH:'1'};
const source=`
import {FrankensteinDatabase} from './server/db.ts';
import {newBoard} from './server/lifecycle.ts';
import {workspaceRevision} from './server/snapshots.ts';
import {INITIAL_TASKS} from './src/__tests__/initialTasks.ts';
import assert from 'node:assert/strict';
const ws=process.argv[1];
const db=new FrankensteinDatabase(process.env.FRANKENSTEIN_DATA_DIR,ws);
const operation='model/execute/1/main/2/workbuddy-gateway:hy4flash-free';
try{
  if(process.argv[2]==='seed'){
    const fixture={...structuredClone(INITIAL_TASKS[0]),id:'fixture',title:'local copy',stream:[],ledger:[],turnCount:0,
      workspacePath:ws,workflowVersion:2,coordinatorModelId:null,paused:false,running:false};
    db.saveTask(fixture);
    const job={...fixture,id:'interrupted'};
    db.saveTask(job);
    const b=job.runtime=newBoard(job,'check before continuing',ws,workspaceRevision(ws));
    db.runs.record(job,'TaskCreated','start');
    db.runs.record(job,'StateChanged','read',{next:'Understanding'});
    db.runs.begin(b.runId,'applied',{id:1});
    db.runs.settle(b.runId,'applied','done',{ok:true});
    db.runs.begin(b.runId,operation,{id:2});
    db.runs.put(b.runId,'prior-evidence',{revision:b.workspaceRevision});
  }else{
    const t=db.getTask('interrupted'),b=t.runtime;
    assert.equal(b.state,'Paused');
    assert.deepEqual(b.recovery.unresolved,[operation]);
    assert.deepEqual(db.runs.begin(b.runId,'applied',{id:1}),{replay:true,result:{ok:true}});
    assert.throws(()=>db.runs.begin(b.runId,operation,{id:2}));
    assert.equal(db.runs.get(b.runId,'prior-evidence').revision,workspaceRevision(ws));
    assert.equal(db.runs.events(t.id).filter(e=>e.type==='TaskInterrupted').length,1);
  }
}finally{db.close()}
`;
const run=(cwd,action)=>execFileSync(process.execPath,['--import','tsx','--input-type=module','-e',source,work,action],
  {env,cwd,encoding:'utf8',timeout:30000});
const migrate=(...args)=>JSON.parse(execFileSync(process.execPath,['--import','tsx','scripts/qa/migrate.ts',...args,'--db',db,'--json'],
  {env,cwd:repo,encoding:'utf8',timeout:30000}));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function observe(){
  const sql=new DatabaseSync(db,{readOnly:true});
  try{
    assert.equal(sql.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    const fixture=sql.prepare("SELECT record_json FROM tasks WHERE id='fixture'").get();
    return {untouched:sha(fixture.record_json),
      history:sha(JSON.stringify(sql.prepare('SELECT * FROM run_events ORDER BY seq').all())),
      tables:sql.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r=>r.name),
      tasks:sql.prepare('SELECT COUNT(*) n FROM tasks').get().n,
      ops:sql.prepare('SELECT state FROM run_operations ORDER BY op_key').all().map(r=>r.state)};
  }finally{sql.close()}
}
try{
  fs.mkdirSync(old);fs.mkdirSync(work);
  fs.writeFileSync(path.join(work,'value.json'),'{"count":7}\n');
  const input=execFileSync('git',['archive','--format=tar',prior,'--','server','src','tsconfig.json','package.json'],
    {cwd:repo,env,maxBuffer:80_000_000});
  execFileSync('tar',['-xf','-'],{input,cwd:old,env});
  run(old,'seed');
  const before=observe();
  assert.deepEqual(before.ops,['done','pending']);
  const saved=migrate('backup','--out',backup);
  assert.equal(saved.sha256,sha(fs.readFileSync(backup)));
  run(repo,'upgrade');
  const next=observe();
  assert.equal(next.tasks,before.tasks);
  assert.equal(next.untouched,before.untouched);
  assert.deepEqual(next.ops,['done','unknown']);
  run(repo,'reopen');
  assert.deepEqual(observe(),next);
  const added=next.tables.filter(n=>!before.tables.includes(n));
  const restored=migrate('restore','--backup',backup,'--confirm','--sha256',saved.sha256);
  assert.ok(restored.restored);
  assert.equal(sha(fs.readFileSync(db)),saved.sha256);
  assert.deepEqual(observe(),before);
  run(old,'verify');
  assert.equal(observe().untouched,before.untouched);
  assert.equal(fs.readFileSync(path.join(work,'value.json'),'utf8'),'{"count":7}\n');
  console.log(JSON.stringify({scope:'isolated-upgrade',prior,tasks:before.tasks,added,backup:saved.sha256,
    original:before.ops,upgraded:next.ops,unchanged:true,reopens:2,interruptions:1,restored:true,rollbackOpened:true,requests:0}));
}finally{fs.rmSync(root,{force:true,recursive:true})}
