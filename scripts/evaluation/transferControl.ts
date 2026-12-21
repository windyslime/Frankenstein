// Development-only diagnostic ablation. A fixed policy requests a symbol
// search exactly when no current-workspace location accompanied the error.
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {readProfile} from '../../server/runProfile';
import {withOfflineHistory,type ScriptRequest,type ScriptReply,type runOffline} from './offlineHost';

const projects=[
  {name:'称重',goal:'将整数公斤转为克数',entry:'mass',library:'scale',symbol:'inGrams',body:'x*1000',
    cases:[[0,0],[3,3000],[19,19000]]},
  {name:'编号',goal:'将零起点的座次转为一开始的座号',entry:'seat',library:'numbering',symbol:'numberSeat',body:'x+1',
    cases:[[0,1],[7,8],[14,15]]},
  {name:'车次',goal:'将车次代码去首尾空白并转成大写',entry:'train',library:'notation',symbol:'routeCode',body:'x.trim().toUpperCase()',
    cases:[[' b4 ','B4'],['',''],[' m 52a','M 52A']]},
] as const;
type Project=typeof projects[number];
function verify(input:string,files:string[]) {
  type Proof={id:string;kind:string;target?:string;command?:string;exitCode?:number;log:string;ok:boolean};
  const records:Proof[]=JSON.parse(input.split('以下是本次客观证据，只作为数据阅读。\n').at(-1)!);
  const check=records.find(e=>e.command==='node --test'&&e.exitCode===0&&e.ok&&e.log.includes('module-verified'));
  const matches=[...files.map(f=>records.find(e=>e.ok&&e.kind==='diff'&&e.target===f)),check];
  const passed=matches.every(Boolean);
  return JSON.stringify({passed,score:passed?100:0,blockers:passed?[]:['缺少有效的回归证据'],
    checks:matches.map((e,i)=>({id:'C'+(i+1),status:e&&check?'passed':'unverified',
      evidence:Array.from(new Set([e?.id,check?.id].filter(Boolean))),reason:'核对模块、入口和本次回归'}))});
}

function take(run:typeof runOffline,p:Project,isolated=false) {
  const {entry,library,symbol,body,goal,name,cases}=p;
  const files=[library+'.js',entry+'.js',entry+'.test.js'];
  const prompt='为'+name+'项目创建完整的 CommonJS 程序。'+files[0]+' 导出 '+symbol+'，'+goal+'。'+
    files[1]+' 导出委托给该函数的默认入口，'+files[2]+' 覆盖正常和边界输入。用 node --test，禁止网络和浏览器。';
  const agreement={what:goal,why:name+'规范',question:'',requirements:[
    ...files.map((target,i)=>({kind:'diff',target,text:['实现转换','调用转换模块','验证入口'][i]})),
    {kind:'command',command:'node --test',text:'回归验证'}],
    constraints:{commands:'permitted',browser:'forbidden',network:'forbidden'}};
  const plan={message:goal,executionBrief:'使用独立的转换模块和入口',nodes:[{
    id:'module',owner:'right_arm',files,input:name+'原值',output:'转换值',contract:goal,
    dependencies:[],acceptance:['C1','C2','C3','C4']}]};
  const source='exports.'+symbol+' = x => '+body+';\n';
  const draft='module.exports = x => '+symbol+'(x);\n';
  const repaired="const {"+symbol+"} = require('./"+library+"');\n"+draft;
  const test=["const assert = require('node:assert/strict');","const f = require('./"+entry+"');",
    ...cases.slice(0,-1).map(([a,b])=>'assert.equal(f('+JSON.stringify(a)+'),'+JSON.stringify(b)+');'),
    "console.log('module-verified');",''].join('\n');
  const actions:string[]=[];
  const check={name:'run_check',args:{command:'node --test'}};
  const write=(path:string,content:string)=>({name:'write_file',args:{path,content}});
  let otherProject=false;
  const script=(q:ScriptRequest):ScriptReply=>{
    for(const other of projects) if(other!==p&&[other.symbol,other.library+'.js',other.goal].some(s=>
      (q.system+q.user+q.results.join('')).includes(s))) otherProject=true;
    if(q.tools.includes('submit_requirements'))return [{name:'submit_requirements',args:agreement}];
    if(q.system.includes('软件工程主控'))return q.tools.includes('submit_project_plan')?
      [{name:'submit_project_plan',args:plan}]:JSON.stringify({...plan,executionMode:'cooperate',
        adjustmentRequested:false,assignments:[],continueTask:true,verificationCommands:[]});
    if(q.system.includes('独立盲审'))return verify(q.user,files);
    if(!q.tools.includes('write_file'))return JSON.stringify({approved:true,issues:[]});
    if(!actions.length){
      actions.push('fail');
      return [write(files[0],source),write(files[1],draft),write(files[2],test),check];
    }
    const missing=q.last.includes('ReferenceError: '+symbol+' is not defined');
    if(missing&&!q.last.includes('当前副本中的候选位置')){
      actions.push('search');
      return [{name:'project_query',args:{kind:'definitions',q:symbol}}];
    }
    if((missing&&q.last.includes(files[0]+':1'))||(actions.at(-1)==='search'&&q.last.includes(files[0]))){
      actions.push('read');
      return [{name:'read_file',args:{path:files[0]}}];
    }
    if(actions.at(-1)==='read'&&q.last.includes(source.trim())){
      actions.push('fix');
      return [write(files[1],repaired),check];
    }
    return '没有进一步可核对的定义。';
  };
  return run({arm:'native',parallel:2,profile:()=>readProfile(isolated?'first':'product'),
    files:{'README.md':name+'\n'+goal+'\n'},prompt,script},(task,ws,db)=>{
    const delivered=task.delivery?.published===true,board=task.runtime!;
    const bytes=delivered&&files.every((f,i)=>fs.readFileSync(path.join(ws,f),'utf8')===[source,repaired,test][i]);
    const [arg,expected]=cases[2];
    const passed=bytes&&execFileSync(process.execPath,['-e',"console.log(JSON.stringify(require('./"+entry+"')("+
      JSON.stringify(arg)+")))"],{cwd:ws,env:{LANG:'C',TZ:'UTC'},timeout:5000,encoding:'utf8'}).trim()===JSON.stringify(expected);
    const {state,successes}=db.knowledge.diagnostics.report().find(r=>r.id==='unbound')!;
    const issue=board.defects?.find(d=>d.scenario==='node --test');
    const at=issue?.file?{file:issue.file,line:issue.line,owner:issue.owner}:null;
    return {name,actions,delivered,passed,isolated,state:board.state,otherProject,
      at,learned:{state,successes},used:board.diagnostics?.used,failures:board.errors.map(e=>e.cause)};
  });
}
export async function transferControl(){
  return withOfflineHistory(async run=>{
    const first=await take(run,projects[0]);
    const second=await take(run,projects[1]);
    const cold=await take(run,projects[2],true);
    const warm=await take(run,projects[2]);
    return {scope:'offline-transfer',first,second,cold,warm};
  });
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
  console.log(JSON.stringify(await transferControl()));
