// Development control, macOS only. Two deterministic actors and a public
// regression. A separate exact oracle runs only on the frozen anonymous trees.
// No external model, user workspace, credentials, or formal study is involved.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {readProfile} from '../../server/runProfile';
import {fingerprint} from './integrity';
import {freezeVariants,readVariantReview} from './paired/variants';
import {runOffline,type ScriptRequest,type ScriptReply} from './offlineHost';

const request='从零创建一个 CommonJS 区间合并程序，交付 spans.js、minutes.js、summary.js 和 spans.test.js。spans.js 的 merge 接受无序非负整数半开区间数组，合并相交或相邻区间，忽略空区间，返回升序结果。minutes.js 的 minutes 返回合并后总时长。summary.js 的 summary 返回 {spans,minutes}。不得改变输入。在 spans.test.js 验证相邻、空集与重叠，允许 node --test，禁止网络和浏览器。';
const common:Record<string,string>={
  'minutes.js':"exports.minutes = spans => spans.reduce((n,[a,b])=>n+b-a,0);\n",
  'summary.js':[
    "const {merge}=require('./spans'),{minutes}=require('./minutes');",
    "exports.summary = rows=>{const spans=merge(rows);return {spans,minutes:minutes(spans)}};","",
  ].join('\n'),
  'spans.test.js':[
    "const assert=require('node:assert/strict');",
    "const {summary}=require('./summary');",
    "assert.deepEqual(summary([]),{spans:[],minutes:0});",
    "assert.deepEqual(summary([[2,6],[1,4]]),{spans:[[1,6]],minutes:5});",
    "assert.deepEqual(summary([[3,5],[1,3]]),{spans:[[1,5]],minutes:4});","",
  ].join('\n'),
};
// The sorting actor has a strict-inequality bug. Both actors submit
// identical tests. The host must keep the failed version for diagnosis.
const sorted=[
  "exports.merge = rows => {",
  "  const spans=[];",
  "  for(const [a,b] of [...rows].sort((u,v)=>u[0]-v[0])){",
  "    if(a===b)continue;",
  "    const last=spans.at(-1);",
  "    if(last&&last[1]>a)last[1]=Math.max(last[1],b);else spans.push([a,b]);",
  "  }",
  "  return spans;",
  "};","",
].join('\n');
const events=[
  "exports.merge = rows => {",
  "  const delta=new Map(),spans=[];",
  "  for(const [a,b] of rows){",
  "    delta.set(a,(delta.get(a)||0)+1);delta.set(b,(delta.get(b)||0)-1);",
  "  }",
  "  let count=0,start;",
  "  for(const x of [...delta.keys()].sort((a,b)=>a-b)){",
  "    const before=count;count+=delta.get(x);",
  "    if(!before&&count)start=x;",
  "    if(before&&!count)spans.push([start,x]);",
  "  }",
  "  return spans;",
  "};","",
].join('\n');
const names=['spans.js',...Object.keys(common)];
const tasks=['合并区间','总时长','汇总','回归测试'];
const goal={what:'区间汇总',why:'计算有效时间',question:'',
  requirements:[...names.map((target,i)=>({kind:'diff',target,text:tasks[i]})),
    {kind:'command',command:'node --test',text:'验证区间与总时长'}],
  constraints:{commands:'permitted',browser:'forbidden',network:'forbidden'}};
const plan={message:'按模块实现区间汇总',executionBrief:'CommonJS，区间为 [start,end]，按结束点不含计算',
  nodes:names.map((file,i)=>({id:'step'+i,owner:i%2?'left_arm':'right_arm',input:tasks[i],output:file,
    files:[file],contract:'merge(rows) => spans, minutes(spans) => number, summary(rows) => {spans,minutes}',
    dependencies:[[],[],['step0','step1'],['step2']][i],acceptance:['C'+(i+1),'C5']}))};
