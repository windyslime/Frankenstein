// Strictly loopback CLI fixture. No proxy, real account, other user files or
// inherited keys. None of this code or the rate fixtures go into the app.
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {createServer} from 'node:http';
import {once} from 'node:events';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
const id='hy4flash-free';
const key='cli-synthetic-fixture-only';
const input='把 ui.json 里的 tabs 从 2 改为 4，保留其他字段。';
const expected='{"tabs":4,"format":"grid"}\n';

function fixture(root,now){
  const at=Math.floor(now/1000);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root,'wb-models-cache.json'),JSON.stringify({schema:5,fetchedAt:at,
    catalogs:{cn:[{id,credits:'x0.00',fromLive:true,hasMultiplier:true,rateCheckedAt:now,rateChangedAt:now-15000}]},
    rateUsage:{['cn|'+id]:{class:'free',credit:0,tokens:201,at:now-8000,freeUntil:new Date(now+90000).toISOString()}},probes:{}}));
  fs.writeFileSync(path.join(root,'workbuddy-status.json'),JSON.stringify({updatedAt:at,
    accounts:[{state:'paid_exhausted',quotaKnown:true,quotaRemaining:0,schedulingEnabled:true,
      modelStates:{[id]:{costClass:'free',observedAt:at}}}],
    models:[{id,cnMultiplier:'0.00x',cnFree:'是',enabled:true,availableAccounts:1}]}));
}
export async function withLocalFixture(check,{holdFirst}={}){
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'frank-fixture-')));
  const work=path.join(home,'scratch'),metadata=path.join(home,'workbuddy-gateway');
  const env={HOME:home,TMPDIR:home,LANG:'en_US.UTF-8',PATH:'/usr/bin:/bin',
    NODE_ENV:'production',FRANKENSTEIN_DATA_DIR:path.join(home,'db'),FRANKENSTEIN_DISABLE_KEYCHAIN:'1',
    FRANKENSTEIN_TEST_API_KEY:key};
  let gets=0,posts=0;
  const server=createServer(async(req,res)=>{
    if(req.headers.authorization==='Bearer '+key){
      if(req.method==='GET'&&req.url==='/v1/models'){
        gets++;
        res.writeHead(200,{'content-type':'application/json'});
        res.end(JSON.stringify({data:[{id,owned_by:'workbuddy',max_output_tokens:64000,
          context_length:960000,default_context_length:300000},{id:'not-allowed',owned_by:'workbuddy'}]}));
        return;
      }
      if(req.method==='POST'&&req.url==='/v1/chat/completions'&&++posts===1){
        let text='';
        req.setEncoding('utf8');
        for await(const chunk of req)text+=chunk;
        const body=JSON.parse(text);
        if(body.stream&&body.model===id&&body.tools?.some(t=>t.function?.name==='write_file')){
          // Let the crash drill observe that the request left the client,
          // but intentionally withhold the response and billing receipt.
          if(holdFirst){holdFirst();return}
          const choice={finish_reason:'tool_calls',delta:{tool_calls:[{id:'write1',index:0,type:'function',
            function:{name:'write_file',arguments:JSON.stringify({path:'ui.json',content:expected})}}]}};
          res.writeHead(200,{'content-type':'text/event-stream'});
          res.end('data: '+JSON.stringify({model:'hy4-flash-free',usage:{prompt_tokens:130,completion_tokens:20,
            total_tokens:150,quota:{model:id},credit:0},choices:[choice]})+'\n\ndata: [DONE]\n\n');
          return;
        }
      }
    }
    res.writeHead(403);res.end();
  });
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');
    fs.mkdirSync(work);
    const file=path.join(work,'ui.json');
    fs.writeFileSync(file,'{"tabs":2,"format":"grid"}\n');
    fixture(metadata,Date.now());
    const endpoint='http://127.0.0.1:'+server.address().port+'/v1';
    const stats={get gets(){return gets},get posts(){return posts}};
    return await check({home,work,env,endpoint,metadata,file,stats,input,expected,key});
  }finally{
    server.closeAllConnections();server.close();
    fs.rmSync(home,{recursive:true,force:true,maxRetries:3});
  }
}
export async function checkChannel(exe){
  return withLocalFixture(async({work,env,endpoint,metadata,file,stats})=>{
    const invoke=async(...args)=>{
      const prefix=exe?['--frankenstein-cli']:['--import','tsx','bin/frankenstein.ts'];
      const {stdout}=await promisify(execFile)(exe??process.execPath,[...prefix,...args],{
        env,timeout:20000,killSignal:'SIGKILL',encoding:'utf8'});
      assert.ok(!stdout.includes(key));return stdout;
    };
    const fresh=path.join(work,'new-project');
    const denied=async(...args)=>{
      await assert.rejects(invoke('run',input,'--workspace',fresh,...args),error=>{
        assert.match(error.stderr,/HY4 Flash 免费版/);
        assert.ok(!error.stderr.includes(key));
        return error.code===1;
      });
      assert.equal(fs.existsSync(fresh),false);
      assert.equal(stats.posts,0);
    };
    const local=async()=>JSON.parse(await invoke('channel','status'));
    const preflight=await local();
    assert.equal(preflight.eligible,true);
    assert.equal(preflight.reason,'verified');
    assert.equal(preflight.requests,0);
    assert.equal(stats.posts+stats.gets,0);
    await denied();
    await invoke('provider','add','WorkBuddy',endpoint,
      'ENV://FRANKENSTEIN_TEST_API_KEY','--workbuddy');
    await invoke('model','sync');
    const list=await invoke('model','list');
    assert.ok(list.includes(id)&&!list.includes('not-allowed')&&stats.gets===1&&stats.posts===0);
    await denied('--provider','another-provider');
    const run=text=>invoke('run',text,'--workspace',work,'--policy','turbo','--tokens','40000','--timeout-ms','15000');
    const log=await run(input);
    const task=log.match(/task-cli-\d+/)?.[0];
    assert.ok(task);
    const status=JSON.parse(await invoke('task','status',task));
    const trace=JSON.parse(await invoke('task','trace',task));
    assert.equal(status.state,'Completed');
    assert.equal(status.billing.state,'verified');
    assert.equal(status.billing.verified,1);
    assert.equal(trace.original,input);
    assert.equal(trace.published,true);
    assert.ok(trace.items.every(i=>i.status==='passed'&&i.evidence.length));
    assert.equal(fs.readFileSync(file,'utf8'),expected);
    assert.equal(stats.posts,1);
    fs.unlinkSync(path.join(metadata,'workbuddy-status.json'));
    const missing=await local();
    assert.equal(missing.eligible,false);
    assert.equal(missing.reason,'status');
    assert.equal(stats.posts,1);
    await assert.rejects(run('把 ui.json 里的 tabs 从 4 改为 5，其他字段不变。'),error=>{
      assert.match(error.stderr+error.stdout,/未能核对 HY4 Flash 免费状态/);
      assert.doesNotMatch(error.stdout,/连续两轮/);
      return error.code===1;
    });
    assert.equal(stats.posts,1);
    assert.equal(fs.readFileSync(file,'utf8'),expected);
    return {scope:'offline-loopback',packaged:!!exe,...stats,state:status.state,published:trace.published,
      billing:[preflight.reason,missing.reason],evidence:trace.items.flatMap(i=>i.evidence.map(e=>e.kind)),guarded:true,
      sha256:createHash('sha256').update(fs.readFileSync(file)).digest('hex')};
  });
}
if(process.argv[1]&&fs.existsSync(process.argv[1])&&fileURLToPath(import.meta.url)===fs.realpathSync(process.argv[1]))console.log(JSON.stringify(await checkChannel(process.argv[2])));
