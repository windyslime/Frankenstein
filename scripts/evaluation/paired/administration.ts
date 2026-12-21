import fs from 'node:fs';
import {sha256,fingerprint} from '../integrity';
import {Custody,archiveTree} from './custody';
import {groups,difficulties,designSize} from './statistics';
import {blindOrder,ensure,makeOrder,profiles,sides,type Plan} from './protocol';
export const help=[
  '首交评测保管工具。仅离线处理经授权的材料和回执，不发起作答。',
  'pnpm study tree <起始或交付目录>',
  'pnpm study file <原始题面或证据>',
  'pnpm study fingerprint <JSON>',
  'pnpm study size <预期严格胜率> <配对分差标准差> <预期分差> <联合把握度下限>',
  'pnpm study template',
  'pnpm study register <保管库> <登记 JSON>',
  'pnpm study status <保管库> <批次>',
  'pnpm study forms <保管库> <批次> <题号>',
  'pnpm study submit <保管库> <批次> <题号> <0或1> <实收包目录>',
  'pnpm study order <保管库> <批次>',
  'pnpm study issue <保管库> <批次> <题号> <0或1> <题面> <起始目录> <独立输出目录>',
  'pnpm study event <保管库> <批次> <题号> <0或1> <事件序号从0开始> <原文> <独立输出目录>',
  'pnpm study receive <保管库> <批次> <试次回执 JSON> [实收包目录]',
  'pnpm study lock <保管库> <批次> <缺失记录数组 JSON>',
  'pnpm study ballot <保管库> <批次> <题号> <评委序号0至2> <盲评输出目录>',
  'pnpm study grade <保管库> <批次> <独立判分 JSON>',
  'pnpm study report <保管库> <批次>',
  'pnpm study compare <保管库> <首批> <复验批次>',
  'pnpm study retire <保管库> <批次> <退役原因编号>',
].join('\n');
// Templates are for the custodian only. Never fill observed conditions
// from the registration. Unknown metering or judgments must stay unknown.
function forms(vault:Custody,id:string,task:string){
  const study=vault.study(id),t=study.plan.tasks.find(row=>row.id===task);
  ensure(t,'未知题号');
  const slots=vault.status(id).tasks.filter(row=>row.task===task);
  const receipts=slots.map(slot=>({
    task,side:slot.side,study:id,configuration:null,environment:null,allowed:null,budget:null,
    base:null,prompt:null,events:[],isolated:null,start:slot.issued,end:slot.submission?.at??null,
    package:slot.submission?.package??null,selection:null,log:null,state:null,users:null,help:null,identity:null,
    counters:{calls:null,retries:null,input:null,output:null,peak:null,cpuMs:null,gpuMs:null,cost:null,
      currency:null,resourceUnits:null,bill:null},failures:[],
  }));
  const marks=()=>({values:Array(5).fill(null),evidence:null,deductions:Array.from({length:5},()=>[])});
  const reviewer=(i:number)=>({reviewer:null,independent:null,reason:null,first:blindOrder(study,task,i),
    rounds:sides.map(()=>sides.map(marks))});
  const grade={task,study:id,rubric:t.rubric,review:study.plan.review,frozenAt:null,authority:null,
    results:slots.map(slot=>slot.submission?{package:slot.submission.package,runnable:null,mandatory:null,severe:[],
      hidden:null,marks:t.kind==='objective'?marks():null}:null),
    reviewers:t.kind==='blind'?sides.map(reviewer):[]};
  return {receipts,grade,arbitration:t.kind==='blind'?reviewer(2):null};
}
const json=<T>(file:string)=>JSON.parse(fs.readFileSync(file,'utf8')) as T;
export function run(args:string[]){
  const [cmd,root,id,file,a,b,c,d]=args;
  if(!cmd||cmd==='help'||cmd==='--help')return help;
  const sizes:Record<string,number[]>={status:[3],forms:[4],submit:[6],tree:[2],file:[2],fingerprint:[2],size:[5],template:[1],register:[3],
    order:[3],issue:[8],event:[8],receive:[4,5],lock:[4],ballot:[6],grade:[4],report:[3],compare:[4],retire:[4]};
  ensure(Object.hasOwn(sizes,cmd)&&sizes[cmd].includes(args.length),'命令格式有误，请执行 pnpm study help');
  switch(cmd){
    case 'tree':return archiveTree(root);
    case 'file':return sha256(fs.readFileSync(root));
    case 'fingerprint':return fingerprint(json(root));
    case 'size':return designSize({win:Number(root),sd:Number(id),lift:Number(file),power:Number(a)});
    case 'template':return {protocol:'first-delivery.1',categories:groups,difficulties,
      plan:{split:'development',version:'dev.1',purpose:'product',track:'quality',mode:'unassisted',teams:'single',
        profiles:profiles('SOURCE_SHA256','BUILD_SHA256','REFERENCE_SHA256'),seed:0,
        environment:'MACHINE_SHA256',allowed:'PERMISSIONS_SHA256',review:'METHOD_SHA256',budget:'BUDGET_SHA256',custodian:'KEEPER_SHA256',
        limits:{windowMs:3600000,parallel:[1,1],currency:null,resourceUnits:null},
        design:{sd:null,win:null,lift:null,power:.8,minPairs:10,coverage:.9,regression:3,replication:60,rounds:10000},
        tasks:[{id:'T001',family:'FAMILY_SHA256',repository:'ORIGIN_SHA256',category:'repository',difficulty:'medium',
          prompt:'PROMPT_SHA256',base:'INITIAL_TREE_SHA256',rubric:'PRECOMMITTED_RUBRIC_SHA256',events:[],
          weights:[40,20,15,15,10],kind:'blind',margin:2,disagreement:10,form:'cli'}]}};
  }
  const vault=new Custody(root);
  switch(cmd){
    case 'register':return vault.register(json<Plan>(id));
    case 'status':return vault.status(id);
    case 'forms':return forms(vault,id,file);
    case 'submit':ensure(a==='0'||a==='1','作答方编号');return vault.submit(id,file,a==='0'?0:1,b);
    case 'order':{
      const s=vault.study(id);
      return s.plan.tasks.map(t=>({task:t.id,order:makeOrder(s,t.id),events:t.events}));
    }
    case 'issue':ensure(a==='0'||a==='1','作答方编号');return vault.issue(id,file,a==='0'?0:1,b,c,d);
    case 'event':ensure((a==='0'||a==='1')&&/^\d+$/.test(b),'作答方或事件序号');
      return vault.event(id,file,a==='0'?0:1,Number(b),c,d);
    case 'receive':vault.receive(id,json(file),a);break;
    case 'lock':return vault.lock(id,json(file));
    case 'ballot':vault.ballot(id,file,Number(a),b);break;
    case 'grade':vault.grade(id,json(file));break;
    case 'report':return vault.report(id);
    case 'compare':return vault.compare(id,file);
    case 'retire':vault.retire(id,file);break;
  }
  return {ok:true};
}
