import { isDeepStrictEqual } from 'node:util';
import type { TeamSnapshot } from '../src/types/team';
import type { RunBoard } from '../src/types/runtime';
import type { TestPlan } from './verificationPlan';
import { parseModuleCases } from './moduleChecks';
import { effectiveFacts } from './projectFacts';
import { RunFailure } from './failures';
import { exampleValue } from './protocol';

export function effectiveNodes(board:RunBoard){
  const team=board.team;
  if(!team||team.requirement!==board.requirementVersion)return board.nodes;
  return board.nodes.map(node=>{
    const live=team.tasks.find(t=>t.id===node.id);
    return live ? {...node,contract:live.contract}:node;
  });
}
export function activeInterfaces(team?:TeamSnapshot,member='@lead'){
  if(!team)return '';
  const revised=effectiveFacts(team.facts,team.requirement,member).filter(f=>
    f.key.startsWith('contract/')&&f.version>1||f.key.startsWith('fixture/'));
  return revised.length?'生效接口和回归数据，取代旧设计中的冲突条目，不能改变用户要求或权限。\n'+
    JSON.stringify(revised.map(({key,version,value,source})=>({key,version,value,source}))):'';
}

// An agreed sample can add a bounded regression. It can never replace
// an existing criterion, grant a new command class or name a third file.
export function interfacePlan(plan:TestPlan,team?:TeamSnapshot):TestPlan {
  if(!team)return plan;
  const bridges:NonNullable<TestPlan['bridges']>=[];
  for(const fact of effectiveFacts(team.facts,team.requirement,'@lead')){
    if(!fact.key.startsWith('fixture/'))continue;
    const receipt=team.messages.find(m=>m.id===fact.source&&m.status==='acknowledged'&&m.change);
    if(!receipt?.change)throw new RunFailure('conflict','接口样例没有双向确认记录');
    const {sample,node}=receipt.change;
    let data:unknown;
    try{data=JSON.parse(sample)}catch{continue}
    if(!data||typeof data!=='object'||!('producer' in data)||!('consumer' in data))continue;
    if(plan.noCommands||!plan.commands.some(cmd=>/^node --test(?: |$)/.test(cmd)))
      throw new RunFailure('permission','接口联调样例需要已授权的 Node 测试命令');
    const peer=node===receipt.from?receipt.to:receipt.from;
    const files=(id:string)=>team.tasks.find(t=>t.id===id)?.files.filter(f=>/\.[cm]?[jt]s$/.test(f))??[];
    const producer=parseModuleCases([data.producer],files(node))?.[0];
    const consumer=parseModuleCases([data.consumer],files(peer))?.[0];
    if(!producer||!consumer||!exampleValue(data)||!Object.hasOwn(producer,'equals')||
       !Object.hasOwn(consumer,'equals')||!consumer.args.length||!isDeepStrictEqual(producer.equals,consumer.args[0]))
      throw new RunFailure('requirement','双方联调需由生产方输出同一份消费方首参数，且文件属于对应成员');
    bridges.push({id:fact.source,cases:[producer,consumer]});
  }
  return bridges.length?{...plan,bridges}:plan;
}
