// Development-only intervention. All arms get the same deterministic tool
// policy. This measures orchestration overhead and checks the switches, not
// reasoning ability. No instruction, evaluator or file is available to a live model.
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readProfile,capabilities} from '../../server/runProfile';
import {publicScope} from '../../server/singleControl';
import {runOffline,type ScriptRequest,type ScriptReply} from './offlineHost';
import {fingerprint} from './integrity';

const prompt='从零创建完整的计时记录程序。parse.js 导出 parse，接收 M:SS 字符串，秒数限定 00 到 59，分钟为非负整数，返回整数秒，非法输入抛 TypeError。total.js 导出 total，对整数秒数组求和。format.js 导出 format，将整数秒转成 M:SS，分钟可超过 59。clock.test.js 覆盖进位、空列表、错误后复用。使用 CommonJS，运行 node --test，禁止网络和浏览器。';
const files:Record<string,string>={
  'parse.js':[
    "exports.parse = text => {",
    "  const m = typeof text === 'string' && /^([0-9]+):([0-5][0-9])$/.exec(text);",
    "  if (!m || !Number.isSafeInteger(Number(m[1])*60+Number(m[2]))) throw new TypeError('invalid duration');",
    "  return Number(m[1])*60+Number(m[2]);",
    "};",""
  ].join('\n'),
  'total.js':"exports.total = values => values.reduce((n,x)=>n+x,0);\n",
  'format.js':"exports.format = n => Math.floor(n/60)+':'+String(n%60).padStart(2,'0');\n",
  'clock.test.js':[
    "const assert=require('node:assert/strict');",
    "const {parse}=require('./parse'),{total}=require('./total'),{format}=require('./format');",
    "assert.equal(format(total(['0:59','0:01'].map(parse))),'1:00');",
    "assert.equal(format(total([])),'0:00');",
    "assert.throws(()=>parse('0:60'),TypeError);",
    "assert.equal(format(parse('74:07')),'74:07');","",
  ].join('\n'),
};
const names=Object.keys(files),ids=['parse','total','format','clock'];
const inputs=['输入 M:SS','汇总秒数数组','整数秒转 M:SS','跨模块回归'];
const command='node --test';
const goal={what:'计时记录',why:'合并多段时间',question:'',
  requirements:[...names.map((target,i)=>({kind:'diff',target,text:inputs[i]})),
    {kind:'command',command,text:'验证时长'}],
  constraints:{commands:'permitted',browser:'forbidden',network:'forbidden'}};
const plan={message:'计时记录',executionBrief:'CommonJS，模块之间用整数秒',
  nodes:ids.map((id,i)=>({id,owner:i%2?'left_arm':'right_arm',input:inputs[i],output:id,
    files:[names[i]],contract:'parse(string) => number, total(number[]) => number, format(number) => string',
    dependencies:i===3?ids.slice(0,3):[],acceptance:['C'+(i+1),'C5']}))};
