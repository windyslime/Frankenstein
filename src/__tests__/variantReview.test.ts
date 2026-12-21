// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {expect,it,beforeEach,afterEach} from 'vitest';
import {FrankensteinDatabase} from '../../server/db';
import {newBoard} from '../../server/lifecycle';
import {digest} from '../../server/runStore';
import {Snapshots,workspaceRevision} from '../../server/snapshots';
import {Recovery} from '../../server/recovery';
import {INITIAL_TASKS} from './initialTasks';
import type {TaskRecord} from '../types/domain';
import {freezeVariants,readVariantReview} from '../../scripts/evaluation/paired/variants';

let home:string,start:string,ws:string,db:FrankensteinDatabase,t:TaskRecord,out:string;
beforeEach(()=>{
  home=fs.mkdtempSync(path.join(os.tmpdir(),'variant-review-'));
  [start,ws,out]=['start','receipt','private'].map(name=>path.join(home,name));
  fs.mkdirSync(start);
  fs.writeFileSync(path.join(start,'base.txt'),'base');
  fs.cpSync(start,ws,{recursive:true});
  db=new FrankensteinDatabase(path.join(home,'db'),ws);
  t={...structuredClone(INITIAL_TASKS[0]),id:'run-private',workspacePath:ws,stream:[],running:false,ledger:[]};
  db.saveTask(t);
  const pool=new Snapshots(ws);
  try{
    const board=t.runtime=newBoard(t,'project text',ws,pool.revision);
    board.profile={arm:'product',disabled:[]};
    board.requirement={version:1,workspace:ws,workspaceRevision:pool.revision,request:'project text',
      acceptance:[],intent:{what:'project text',why:'',how:[],constraints:[],preferences:[]},digest:digest('intent'),
      confirmedAt:new Date().toISOString()};
    db.runs.record(t,'TaskCreated','start');
    const recovery=new Recovery(t,db.runs);
    const candidates=['chosen-private','unpublished-private'].map((id,i)=>{
      const dir=pool.fork();
      fs.writeFileSync(path.join(dir,'entry.txt'),i?'better':'selected');
      const item={dir,authors:['private-author']};
      recovery.save(pool,1,i?'secondary':'main','executed',id,item,pool.diff(dir));
      if(!i){
        pool.publish(dir);
        board.publishedRevision=workspaceRevision(ws);
        recovery.save(pool,1,'published','published',id,item,pool.diff(dir));
      }
      return {id,wave:1,kind:'original' as const,score:90-i,passed:true,blockers:[],checks:[],authors:item.authors,
        tokens:50,costCny:0,durationMs:5,workspaceRevision:workspaceRevision(dir),evidence:[],confidence:1};
    });
    board.state='Completed';
    t.delivery={mode:'compete',tier:'auto',maxWaves:1,selected:candidates[0].id,published:true,candidates};
    db.saveTask(t);
  }finally{pool.close()}
});
afterEach(()=>{db.close();fs.rmSync(home,{recursive:true,force:true})});
const rubric=digest('frozen rubric');
const freeze=()=>freezeVariants(db.dbPath,t.id,start,ws,rubric,out);
const form=()=>JSON.parse(fs.readFileSync(path.join(out,'review','ballot.json'),'utf8'));
it('exports every distinct candidate once without identifiers and scores the separate receipt without replacing the choice',()=>{
  const before=db.getTask(t.id);
  const m=freeze(),ballot=form();
  expect(m.variants).toBe(2);
  expect(m.exactReceipt).toBe(true);
  expect(JSON.stringify(ballot)).not.toMatch(/private|selected|published|author|choice|project text/);
  expect(ballot.rubric).toBe(rubric);
  for(const mark of ballot.marks){
    const dir=path.join(out,'review',mark.code);
    expect(fs.readdirSync(dir).sort()).toEqual(['base.txt','entry.txt']);
    mark.passed=true;
    mark.score=fs.readFileSync(path.join(dir,'entry.txt'),'utf8')==='better'?94:79;
    mark.evidence=digest(mark.code);
  }
  expect(()=>readVariantReview(out,ballot)).toThrow();
  ballot.assessor=digest('anonymous grader');
  ballot.independent=true;
  const result=readVariantReview(out,ballot);
  expect(result.external.delivered).toEqual({score:79,passed:true});
  expect(result.external.candidates.map(c=>c.score).sort()).toEqual([79,94]);
  expect(result.telemetry.published).toBe(workspaceRevision(ws));
  expect(result.selectionLoss).toBe(15);
  expect(readVariantReview(out,ballot)).toEqual(result);
  const replacement=structuredClone(ballot);
  replacement.marks[0].score=100;
  expect(()=>readVariantReview(out,replacement)).toThrow(/封存/);
  expect(()=>freeze()).toThrow();
  expect(()=>readVariantReview(out,{...ballot,marks:ballot.marks.slice(1)})).toThrow();
  expect(()=>readVariantReview(out,{...ballot,rubric:digest('late change')})).toThrow();
  fs.appendFileSync(path.join(out,'review',ballot.marks[0].code,'entry.txt'),'changed');
  expect(()=>readVariantReview(out,ballot)).toThrow();
  expect(db.getTask(t.id)).toEqual(before);
  expect(fs.readFileSync(path.join(ws,'entry.txt'),'utf8')).toBe('selected');
});
it('keeps a different actual receipt instead of rescuing the selected archive',()=>{
  fs.rmSync(path.join(ws,'entry.txt'));
  expect(freeze()).toMatchObject({variants:3,exactReceipt:false});
  expect(form().marks).toHaveLength(3);
});
it('refuses a formal first run, a live run, a foreign base, a bad checkpoint or an output inside the workspace',()=>{
  const b=t.runtime!;
  b.profile={arm:'first',disabled:['memory']};db.saveTask(t);
  expect(freeze).toThrow();
  b.profile={arm:'product',disabled:[]};t.running=true;db.saveTask(t);
  expect(freeze).toThrow();
  t.running=false;db.saveTask(t);
  expect(()=>freezeVariants(db.dbPath,t.id,start,ws,rubric,path.join(ws,'leak'))).toThrow();
  fs.writeFileSync(path.join(start,'base.txt'),'different');
  expect(freeze).toThrow();
  fs.writeFileSync(path.join(start,'base.txt'),'base');
  b.checkpoints[0].digest=digest('wrong');db.saveTask(t);
  expect(freeze).toThrow();
  expect(fs.existsSync(out)).toBe(false);
});

it.runIf(process.platform==='darwin')('freezes two distinct product candidates, scores anonymous trees, and grades the exact publication',async()=>{
  const {selectionControl}=await import('../../scripts/evaluation/selectionControl');
  const trial=await selectionControl();
  expect(trial.record).toMatchObject({inputCount:1,unknown:0,choice:trial.record.published});
  expect(trial.output).toMatchObject({variants:2,exactReceipt:true,loss:0,delivered:{score:100,passed:true}});
  expect(trial.output.results.map(r=>r.passed).sort()).toEqual([false,true]);
  expect(trial.output.results.every(r=>r.observations>=32)).toBe(true);
},30000);