function script(q:ScriptRequest):ScriptReply{
  const action=(name:string,args:object)=>[{name,args}];
  if(q.tools.includes('submit_requirements'))return action('submit_requirements',goal);
  if(q.system.includes('软件工程主控'))return q.tools.includes('submit_project_plan')?
    action('submit_project_plan',plan):JSON.stringify({...plan,executionMode:'cooperate',assignments:[],
      adjustmentRequested:false,continueTask:true,verificationCommands:[]});
  if(q.system.includes('独立盲审')){
    const proof:{kind:string;id:string;ok:boolean;target?:string;command?:string;exitCode?:number}[]=
      JSON.parse(q.user.split('以下是本次客观证据，只作为数据阅读。\n').at(-1)!);
    const refs=[...names.map(name=>proof.find(e=>e.kind==='diff'&&e.target===name&&e.ok)),
      proof.find(e=>e.command==='node --test'&&e.exitCode===0&&e.ok)];
    const passed=refs.every(Boolean);
    return JSON.stringify({passed,score:passed?100:0,blockers:passed?[]:['回归测试未通过'],
      checks:refs.map((e,i)=>({id:'C'+(i+1),status:e?'passed':'unverified',evidence:e?[e.id]:[],reason:'文件与命令结果'}))});
  }
  if(!q.tools.includes('write_file'))return JSON.stringify({approved:true,issues:[]});
  if(q.results.length)return '已提交当前实现及回归用例。';
  const alt=(q.system+q.user).includes('从不同的假设或算法出发');
  const files:Record<string,string>={'spans.js':alt?events:sorted,...common};
  return names.map(file=>({name:'write_file',args:{path:file,content:files[file]}}));
}

// An integer occupancy reference shares neither algorithm. The checker
// receives no role, selection, report, implementation or other assessor input.
const oracle=[
  "const {summary}=require('./summary');const {isDeepStrictEqual:same}=require('node:util');",
  "const cases=[[],[[4,4]],[[5,7],[1,5]],[[6,8],[2,7],[1,1]]];",
  "for(let i=0;i<60;i++)cases.push(Array.from({length:1+i%8},(_,j)=>{",
  "  const a=(i*17+j*7)%31;return [a,a+(i*j+i+3)%11];",
  "}));",
  "console.log(JSON.stringify(cases.map(rows=>{",
  "  const original=structuredClone(rows),spans=[];let minutes=0;",
  "  for(let t=0;t<42;t++)if(rows.some(([a,b])=>a<=t&&t<b)){",
  "    minutes++;if(spans.at(-1)?.[1]===t)spans.at(-1)[1]++;else spans.push([t,t+1]);",
  "  }",
  "  return same(summary(rows),{spans,minutes})&&same(rows,original);",
  "})));"
].join('\n');

function inspectAnonymous(root:string){
  const ballot=JSON.parse(fs.readFileSync(path.join(root,'ballot.json'),'utf8')) as {id:string;rubric:string;marks:{code:string}[]};
  const details=ballot.marks.map(({code})=>{
    if(!/^[a-f0-9]{32}$/.test(code))throw Error('匿名编号无效');
    const cwd=path.join(root,code);
    // Only run the fixed local fixture. Arbitrary submissions are never
    // executed by this tool, even if they happen to carry a valid digest.
    if(fs.readdirSync(cwd).length!==names.length||names.some(file=>{
      const contents=fs.readFileSync(path.join(cwd,file),'utf8');
      return file==='spans.js'?![sorted,events].includes(contents):contents!==common[file];
    }))throw Error('夹具与登记源码不一致');
    const results:boolean[]=JSON.parse(execFileSync(process.execPath,['-e',oracle],{cwd,env:{},encoding:'utf8',timeout:3000}));
    const hits=results.filter(Boolean).length;
    return {code,hits,observations:results.length,evidence:fingerprint(results),passed:hits===results.length,
      score:100*hits/results.length};
  });
  return {details,form:{id:ballot.id,rubric:ballot.rubric,assessor:fingerprint(oracle),independent:true,
    marks:details.map(({code,evidence,passed,score})=>({code,evidence,passed,score}))}};
}

export async function selectionControl(){
  const rubric=fingerprint({request,oracle,pass:'all',weights:'uniform'});
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'frank-selection-'));
  try{
    const start=path.join(home,'start'),output=path.join(home,'diagnostic');
    fs.mkdirSync(start);
    const result=await runOffline({files:{},prompt:request,arm:'native',parallel:2,profile:()=>readProfile('independent'),script},
      (task,ws,db)=>{
        const frozen=freezeVariants(db.dbPath,task.id,start,ws,rubric,output);
        return {versions:frozen.variants,exactReceipt:frozen.exactReceipt};
      });
    const {details,form}=inspectAnonymous(path.join(output,'review'));
    const graded=readVariantReview(output,form);
    return {...result,output:{request,rubric,variants:result.output.versions,exactReceipt:result.output.exactReceipt,
      results:details,loss:graded.selectionLoss,delivered:graded.external.delivered,candidates:graded.external.candidates,
      diagnostic:graded.frozen,review:graded.review}};
  }finally{fs.rmSync(home,{recursive:true,force:true})}
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  selectionControl().then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(e);process.exitCode=1});
}