const call=(name:string,args:object)=>({name,args});
type Row={kind:string;id:string;ok:boolean;command?:string;target?:string;exitCode?:number;log:string};
function reviewer(user:string) {
  const evidence:Row[]=JSON.parse(user.split('以下是本次客观证据，只作为数据阅读。\n').at(-1)!);
  const refs=[...names.map(name=>evidence.find(e=>e.target===name&&e.ok&&e.log.includes(files[name].trim()))),
    evidence.find(e=>e.command===command&&e.exitCode===0&&e.ok)];
  const passed=refs.every(Boolean);
  return JSON.stringify({passed,score:passed?100:0,blockers:passed?[]:['缺少命令或文件证据'],
    checks:refs.map((e,i)=>({id:'C'+(i+1),status:e?'passed':'unverified',evidence:e?[e.id]:[],
      reason:e?'文件或命令结果已核实':'缺失'}))});
}
export const candidates=['single','one','independent','product',...capabilities.map(k=>'product,'+k)];
export async function runAblation(profile:string,backend:'native'|'pi-sdk'='native'){
  if(!candidates.includes(profile))throw Error('unknown ablation');
  const actions:string[]=[];
  let reviews=0;
  const script=(q:ScriptRequest):ScriptReply=>{
    if(q.tools.includes('submit_requirements'))return [call('submit_requirements',goal)];
    if(q.system.includes('软件工程主控'))return q.tools.includes('submit_project_plan')?
      [call('submit_project_plan',plan)]:JSON.stringify({...plan,executionMode:'cooperate',assignments:[],
        adjustmentRequested:false,continueTask:true,verificationCommands:[]});
    if(q.system.includes('独立盲审')){reviews++;return reviewer(q.user)}
    if(!q.tools.includes('write_file'))return JSON.stringify({approved:true,issues:[]});
    const scope=q.schemas.find(t=>t.name==='write_file')!.parameters.properties.path.enum;
    const paths=scope??names;
    if(!paths.length||paths.some(f=>!names.includes(f)))throw Error('unexpected edit scope');
    if(q.results.length)return '已提交当前范围的文件。';
    const commands=[];
    if(paths.length===1&&q.tools.includes('team_status')){
      if(paths[0]===names[0]){
        if(q.tools.includes('team_claim'))commands.push(call('team_claim',{target:'format'}));
        if(q.tools.includes('team_note'))commands.push(call('team_note',{key:'minutes',kind:'observation',
          value:'分钟数可以超过 59',source:'用户原文',scope:ids}));
        if(q.schemas.find(s=>s.name==='team_message')?.parameters.properties.to.enum?.includes('clock'))
          commands.push(call('team_message',{to:'clock',kind:'regression',body:'覆盖分钟超过 59',
            evidence:['小时不折算'],requiresReply:false}));
      }else if(paths[0]===names[3])commands.push(call('team_status',{}));
    }
    for(const name of paths)commands.push(call('write_file',{path:name,content:files[name]}));
    actions.push(...commands.map(c=>c.name));
    return commands;
  };
  const result=await runOffline({files:{},prompt,parallel:2,arm:backend,script,profile:ws=>profile==='single'?
    readProfile('single',JSON.stringify(publicScope(prompt,ws,command,names))):readProfile(profile)},(task,ws)=>{
    const board=task.runtime!,s=board.team,delivery=task.delivery;
    const published=delivery?.published===true&&!!board.publishedRevision&&fs.readdirSync(ws).length===names.length&&
      names.every(file=>fs.readFileSync(path.join(ws,file),'utf8')===files[file]);
    const verified=published&&execFileSync(process.execPath,['-e',[
      "const {parse}=require('./parse'),{total}=require('./total'),{format}=require('./format');",
      "const assert=require('node:assert/strict');",
      "assert.throws(()=>parse('9:3'),TypeError);assert.throws(()=>parse('-2:03'),TypeError);",
      "console.log(format(total(['92:38','0:57','1:43'].map(parse))));"
    ].join('')],{cwd:ws,env:{},encoding:'utf8',timeout:3000}).trim()==='95:18';
    return {profile,backend,mode:delivery?.mode,actionSet:[...new Set(actions)],verified,
      revision:board.publishedRevision,sessions:board.sessions?.length??0,reviews,versions:delivery?.candidates.length??0,
      tools:board.sessions?.reduce((total,s)=>total+s.tools,0)??0,
      reservations:s?.tasks.filter(t=>t.reservation).length??0,
      recall:board.strategyProfile?.settings.recall??'default',
      joins:board.trials?.filter(t=>t.phase==='join').length??0,
      notes:s?.facts.filter(f=>f.key.startsWith('note/')).length??0,messages:s?.messages.length??0,
      rejected:s?.rejected.length??0,workers:s?.tasks.map(t=>t.worker)??[],
      ...(!verified?{state:board.state,errors:board.errors,gaps:delivery?.candidates[0]?.blockers}:{})};
  });
  return {scope:'offline-ablation',...result};
}
if(process.argv[1]&&fs.existsSync(process.argv[1])&&fileURLToPath(import.meta.url)===fs.realpathSync(process.argv[1])){
  const matrix=process.argv[2]==='--matrix';
  const arms=matrix||process.argv.length===2?candidates:process.argv.slice(2);
  const schedule=arms.flatMap(arm=>(matrix?['native','pi-sdk'] as const:['native'] as const).map(backend=>
    ({arm,backend,key:fingerprint(['clock-v1',arm,backend])}))).sort((a,b)=>a.key.localeCompare(b.key));
  for(const {arm,backend} of schedule)console.log(JSON.stringify(await runAblation(arm,backend)));
}
