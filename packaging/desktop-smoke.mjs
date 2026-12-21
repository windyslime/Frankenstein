// Drives the staged renderer and server from a new profile, without
// importing a pre-seeded database or using any real provider credentials.
import {execFile} from 'node:child_process';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {promisify} from 'node:util';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {withLocalFixture} from './cli-smoke.mjs';

const self=fileURLToPath(import.meta.url);
export async function checkDesktop(staging,capture=''){
  return withLocalFixture(async({home,env,file,expected,stats,endpoint})=>{
    const {stdout}=await promisify(execFile)(process.execPath,[self,'--isolated',path.resolve(staging),endpoint,capture],{
      env,encoding:'utf8',timeout:55000,killSignal:'SIGKILL'});
    assert.equal(fs.readFileSync(file,'utf8'),expected);
    assert.equal(stats.posts,1);
    assert.ok(stats.gets>=2);
    return {scope:'empty-desktop-loopback',...stats,publication:createHash('sha256').update(expected).digest('hex'),
      steps:stdout.split('\n').filter(x=>x.startsWith('UI ')).map(x=>JSON.parse(x.slice(3))),isolated:!!home};
  });
}
async function isolated(staging,endpoint,capture) {
  const home=os.homedir();
  assert.ok(process.env.FRANKENSTEIN_DISABLE_KEYCHAIN==='1'&&path.basename(home).startsWith('frank-fixture-'));
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(endpoint));
  const {createFrankensteinServer}=await import(pathToFileURL(path.join(staging,'server/index.mjs')).href);
  const engine=createFrankensteinServer({channel:'hy4-free',dataDir:path.join(home,'data'),
    defaultWorkspace:path.join(home,'scratch'),serveDist:true,allowedOrigins:[]});
  try{
    engine.server.listen(0,'127.0.0.1');await once(engine.server,'listening');
    const url='http://127.0.0.1:'+engine.server.address().port;
    const profile=path.join(home,'ui');fs.mkdirSync(profile);
    assert.equal(engine.db.getProviders().length,0);
    assert.equal(engine.db.getModels().length,0);
    const electron=createRequire(import.meta.url)('electron');
    const {stdout}=await promisify(execFile)(electron,['scripts/qa/workbench.cjs',url,profile,capture,'onboard',endpoint],{
      env:{HOME:home,TMPDIR:home,LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin'},timeout:40000,killSignal:'SIGKILL',encoding:'utf8'});
    assert.deepEqual(engine.db.getModels().map(m=>m.modelId),['hy4flash-free']);
    const tasks=engine.db.getTasks();
    assert.equal(tasks.length,1);
    const t=tasks[0];
    assert.equal(t.runtime.state,'Completed');
    assert.equal(t.runtime.channel.receipts[0].responseCredit,0);
    assert.equal(t.delivery.published,true);
    for(const line of stdout.split('\n').filter(l=>l.startsWith('{"phase"')))console.log('UI '+line);
  }finally{await engine.close()}
}
if(process.argv[1]&&fs.existsSync(process.argv[1])&&fs.realpathSync(process.argv[1])===self){
  if(process.argv[2]==='--isolated')await isolated(...process.argv.slice(3));
  else console.log(JSON.stringify(await checkDesktop(process.argv[2],process.argv[3])));
}
