// Offline mechanical fixture. No participant, real identity, call or score.
// Only the standalone copy beside study.mjs is intended for direct use.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {run} from './study.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'assessor-self-check-'));
const local=name=>path.join(root,name);
const hash=text=>createHash('sha256').update('fixture-only-'+text).digest('hex');
function file(name,value){
  fs.writeFileSync(local(name),typeof value==='string'?value:JSON.stringify(value),{flag:'wx'});
  return local(name);
}
try{
  const prompt=file('request','offline check');
  const work=local('base'),vault=local('records');
  fs.mkdirSync(work);
  const {plan}=run(['template']);
  const [task]=plan.tasks;
  Object.assign(plan,{version:'fixture-only',purpose:'upgrade',environment:hash('host'),allowed:hash('permissions'),
    review:hash('procedure'),budget:hash('time'),custodian:hash('keeper')});
  Object.assign(plan.design,{sd:19,win:.68,lift:11});
  plan.profiles=[false,false].map((team,i)=>({...plan.profiles[0],team,runner:'inert-fixture-'+i,
    source:hash('code'+i),artifact:hash('build'+i),prompts:hash('instructions'+i),settings:hash('settings'+i)}));
  Object.assign(task,{family:hash('family'),repository:hash('origin'),prompt:run(['file',prompt]),
    base:run(['tree',work]),rubric:hash('blank')});
  const {id}=run(['register',vault,file('plan',plan)]);
  const act=(op,...args)=>run([op,vault,id,...args]);
  const [{order}]=act('order');
  for(const side of order){
    const dir=local('isolated-'+side),index=String(side);
    act('issue',task.id,index,prompt,work,dir);
    assert.deepEqual(fs.readdirSync(dir).sort(),['request.txt','work']);
    const bytes=path.join(dir,'work');
    fs.writeFileSync(path.join(bytes,'sample'),String(side));
    act('submit',task.id,index,bytes);
    fs.writeFileSync(path.join(bytes,'sample'),'replacement');
    assert.throws(()=>act('submit',task.id,index,bytes));
    const row=act('forms',task.id).receipts[side];
    Object.assign(row,{configuration:run(['fingerprint',file('profile-'+side,plan.profiles[side])]),
      environment:plan.environment,allowed:plan.allowed,budget:plan.budget,base:task.base,prompt:task.prompt,
      state:'submitted',identity:true,isolated:true,selection:hash('fixture'),log:hash('fixture-log'),users:1,help:0});
    Object.assign(row.counters,{calls:0,retries:0,peak:0});
    act('receive',file('receipt-'+side,row));
  }
  act('lock',file('missing',[]));
  const {grade}=act('forms',task.id);
  Object.assign(grade,{authority:hash('fixture-assessor'),frozenAt:Date.now()});
  for(const item of grade.results)Object.assign(item,{runnable:true,mandatory:true,hidden:hash('inert')});
  for(const [i,vote] of grade.reviewers.entries()){
    const dir=local('anonymous-'+i);
    act('ballot',task.id,String(i),dir);
    const read=(round,letter)=>fs.readFileSync(path.join(dir,round,letter,'sample'),'utf8');
    assert.equal(read('1','A'),String(vote.first));
    assert.equal(read('1','A'),read('2','B'));
    assert.equal(read('1','B'),read('2','A'));
    assert.notEqual(read('1','A'),read('1','B'));
    Object.assign(vote,{reviewer:hash('inert-reviewer-'+i),independent:true,reason:hash('equal-'+i)});
    for(const mark of vote.rounds.flat())Object.assign(mark,{values:Array(5).fill(50),evidence:hash('placeholder')});
  }
  act('grade',file('grade',grade));
  const {analysis,formal,rows}=act('report');
  assert.equal(formal,false);
  assert.equal(analysis.overall.ties,1);
  console.log(JSON.stringify({fixture:true,formal,deliveries:rows[0].packages.length,ties:analysis.overall.ties,
    reversed:true,replaced:false}));
}finally{fs.rmSync(root,{recursive:true,force:true})}
