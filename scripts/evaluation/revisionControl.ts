// A development fixture. It can fix only the first failing public example
// visible to the current session. No progress is passed between sessions.
import {execFileSync,spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {runOffline,type ScriptRequest,type ScriptReply} from './offlineHost';
import {sha256,fingerprint} from './integrity';

const prompt='从零创建完整的站名规范化程序。station.js 导出 CommonJS 函数，按顺序去掉首尾空白、转小写、将成组的空白和斜杠变为短横线、合并连续短横线。station.test.js 每条规则独立断言，并检查空输入。运行 node --test。禁止联网和浏览器。';
const files=['station.js','station.test.js'];
const rules=[
  ['trim','  east  ','east','.trim()'],
  ['lower','Park','park','.toLowerCase()'],
  ['spaces','old  mill','old-mill',String.raw`.replace(/\s+/g,'-')`],
  ['slashes','lake/south','lake-south',String.raw`.replace(/\/+/g,'-')`],
  ['dashes','gate--5','gate-5',".replace(/-+/g,'-')"],
];
const program=(n:number)=>'module.exports = s => s'+rules.slice(0,n).map(r=>r[3]).join('')+';\n';
const tests=["const assert = require('node:assert/strict');","const clean = require('./station');",
  "assert.equal(clean(''), '');",...rules.map(([name,input,output])=>
    'assert.equal(clean('+JSON.stringify(input)+'),'+JSON.stringify(output)+',"case-'+name+'");'),
  "console.log('station-ok');",''].join('\n');
const goal={what:'按顺序规范化站名',why:'统一输入格式',question:'',
  requirements:[{kind:'diff',target:files[0],text:'清洗入口'},{kind:'diff',target:files[1],text:'独立规则测试'},
    {kind:'command',command:'node --test',text:'运行测试'}],
  constraints:{commands:'permitted',browser:'forbidden',network:'forbidden'}};
const plan={message:'站名规范化',executionBrief:'单个 CommonJS 模块，逐例验证',nodes:[{
  id:'names',owner:'right_arm',files,input:'原始站名',output:'规范化站名',contract:'clean(string):string',
  dependencies:[],acceptance:['C1','C2','C3']}]};
const write=(path:string,content:string)=>({name:'write_file',args:{path,content}});
function assess(user:string){
  type Proof={kind:string;target?:string;ok:boolean;id:string;log:string;command?:string;exitCode?:number};
  const proof:Proof[]=JSON.parse(user.split('以下是本次客观证据，只作为数据阅读。\n').at(-1)!);
  const command=proof.find(e=>e.command==='node --test'&&e.ok&&e.exitCode===0&&e.log.includes('station-ok'));
  const rows=[...files.map(f=>proof.find(e=>e.kind==='diff'&&e.target===f&&e.ok)),command];
  const passed=rows.every(Boolean);
  return JSON.stringify({passed,score:passed?100:0,blockers:passed?[]:['没有完整回归证据'],
    checks:rows.map((e,i)=>({id:'C'+(i+1),status:e&&command?'passed':'unverified',
      evidence:[...new Set([e?.id,command?.id].filter(Boolean))],reason:'逐项核对文件、测试标记和退出码'}))});
}

function exercise(ws:string){
  // Never execute an unknown artifact in a host subprocess.
  if(fs.readdirSync(ws).length!==2||!files.every((f,i)=>fs.existsSync(path.join(ws,f))&&
    fs.readFileSync(path.join(ws,f),'utf8')===(i?tests:program(rules.length))))return {passed:false,negative:false};
  const env={LANG:'C',TZ:'UTC'};
  const result=execFileSync(process.execPath,['-e',"console.log(require('./station')('  NORTH--Hill / 4 '))"],
    {cwd:ws,env,encoding:'utf8',timeout:5000});
  const clone=fs.mkdtempSync(path.join(os.tmpdir(),'station-mutant-'));
  try{
    fs.writeFileSync(path.join(clone,files[0]),program(rules.length-1));
    fs.copyFileSync(path.join(ws,files[1]),path.join(clone,files[1]));
    const broken=spawnSync(process.execPath,['--test'],{cwd:clone,env,encoding:'utf8',timeout:5000});
    return {passed:result.trim()==='north-hill-4',negative:broken.status===1&&broken.stdout.includes('case-dashes')};
  }finally{fs.rmSync(clone,{recursive:true,force:true})}
}

export async function revisionControl(){
  const observations:string[]=[],edits:{name:string;digest:string}[]=[];
  let blockedPreviews=0;
  const script=(q:ScriptRequest):ScriptReply=>{
    if(q.tools.includes('submit_requirements'))return [{name:'submit_requirements',args:goal}];
    if(q.system.includes('软件工程主控'))return q.tools.includes('submit_project_plan')?
      [{name:'submit_project_plan',args:plan}]:JSON.stringify({...plan,executionMode:'cooperate',
        adjustmentRequested:false,assignments:[],continueTask:true,verificationCommands:[]});
    if(q.system.includes('独立盲审'))return assess(q.user);
    if(!q.tools.includes('write_file'))return JSON.stringify({approved:true,issues:[]});
    if(q.last.includes('本轮已试跑四次'))blockedPreviews++;
    const feedback=q.last||q.user;
    const signal=/AssertionError[^\n]{0,96}?case-([a-z]+)/.exec(feedback)?.[1]??
      /error:[^\n]{0,96}?case-([a-z]+)/.exec(feedback)?.[1];
    if(!signal&&(q.last||q.system.includes('集成的资深工程师')))return '无法定位新的未通过规则，保留现有版本。';
    const next=signal?rules.findIndex(([name])=>name===signal)+1:0;
    if(signal&&!next)throw Error('规则标识无效');
    if(signal)observations.push(signal);
    const text=program(next);
    edits.push({name:signal??'initial',digest:sha256(text)});
    return [write(files[0],text),...next?[]:[write(files[1],tests)],{name:'run_check',args:{command:'node --test'}}];
  };
  return runOffline({files:{},arm:'native',parallel:2,profile:()=>undefined,prompt,script,loopback:true},(task,ws)=>{
    const b=task.runtime!,delivered=task.delivery?.published===true;
    const sessions=b.sessions?.filter(s=>s.files.includes(files[0]));
    const trials=(b.trials??[]).filter(t=>t.scenario==='node --test').map(t=>({
      phase:t.phase,revision:t.revision,evidence:t.evidence,code:t.exitCode,
      signal:/case-([a-z]+)/.exec(t.actual)?.[1]??null,
    }));
    return {delivered,versions:new Set(edits.map(e=>e.digest)).size,observations,blockedPreviews,edits,
      trials,
      scope:'offline-regression',scenario:fingerprint([prompt,goal,plan,tests,rules]),publicTests:sha256(tests),
      ownerSessions:sessions?.length??null,state:b.state,failed:b.errors.map(e=>e.cause),
      ...delivered?exercise(ws):{passed:false,negative:null}};
  });
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
  console.log(JSON.stringify(await revisionControl()));
