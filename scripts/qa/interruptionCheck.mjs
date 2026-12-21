// Kill only the temporary CLI owned by this test, after the loopback model
// receives one POST. No retries or use of an actual WorkBuddy installation.
import assert from 'node:assert/strict';
import {execFile,spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {promisify} from 'node:util';
import {withLocalFixture} from '../../packaging/cli-smoke.mjs';

if(process.argv.length>3)throw Error('Expected at most one installed binary');
const packaged=!!process.argv[2];
const exe=packaged?fs.realpathSync(process.argv[2]):process.execPath;
const flags=packaged?['--frankenstein-cli']:['--import','tsx','bin/frankenstein.ts'];
const started=Promise.withResolvers();
const report=await withLocalFixture(async({env,work,endpoint,input,file,stats,key})=>{
  const call=async(...args)=>{
    const {stdout}=await promisify(execFile)(exe,[...flags,...args],{env,encoding:'utf8',timeout:20000,killSignal:'SIGKILL'});
    assert.ok(!stdout.includes(key));
    return stdout;
  };
  const local=async()=>JSON.parse(await call('channel','status'));
  const before=fs.readFileSync(file);
  await call('provider','add','WorkBuddy',endpoint,'ENV://FRANKENSTEIN_TEST_API_KEY','--workbuddy');
  await call('model','sync');
  assert.equal((await local()).eligible,true);
  const owner=spawn(exe,[...flags,'run',input,'--workspace',work,'--policy','turbo','--tokens','40000','--timeout-ms','25000'],
    {env,stdio:['ignore','pipe','pipe']});
  const closed=once(owner,'close');
  let log='';
  owner.stdout.setEncoding('utf8').on('data',s=>log+=s);
  owner.stderr.resume();
  const timeout=setTimeout(()=>started.reject(Error('Loopback did not receive a request')),15000);
  try{
    await Promise.race([started.promise,closed.then(()=>{throw Error('Child exited before the request')})]);
    assert.equal(stats.posts,1);
  }finally{
    clearTimeout(timeout);
    if(owner.exitCode==null&&owner.signalCode==null)owner.kill('SIGKILL');
    await closed;
  }
  const task=log.match(/task-cli-\d+/)?.[0];
  assert.ok(task);
  const status=async()=>JSON.parse(await call('task','status',task));
  const preOpen=await local();
  const first=await status();
  const reopen=await status();
  assert.deepEqual(first,reopen);
  assert.equal(first.state,'Paused');
  assert.equal(first.unresolved.length,1);
  assert.match(first.unresolved[0],/^model\//);
  assert.equal(first.billing.state,'unknown');
  const afterOpen=await local();
  await assert.rejects(call('task','recover',task,first.runId,String(first.seq)),
    error=>error.code===1&&/操作结果不明/.test(error.stderr));
  assert.deepEqual(first,await status());
  const stopped=JSON.parse(await call('task','cancel',task));
  assert.deepEqual(stopped,await status());
  assert.equal(stopped.state,'Cancelled');
  assert.deepEqual(stopped.unresolved,first.unresolved);
  const afterCancel=await local();
  assert.equal(stats.posts,1);
  assert.deepEqual(fs.readFileSync(file),before);
  const summary={scope:'loopback-owner-exit',packaged,...stats,external:0,state:[first.state,stopped.state],
    unresolved:stopped.unresolved.length,stableReopen:true,replayed:0,
    admission:[preOpen.reason,afterOpen.reason,afterCancel.reason],
    billing:[first.billing.state,stopped.billing.state],untouched:createHash('sha256').update(before).digest('hex')};
  assert.deepEqual(summary.admission,['unresolved','unresolved','unresolved'],JSON.stringify(summary));
  assert.equal(stopped.billing.state,'unknown',JSON.stringify(summary));
  return summary;
},{holdFirst:()=>started.resolve()});
console.log(JSON.stringify(report));
