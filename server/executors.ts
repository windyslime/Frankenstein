import {EventEmitter} from 'node:events';
import type {AgentRuntime} from './agentRuntime';
import type {ChatMessage,StreamCompletionResult} from './adapters';
import type {ModelToolCall,ToolDefinition,ToolExecutionOutput} from './tools';
import type {ExecutorRecord,SteeringInput} from '../src/types/runtime';
import {runAgentToolLoop} from './execution';
import {RunFailure} from './failures';
import {maximumOutput,modelContext} from './modelLimits';
import {digest} from './runStore';
import {PiSession,piVersion} from './piSession';

export type ExecutorRegistration={kind:'native'}|{kind:'pi';root:string};
export type ExecutionInput=Parameters<typeof runAgentToolLoop>[0];
type Result=Awaited<ReturnType<typeof runAgentToolLoop>>;
type Event={id:string;type:'start'|'request'|'tool'|'returned'|'interrupted';step?:number;tool?:string;status?:string};

export function registeredExecutor():ExecutorRegistration{
  const kind=process.env.FRANKENSTEIN_EXECUTOR;
  if(!kind||kind==='native')return {kind:'native'};
  if(kind==='pi'&&process.env.FRANKENSTEIN_PI_SDK)return {kind,root:process.env.FRANKENSTEIN_PI_SDK};
  throw new RunFailure('environment','未登记的执行内核，Pi 需指定已隔离安装的 FRANKENSTEIN_PI_SDK');
}

export interface ExecutionDriver{
  request(step:number,messages:ChatMessage[],tools:ToolDefinition[]):Promise<void>;
  answer(response:StreamCompletionResult):Promise<void>;
  action(call:ModelToolCall):Promise<void>;
  result(call:ModelToolCall,out:ToolExecutionOutput,automatic:boolean):void;
}

// A session belongs to the running turn. Pause, cancellation and steering are
// coordinated at task level so a sibling cannot publish an obsolete version.
export class NativeExecutor implements ExecutionDriver {
  readonly record:ExecutorRecord;
  protected runtime:AgentRuntime;
  protected input:ExecutionInput;
  private events=new EventEmitter();
  private started=false;
  private toolCount=0;
  private returned?:Result;
  readonly capabilities:{recovery:'checkpoint';pause:'checkpoint';steering:'version';tools:'host';nativeSession:boolean}={recovery:'checkpoint',pause:'checkpoint',steering:'version',tools:'host',nativeSession:false} as const;
  constructor(runtime:AgentRuntime,input:ExecutionInput,kind:ExecutorRecord['kind']='native'){
    this.runtime=runtime;
    this.input=input;
    const board=input.task.runtime!;
    const operation=input.operation!;
    const id=digest([board.runId,board.requirementVersion,operation]);
    const prior=board.sessions?.find(s=>s.id===id);
    const version=kind==='pi'?piVersion:'1';
    if(prior&&(prior.kind!==kind||prior.version!==version))
      throw new RunFailure('conflict','恢复时不能更换执行内核或版本');
    this.record=prior??{id,kind,version,operation,slot:input.slotId,state:'ready',requests:0,tools:0,files:[],
      requirement:board.requirementVersion,generation:0};
    if(!prior)(board.sessions??=[]).push(this.record);
  }
  subscribe(listener:(event:Event)=>void){
    this.events.on('record',listener);
    return ()=>this.events.off('record',listener);
  }
  protected emit(event:Omit<Event,'id'>){
    const entry={...event,id:this.record.id};
    this.events.emit('record',entry);
    this.runtime.events.emit('executor',entry);
  }
  async request(step:number,_messages:ChatMessage[],_tools:ToolDefinition[]){
    const run=this.runtime.activeRuns.get(this.input.task.id);
    if(run)await run.checkpoint();
    this.input.signal.throwIfAborted();
    this.record.requests=Math.max(step+1,this.record.requests);
    this.emit({type:'request',step});
  }
  async answer(_response:StreamCompletionResult){}
  async action(_call:ModelToolCall){this.input.signal.throwIfAborted()}
  result(call:ModelToolCall,out:ToolExecutionOutput,_automatic:boolean){
    this.record.tools=Math.max(++this.toolCount,this.record.tools);
    this.emit({type:'tool',tool:call.name,status:out.status});
  }
  pause(){return this.runtime.pauseTaskRun(this.input.task.id)}
  resume(){return this.runtime.resumeTaskRun(this.input.task.id)}
  cancel(){return this.runtime.abortTaskRun(this.input.task.id)}
  append(change:SteeringInput){return this.runtime.db.runs.enqueue(this.input.task.id,change)}
  get changes(){return this.returned?.localTouchedFiles.slice()??[]}
  get evidence(){return structuredClone(this.returned?.toolCallRecords??[])}
  protected async shutdown(){}
  async start():Promise<Result>{
    if(this.started||this.runtime.executors.has(this.record.id))throw new RunFailure('conflict','会话已经开始');
    this.started=true;
    this.runtime.executors.set(this.record.id,this);
    this.record.state='running';
    this.record.generation=this.input.task.runtime!.recoveryCount??0;
    try{
      this.emit({type:'start'});
      const out=await runAgentToolLoop.call(this.runtime,this.input,this);
      this.input.signal.throwIfAborted();
      this.returned=out;
      Object.assign(this.record,{state:'returned',files:this.changes,stop:out.stopReason});
      this.emit({type:'returned'});
      return out;
    }catch(error){
      this.record.state='interrupted';
      this.emit({type:'interrupted'});
      throw error;
    }finally{
      this.runtime.executors.delete(this.record.id);
      await this.shutdown();
    }
  }
}

