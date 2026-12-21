/** Development only. These are the unmodified CLI clients. The fake provider
 * runs outside their sandbox, never receives credentials or routes to a model.
 * It scripts an interaction, not a solution quality or speed comparison. */
import {randomBytes} from 'node:crypto';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {bindChildLifetime} from '../../server/childLifetime';
import {sha256} from './integrity';

export type ExternalArm='pi-cli'|'opencode';
import {fixtureModel,moduleName,before,after,tests,prompt} from "./loopTask";
type Completion = {model:string;stream?:boolean;messages:{role:string;content:unknown}[];
  tools?:{type:string;function:{name:string}}[]};
type RecordResult={scope:string;arm:ExternalArm;version:string;model:string;calls:number;actions:string[];
  status:number|null;ms:number;delivered:boolean;entry:string;baseline:string;artifact:string|null};
type Respond = (body:Completion,work:string)=>Promise<Response>;
const sandbox='/usr/bin/sandbox-exec';
function located(name:string){
  for(const dir of process.env.PATH?.split(':')??[]){
    const file=path.join(dir,name);
    if(path.isAbsolute(file)&&fs.existsSync(file))return fs.realpathSync(file);
  }
  throw Error('缺少原生 '+name);
}
function harness(arm:ExternalArm) {
  const cli=arm==='pi-cli'?fs.realpathSync(path.resolve('scripts/experimental/pi-sdk/node_modules/.bin/pi')):located('opencode');
  const root=path.dirname(cli);
  const pkg=JSON.parse(fs.readFileSync(path.resolve(root,arm==='pi-cli'?'../..':'..','package.json'),'utf8'));
  if(pkg.name!==(arm==='pi-cli'?'@earendil-works/pi-coding-agent':'opencode-ai')||
    pkg.version!==(arm==='pi-cli'?'1.10.0':'1.19.6'))throw Error('请先重新核对原生客户端版本');
  return {cli,version:String(pkg.version),resources:arm==='pi-cli'?path.resolve(root,'../../../..'):root};
}

function policy(root:string,resources:string,port:number,node:string,cli:string){
  const readable=[root,resources,path.dirname(node),'/System','/usr','/bin','/dev','/Library/Apple','/private/etc','/private/var/db/timezone'];
  const binaries=[node,cli,'/bin/sh','/bin/bash','/bin/zsh','/bin/cat','/usr/bin/env','/usr/bin/which','/usr/bin/uname','/bin/pwd','/usr/bin/git','/usr/bin/true'];
  return ['(version 1)(allow default)(deny network*)(deny file-write*)(deny file-read-data)(deny process-exec)',
    '(deny signal)(allow signal (target self))(deny appleevent-send)',
    '(allow network-outbound (remote ip "localhost:'+port+'"))',
    '(allow file-read-data (literal "/") '+readable.map(p=>'(subpath '+JSON.stringify(p)+')').join(' ')+')',
    '(allow file-write* (literal "/dev/null") (subpath '+JSON.stringify(root)+'))',
    '(allow process-exec '+binaries.map(p=>'(literal '+JSON.stringify(p)+')').join(' ')+')'].join('');
}
const headers={'Content-Type':'text/event-stream','Cache-Control':'no-cache'};
function response(data:Record<string,unknown>,stream:boolean|undefined){
  const base={id:'fixture',model:fixtureModel,created:1};
  const finish_reason='tool_calls' in data?'tool_calls':'stop';
  if(!stream)return Response.json({...base,object:'chat.completion',choices:[{index:0,message:{role:'assistant',...data},finish_reason}]});
  const packet=(delta:object,finish:string|null)=>'data: '+JSON.stringify({...base,object:'chat.completion.chunk',
    choices:[{index:0,delta,finish_reason:finish}]})+'\n\n';
  return new Response(packet({role:'assistant',...data},null)+packet({},finish_reason)+'data: [DONE]\n\n',{headers});
}
function program(arm:ExternalArm,actions:string[]):Respond{
  return async(body,work)=>{
    const tools=body.tools?.map(t=>t.function.name)??[];
    // Some clients generate a separate session title or metadata.
    if(!tools.includes('bash'))return response({content:'Grouping regression'},body.stream);
    const feedback=JSON.stringify(body.messages.filter(m=>m.role==='tool').at(-1)?.content??'');
    const file=path.join(work,moduleName);
    const tool=(label:string,name:string,args:object)=>{
      if(!tools.includes(name))throw Error('missing '+name);
      actions.push(label);
      return response({tool_calls:[{id:'action'+actions.length,type:'function',index:0,
        function:{name,arguments:JSON.stringify(args)}}]},body.stream);
    };
    const check=(name:string)=>tool(name,'bash',{command:'node --test group.test.cjs',description:'Test grouping'});
    switch(actions.length){
      case 0:return tool('read','read',arm==='pi-cli'?{path:moduleName}:{filePath:file});
      case 1:if(feedback.includes('Math.floor'))return check('check-fail');break;
      case 2:if(feedback.includes('round up partial group'))return tool('edit','edit',arm==='pi-cli'?
        {path:moduleName,oldText:'Math.floor',newText:'Math.ceil'}:
        {filePath:file,oldString:'Math.floor',newString:'Math.ceil'});break;
      case 3:if(fs.readFileSync(file,'utf8')===after)return check('check-pass');break;
      case 4:if(feedback.includes('groups-ok')){actions.push('finish');return response({content:'group.test.cjs passed'},body.stream)}
    }
    throw Error('missing feedback at step '+actions.length+' '+feedback.slice(0,280));
  };
}

