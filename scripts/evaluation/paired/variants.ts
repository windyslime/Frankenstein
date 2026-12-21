// Independent diagnostics for development builds only. No tool, prompt,
// model, grading script or terminal output is restored into the review tree.
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import {Snapshots,workspaceRevision} from '../../../server/snapshots';
import {archivedCandidate} from '../../../server/recovery';
import type {TaskRecord} from '../../../src/types/domain';
import {fingerprint,seal,openSeal,writeOnce} from '../integrity';
import {telemetry,type Telemetry} from './development';
import {archiveTree,copy,emit} from './custody';
import {digest,ensure,exact,unique} from './registration';

type Key={id:string;rubric:string;data:Telemetry;delivered:string|null;trees:{code:string;hash:string;revisions:string[]}[]};
type Mark={code:string;passed:boolean|null;score:number|null;evidence:string};
type Form={id:string;rubric:string;independent:boolean;assessor:string;marks:Mark[]};
const token=()=>randomUUID().replaceAll('-','');
const disjoint=(a:string,b:string)=>a!==b&&!a.startsWith(b+path.sep)&&!b.startsWith(a+path.sep);
const review=(root:string)=>path.join(root,'review');
const keyFile=(root:string)=>path.join(root,'private.json');

export function freezeVariants(file:string,id:string,start:string,received:string,rubric:string,output:string){
  const db=new DatabaseSync(file,{readOnly:true});
  let pool:Snapshots|undefined;
  try{
    db.exec('BEGIN');
    const raw=db.prepare('SELECT record_json FROM tasks WHERE id=?').get(id);
    ensure(raw&&digest(rubric),'缺少已冻结的量表或任务');
    const task=JSON.parse(String(raw.record_json)) as TaskRecord;
    const b=task.runtime;
    ensure(b&&b.profile&&['one','independent','single','product'].includes(b.profile.arm)&&!task.running&&
      ['Failed','Completed','PartiallyCompleted'].includes(b.state)&&!b.recovery&&b.requirement,'仅处理已结束的显式开发对照');
    const pending=db.prepare("SELECT 1 FROM run_operations WHERE run_id=? AND state IN ('pending','unknown')").get(b.runId);
    const data=telemetry(task,[]);
    ensure(!pending&&!data.unknown&&data.candidates.length>0,'缺少候选或仍有未决操作');
    const shipped=received!=='-';
    ensure(shipped===!!data.published&&!!data.published===!!task.delivery?.published,'实际交付目录与发布记录不符');
    const target=path.join(fs.realpathSync(path.dirname(output)),path.basename(output));
    const reserved=[start,path.dirname(file),...(shipped?[received]:[])];
    if(fs.existsSync(b.workspace))reserved.push(b.workspace);
    ensure(reserved.every(root=>disjoint(fs.realpathSync(root),target)),'导出目录与原始材料重叠');
    archiveTree(start);
    pool=new Snapshots(start,data.base);
    const trees=new Map<string,{dir:string;code:string;revisions:string[]}>();
    function add(dir:string,revision?:string){
      const hash=archiveTree(dir);
      const entry=trees.get(hash)??{dir,code:token(),revisions:[]};
      if(revision)entry.revisions.push(revision);
      // Identical receipts are evaluated once. In that case show the
      // received bytes, never a restored internal version of those bytes.
      else entry.dir=dir;
      trees.set(hash,entry);
      return entry.code;
    }
    const query=db.prepare('SELECT payload FROM run_checkpoints WHERE run_id=? AND checkpoint_id=?');
    const reader={readCheckpoint:(run:string,cp:string)=>query.get(run,cp)?.payload as Uint8Array|undefined};
    for(const {revision} of data.candidates){
      const draft=task.delivery!.candidates.find(c=>c.workspaceRevision===revision)!;
      const restored=archivedCandidate(b,reader,pool,draft.id);
      ensure(workspaceRevision(restored.dir)===revision,'候选与实存版本不符');
      add(restored.dir,revision);
    }
    const delivered=shipped?add(received):null;
    const key:Key={id:token(),rubric,data,delivered,trees:[...trees.entries()].map(([hash,t])=>
      ({code:t.code,hash,revisions:t.revisions})).sort((a,b)=>a.code.localeCompare(b.code))};
    const exactReceipt=delivered?key.trees.find(row=>row.code===delivered)!.revisions.includes(data.published!):null;
    emit(target,dir=>{
      const work=review(dir);
      fs.mkdirSync(work,{mode:0o700});
      for(const row of key.trees)copy(trees.get(row.hash)!.dir,path.join(work,row.code),row.hash);
      writeOnce(path.join(work,'ballot.json'),{id:key.id,rubric,assessor:null,independent:null,
        marks:key.trees.map(row=>({code:row.code,score:null,passed:null,evidence:null}))});
      seal(keyFile(dir),key);
    });
    return {scope:'development',id:key.id,frozen:fingerprint(key),variants:key.trees.length,exactReceipt};
  }finally{pool?.close();db.close()}
}

export function readVariantReview(root:string,form:Form){
  const key=openSeal<Key>(keyFile(root));
  exact(form,'id rubric assessor independent marks');
  ensure(form.id===key.id&&form.rubric===key.rubric&&form.independent===true&&digest(form.assessor)&&
    Array.isArray(form.marks)&&form.marks.length===key.trees.length&&unique(form.marks.map(m=>m.code)),
    '评审身份、材料、量表或样本数量不匹配');
  const grades=new Map<string,{passed:boolean|null;score:number|null}>();
  for(const row of key.trees){
    const mark=form.marks.find(m=>m.code===row.code);
    ensure(/^[a-f0-9]{32}$/.test(row.code)&&mark&&archiveTree(path.join(review(root),row.code))===row.hash,
      '盲评包与冻结版本不一致');
    exact(mark,'code passed score evidence');
    ensure(digest(mark.evidence)&&(mark.passed===null||typeof mark.passed==='boolean')&&
      (mark.score===null||Number.isFinite(mark.score)&&mark.score>=0&&mark.score<=100),'缺少证据或分数错误');
    grades.set(row.code,{score:mark.score,passed:mark.passed});
  }
  const candidates=key.trees.flatMap(t=>t.revisions.map(revision=>({revision,...grades.get(t.code)!})));
  const selected=candidates.find(c=>c.revision===key.data.choice);
  const loss=selected?.score!=null&&candidates.every(c=>c.score!==null)?
    Math.max(...candidates.map(c=>c.score!))-selected.score:null;
  const result={scope:'development',frozen:fingerprint(key),review:fingerprint(form),selectionLoss:loss,telemetry:key.data,
    external:{independent:true,frozen:true,delivered:key.delivered?grades.get(key.delivered)!:null,candidates}};
  const file=path.join(root,'graded.json');
  if(fs.existsSync(file)){
    ensure(fingerprint(openSeal(file))===fingerprint(result),'已封存第一份诊断，不允许替换');
  }else seal(file,result);
  return result;
}