export class PiExecutor extends NativeExecutor{
  private pi?:PiSession;
  private ended=false;
  override readonly capabilities={recovery:'checkpoint',pause:'checkpoint',steering:'version',tools:'host',nativeSession:true} as const;
  constructor(runtime:AgentRuntime,input:ExecutionInput,private root:string){super(runtime,input,'pi')}
  override async request(step:number,messages:ChatMessage[],tools:ToolDefinition[]){
    await super.request(step,messages,tools);
    const model=this.input.primary.model;
    if(!this.pi){
      this.pi=await PiSession.open(this.root,this.input.signal);
      await this.pi.start({provider:model.providerId,model:model.modelId,system:this.input.systemPrompt,
        prompt:this.input.initialUserPrompt,tools:[...tools],contextWindow:modelContext(model),maxTokens:maximumOutput(model)});
    }else if(this.ended){
      const last=messages.at(-1);
      if(last?.role!=='user')throw new RunFailure('conflict','等待已登记的追加指令');
      this.pi.append(last.content);
      this.ended=false;
    }
    const event=await this.pi.request();
    if(event.step!==step)throw new RunFailure('conflict','Pi 与宿主检查点序列不一致');
    // No dispatch until the real SDK has consumed the prior tool results.
    this.record.provider=event.provider;
    this.record.model=event.model;
    this.record.feedback=event.observations;
  }
  override async answer(response:StreamCompletionResult){
    this.pi!.respond(response);
    if(!response.toolCalls.length){
      await this.pi!.finish();
      this.ended=true;
    }
  }
  override async action(call:ModelToolCall){
    await super.action(call);
    await this.pi!.call(call);
  }
  override result(call:ModelToolCall,out:ToolExecutionOutput,automatic:boolean){
    if(!automatic)this.pi!.observe(call.id,out.outputForModel,out.status!=='done');
    super.result(call,out,automatic);
  }
  protected override async shutdown(){await this.pi?.close()}
}

export function createExecutor(runtime:AgentRuntime,input:ExecutionInput){
  const backend=runtime.engineOptions.executor??(runtime.engineOptions.channel?registeredExecutor():{kind:'native'} as const);
  return backend.kind==='pi'?new PiExecutor(runtime,input,backend.root):new NativeExecutor(runtime,input);
}
