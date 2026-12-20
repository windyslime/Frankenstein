import fs from 'node:fs';
import path from 'node:path';
import { spatialProtocol, runSpatial } from './spatial';
import { mathProtocol, runOlympiad } from './olympiad';
import { formalProtocol, gradeFormal, runFormal } from './formal';
import { labDirectories, timed } from './process';
import { hash, manifest, papers, read, save } from './session';

async function main(){
  const [action,key,tag='team']=process.argv.slice(2);
  if(!/^[a-z][a-z0-9-]*$/.test(tag))throw Error('Invalid trial name');
  const {lab,output}=labDirectories();
  const entry=papers(lab).find(e=>e.key===key);
  if(!entry)throw Error('Unknown task');
  if(action==='--live'){
    if(key==='luban')return timed(key,tag,spatialProtocol,runSpatial);
    if(key==='math-olympiad')return timed(key,tag,mathProtocol,runOlympiad);
    if(key==='formal-proof')return timed(key,tag,formalProtocol,runFormal);
    throw Error('No registered runner for '+key);
  }
  const record=path.join(output,'records',entry.key,tag);
  const registration=JSON.parse(read(path.join(record,'registration.json')));
  const statement=read(path.join(lab,'source',entry.statement));
  const frozen=JSON.parse(read(path.join(record,'frozen.json')));
  if(hash(statement)!==registration.statementSha256||
     registration.platform!==hash(read(path.join(output,'platform.json')))||
     frozen.deadline!==registration.deadline||frozen.key!==entry.key||
     JSON.stringify(frozen.inventory)!==JSON.stringify(manifest(path.join(record,'submission'))))
    throw Error('Trial changed since registration');
  if(action==='--grade'){
    const destination=path.join(record,'score.json');
    if(fs.existsSync(destination))throw Error('Score already exists');
    if(key==='formal-proof'){
      const result=await gradeFormal(lab,record,statement);
      save(destination,result);
      console.log(key,result.score);
      return;
    }
  }
  throw Error('Unknown command');
}
main().catch(e=>{console.error(e instanceof Error?e.message.slice(0,400):'Trial failed');process.exitCode=1;});
