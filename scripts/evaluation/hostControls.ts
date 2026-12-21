import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {fixtureModel,moduleName,before,after,tests,prompt} from './loopTask';
import {runOffline} from './offlineHost';
import {sha256} from './integrity';
import {publicScope} from '../../server/singleControl';
import {readProfile} from '../../server/runProfile';
import {piVersion} from '../../server/piSession';
import {runLoopControl} from './nativeControls';

export const controlDigest={entry:sha256(prompt),baseline:sha256(before+tests),artifact:sha256(after+tests)};
export async function runHostControl(arm:'native'|'pi-sdk'){
  const actions:string[]=[];
  const command='node --test group.test.cjs';
  const files={[moduleName]:before,'group.test.cjs':tests};
  const result=await runOffline({files,prompt,parallel:1,arm,
    profile:work=>readProfile('single',JSON.stringify(publicScope(prompt,work,command,[moduleName]))),
    script:({tools,last})=>{
      const call=(action:string,name:string,args:object)=>{
        if(!tools.includes(name))throw Error('缺少工具 '+name);
        actions.push(action);
        return [{name,args}];
      };
      switch(actions.length){
        case 0:return call('read','read_file',{path:moduleName});
        case 1:if(last.includes('Math.floor'))return call('check-fail','run_check',{command});break;
        case 2:if(last.includes('round up partial group'))
          return call('edit','edit_file',{path:moduleName,target:'Math.floor',replacement:'Math.ceil'});break;
        case 3:return call('check-pass','run_check',{command});
        case 4:if(last.includes('groups-ok')){actions.push('finish');return 'group.test.cjs passed'}
      }
      throw Error('缺少预期工具反馈 '+actions.length);
    }},(task,ws)=>{
      const selected=task.delivery?.candidates.find(c=>c.id===task.delivery?.selected);
      const checks=selected?.evidence.some(e=>e.command===command&&e.ok&&e.exitCode===0);
      const shipped=selected?.evidence.some(e=>e.ok&&e.package?.source===task.runtime!.publishedRevision);
      return {delivered:task.delivery?.published===true&&fs.readFileSync(path.join(ws,moduleName),'utf8')===after&&
        fs.readFileSync(path.join(ws,'group.test.cjs'),'utf8')===tests&&fs.readdirSync(ws).length===2,
        audit:{sessions:task.runtime!.sessions?.length,inputs:task.stream.filter(e=>e.kind==='user').length,checks,package:shipped,
          revision:task.runtime!.publishedRevision,commandResults:task.stream.flatMap(s=>s.toolCalls??[]).map(t=>t.status)}};
    });
  const {calls,ms,output:{audit,delivered}}=result;
  return {scope:'offline-control',arm,version:arm==='pi-sdk'?piVersion:'product',model:fixtureModel,actions,calls,ms,
    status:delivered?0:1,delivered,...controlDigest,artifact:delivered?controlDigest.artifact:null,audit};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  for(const arm of ['pi-cli','native','opencode','pi-sdk'] as const){
    const row=arm==='native'||arm==='pi-sdk'?await runHostControl(arm):await runLoopControl(arm);
    console.log(JSON.stringify(row));
    if(!row.delivered||row.entry!==controlDigest.entry||row.baseline!==controlDigest.baseline||
       row.artifact!==controlDigest.artifact)process.exitCode=1;
  }
}
