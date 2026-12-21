import {spawn,type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import type {ModelToolCall,ToolDefinition} from './tools';
import type {StreamCompletionResult} from './adapters';
import {RunFailure} from './failures';
import {runtimeLibraries} from './childLifetime';

type Start={provider:string;model:string;tools:ToolDefinition[];prompt:string;system:string;
  contextWindow?:number;maxTokens?:number};
type Request={type:'request';provider:string;model:string;tools:string[];step:number;observations:number;
  lastToolId?:string;lastObservation?:string};
type Event=Request|{type:'tool';call:ModelToolCall}|{type:'end';turns:number;tools:number}|
  {type:'failure';stage:string;kind:string};
export const piVersion='1.10.0';

function installation(root:string){
  if(process.platform!=='darwin'||!fs.existsSync('/usr/bin/sandbox-exec'))
    throw new RunFailure('environment','Pi 实验需要受隔离的 macOS 运行时');
  if(!path.isAbsolute(root))throw new RunFailure('permission','需要主机登记的 Pi SDK 绝对路径');
  const modules=fs.realpathSync(path.join(root,'node_modules'));
  if(path.basename(modules)!=='node_modules')throw new RunFailure('permission','Pi SDK 路径不符');
  for(const name of ['pi-coding-agent','pi-ai','pi-agent-core']){
    const scoped='@earendil-works/'+name;
    const file=fs.realpathSync(path.join(modules,scoped,'package.json'));
    if(!file.startsWith(modules+path.sep))throw new RunFailure('permission','Pi 包路径越界');
    const pkg=JSON.parse(fs.readFileSync(file,'utf8'));
    if(pkg.name!==scoped||pkg.version!==piVersion||pkg.license!=='MIT')
      throw new RunFailure('environment','Pi 实验要求已核对的 SDK 版本 '+piVersion);
  }
  return modules;
}

function launch(home:string,modules:string) {
  const runner=path.join(home,'worker.mjs');
  fs.copyFileSync(fileURLToPath(new URL('./piWorker.mjs',import.meta.url)),runner);
  const node=fs.realpathSync(process.execPath);
  const allowed=[home,modules,path.dirname(node),...runtimeLibraries(node),'/System','/usr','/bin','/dev','/private/etc','/private/var/db/timezone','/Library/Apple'];
  const policy=['(version 1)(allow default)(deny network*)(deny file-write*)(deny file-read-data)',
    '(deny signal)(allow signal (target self))(deny appleevent-send)(deny process-exec)',
    '(allow process-exec (literal '+JSON.stringify(node)+'))',
    '(allow file-read-data (literal "/") '+allowed.map(p=>'(subpath '+JSON.stringify(p)+')').join(' ')+')',
    '(allow file-write* (literal "/dev/null") (subpath '+JSON.stringify(home)+'))'].join('');
  return spawn('/usr/bin/sandbox-exec',['-p',policy,node,runner,modules],{cwd:home,stdio:['ignore','ignore','ignore','ipc'],
    env:{PATH:'/usr/bin:/bin',HOME:home,TMPDIR:home,PI_CODING_AGENT_DIR:home,PI_SKIP_VERSION_CHECK:'1',
      PI_SKIP_TELEMETRY:'1',...(process.versions.electron?{ELECTRON_RUN_AS_NODE:'1'}:{})}});
}

/** The SDK controls the assistant/tool turn boundary. The parent alone can
 * dispatch a model, authorize a tool, record usage, or publish any bytes. */
export class PiSession {
  private events:Event[]=[];
  private failure?:Error;
  private wake?:()=>void;
  private closed=false;
  private issued=0;
  private config?:Start;
  private lastId?:string;
  private seen=0;
  private readonly gone:Promise<void>;
  private interrupt=()=>{
    this.fail(new RunFailure('environment','Pi 会话已中断'));
    if(!this.closed)this.child.kill('SIGKILL');
  };
  private constructor(readonly home:string,private child:ChildProcess,private signal:AbortSignal) {
    this.gone=new Promise(resolve=>child.once('close',code=>{
      if(!this.closed)this.fail(new RunFailure('environment','Pi 隔离进程退出 '+code));
      resolve();
    }));
    child.on('message',(event:Event)=>{
      if(event.type==='failure')this.fail(new RunFailure('environment','Pi SDK '+event.stage+' '+event.kind));
      else if(this.events.length)this.fail(new RunFailure('conflict','Pi 会话未按顺序等待宿主'));
      else {this.events.push(event);this.wake?.()}
    });
    child.once('error',()=>this.fail(new RunFailure('environment','Pi 隔离进程不可用')));
    signal.addEventListener('abort',this.interrupt,{once:true});
  }
  static async open(root:string,signal:AbortSignal) {
    signal.throwIfAborted();
    const modules=installation(root);
    const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'frank-pi-')));
    try{return new PiSession(home,launch(home,modules),signal)}
    catch(error){fs.rmSync(home,{force:true,recursive:true});throw error}
  }
  private fail(error:Error){this.failure??=error;this.wake?.()}
  private send(data:object){
    this.signal.throwIfAborted();
    if(this.failure)throw this.failure;
    if(this.closed||!this.child.connected)throw new RunFailure('environment','Pi 会话已经关闭');
    this.child.send(data,error=>{if(error)this.fail(new RunFailure('environment','Pi 会话通信失败'))});
  }
  private async take<T extends Event['type']>(type:T):Promise<Extract<Event,{type:T}>>{
    this.signal.throwIfAborted();
    if(!this.failure&&!this.events.length){
      if(this.wake||this.closed)throw new RunFailure('conflict','Pi 会话状态不符');
      const timer=setTimeout(()=>this.fail(new RunFailure('environment','Pi SDK 未返回交接点')),30000);
      try{await new Promise<void>(done=>{this.wake=done})}finally{clearTimeout(timer);this.wake=undefined}
    }
    if(this.failure)throw this.failure;
    const next=this.events.shift();
    if(next?.type!==type)throw new RunFailure('conflict','Pi 会话与宿主动作不符，预期 '+type);
    return next as Extract<Event,{type:T}>;
  }
  async start(config:Start){
    if(this.config)throw new RunFailure('conflict','Pi 会话不可重复启动');
    this.config=config;
    this.send({...config,type:'start',contextWindow:config.contextWindow??32768,maxTokens:config.maxTokens??8192});
  }
  async request(){
    const row=await this.take('request');
    if(row.provider!==this.config?.provider||row.model!==this.config?.model||row.step!==this.issued++||
       !isDeepStrictEqual([...row.tools].sort(),this.config.tools.map(t=>t.name).sort())||
       row.observations!==this.seen||row.lastToolId!==this.lastId)
      throw new RunFailure('conflict','Pi 会话的模型、工具或反馈与授权不符');
    return row;
  }
  respond(reply:Pick<StreamCompletionResult,'text'|'toolCalls'|'inputTokens'|'outputTokens'>){
    this.send({type:'reply',text:reply.text,toolCalls:reply.toolCalls,input:reply.inputTokens??0,output:reply.outputTokens??0});
  }
  async call(expected:ModelToolCall){
    const {call}=await this.take('tool');
    if(!isDeepStrictEqual(call,JSON.parse(JSON.stringify({id:expected.id,name:expected.name,arguments:expected.arguments}))))
      throw new RunFailure('conflict','Pi 工具请求与已记录调用不符');
    return call;
  }
  observe(id:string,text:string,error:boolean){
    this.lastId=id;
    this.seen++;
    this.send({type:'observation',id,text,error});
  }
  append(text:string,running=false){this.send({type:running?'steer':'append',text})}
  async finish(){
    const {turns,tools}=await this.take('end');
    if(turns!==this.issued||tools!==this.seen)throw new RunFailure('conflict','Pi 结果与会话记录不符');
    return {turns,tools};
  }
  async close(){
    if(this.closed)return;
    this.closed=true;
    this.signal.removeEventListener('abort',this.interrupt);
    if(this.child.connected)this.child.send({type:'close'},()=>{});
    const timer=setTimeout(()=>this.child.kill('SIGKILL'),1000);
    try{await this.gone}finally{
      clearTimeout(timer);
      fs.rmSync(this.home,{recursive:true,force:true,maxRetries:3});
    }
  }
}