export async function runLoopControl(arm:ExternalArm):Promise<RecordResult> {
  if(process.platform!=='darwin'||!fs.existsSync(sandbox))throw Error('本对照要求 macOS 沙箱');
  const {cli,version,resources}=harness(arm);
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'frank-control-')));
  const work=path.join(root,'work'),home=path.join(root,'home'),tmp=path.join(root,'tmp');
  const token=randomBytes(20).toString('hex');
  const actions:string[]=[];
  const reply=program(arm,actions);
  let calls=0;
  let issue:Error|undefined;
  const server=createServer(async(req,res)=>{
    try{
      if(issue||req.method!=='POST'||req.url!=='/v1/chat/completions'||req.headers.authorization!=='Bearer '+token||++calls>12)
        throw Error('unregistered call '+req.method+' '+req.url);
      let body='';
      req.setEncoding('utf8');
      for await(const data of req){body+=data;if(body.length>1_000_000)throw Error('request too large')}
      const parsed:Completion=JSON.parse(body);
      if(parsed.model!==fixtureModel)throw Error('model mismatch');
      const answer=await reply(parsed,work);
      res.writeHead(answer.status,Object.fromEntries(answer.headers.entries()));
      res.end(Buffer.from(await answer.arrayBuffer()));
    }catch(error){
      issue??=error as Error;
      res.writeHead(403).end('{}');
    }
  });
  try{
    for(const dir of [work,home,tmp])fs.mkdirSync(dir);
    const file=path.join(work,moduleName),test=path.join(work,'group.test.cjs');
    fs.writeFileSync(file,before);fs.writeFileSync(test,tests);
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const address=server.address();
    if(!address||typeof address==='string')throw Error('missing loopback');
    const baseURL='http://127.0.0.1:'+address.port+'/v1';
    const node=fs.realpathSync(process.execPath);
    const env:NodeJS.ProcessEnv={HOME:home,TMPDIR:tmp,PATH:path.dirname(node)+':/usr/bin:/bin',PWD:work,CI:'1',
      XDG_CONFIG_HOME:home+'/config',XDG_DATA_HOME:home+'/data',XDG_CACHE_HOME:home+'/cache',XDG_STATE_HOME:home+'/state',
      NO_COLOR:'1',LANG:'en_US.UTF-8',SHELL:'/bin/bash',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'};
    let argv:string[];
    if(arm==='pi-cli'){
      Object.assign(env,{PI_CODING_AGENT_DIR:home,PI_SKIP_VERSION_CHECK:'1',PI_SKIP_TELEMETRY:'1'});
      fs.writeFileSync(path.join(home,'models.json'),JSON.stringify({providers:{control:{api:'openai-completions',
        baseUrl:baseURL,apiKey:token,models:[{id:fixtureModel,contextWindow:300000,maxTokens:64000,
          compat:{supportsDeveloperRole:false,supportsStore:false}}]}}}),{mode:0o600});
      argv=[node,cli,'--agent-dir',home,'--offline','--no-session','--no-extensions','--no-skills','--no-mcp',
        '--mode','json','-p','--provider','control','--model',fixtureModel,prompt];
    }else{
      const model='control/'+fixtureModel;
      Object.assign(env,{OPENCODE_DISABLE_AUTOUPDATE:'1',OPENCODE_DISABLE_MODELS_FETCH:'1',OPENCODE_DISABLE_DEFAULT_PLUGINS:'1',
        OPENCODE_DISABLE_PROJECT_CONFIG:'1',OPENCODE_CONFIG_CONTENT:JSON.stringify({model,small_model:model,
          enabled_providers:['control'],plugin:[],permission:{'*':'deny',read:'allow',edit:'allow',bash:'allow'},
          provider:{control:{npm:'@ai-sdk/openai-compatible',name:'Local control',options:{baseURL,apiKey:token},
            models:{[fixtureModel]:{name:'Local control',limit:{context:300000,output:64000}}}}}})});
      argv=[cli,'run','--dir',work,'--format','json','-m',model,prompt];
    }
    const start=performance.now();
    const child=spawn(sandbox,['-p',policy(root,resources,address.port,node,cli),...argv],{
      cwd:work,env,detached:true,stdio:['ignore','pipe','pipe']});
    bindChildLifetime(child,undefined,40000);
    let err='';
    child.stderr.on('data',chunk=>{if(err.length<1000)err+=chunk});
    child.stdout.resume();
    const [status]=await once(child,'close') as [number|null];
    const ms=Math.round(performance.now()-start);
    if(issue)throw issue;
    if(status!==0)throw Error(arm+' status '+status+' '+err.replaceAll(token,'…').replaceAll(root,'<temp>').slice(0,500));
    const delivered=fs.lstatSync(file).isFile()&&fs.lstatSync(test).isFile()&&fs.readFileSync(file,'utf8')===after&&
      fs.readFileSync(test,'utf8')===tests&&actions.at(-1)==='finish';
    return {scope:'offline-control',arm,version,model:fixtureModel,actions,calls,ms,status,delivered,entry:sha256(prompt),
      baseline:sha256(before+tests),artifact:delivered?sha256(after+tests):null};
  }finally{
    server.closeAllConnections();server.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  for(const arm of ['pi-cli','opencode'] as const)console.log(JSON.stringify(await runLoopControl(arm)));
}
