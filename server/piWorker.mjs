// Isolated Pi SDK worker. The only external capability is the parent IPC
// channel. There is no HTTP client, shell, API key or project mount here.
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const sdk=process.argv[2],cwd=process.cwd();
const load=(file)=>import(pathToFileURL(path.join(sdk,'@earendil-works',file+'.js')).href);
let session;
let pending;
let turns=0,tools=0;
const send=message=>process.send(message);
const receive=type=>new Promise((resolve,reject)=>{
  if(pending)return reject(new Error('concurrent protocol input'));
  pending={type,resolve};
});
const fail=(stage,error)=>{
  // Error text can contain tool inputs or prompts. Keep only the class.
  send({type:'failure',stage,kind:error?.name??'Error'});
  process.exitCode=1;
};
async function start(config){
  const {createAgentSession,DefaultResourceLoader,ModelRuntime,SessionManager,SettingsManager}=
    await load('pi-coding-agent/dist/index');
  const {createAssistantMessageEventStream}=await load('pi-ai/dist/utils/event-stream');
  const {InMemoryCredentialStore}=await load('pi-ai/dist/auth/credential-store');
  const model={provider:config.provider,id:config.model,name:config.model,api:'openai-completions',
    baseUrl:'http://127.0.0.1:1',input:['text'],reasoning:false,
    contextWindow:config.contextWindow,maxTokens:config.maxTokens,
    cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  const modelRuntime=await ModelRuntime.create({credentials:new InMemoryCredentialStore(),modelsPath:null,
    refreshOnCreate:false,allowModelNetwork:false});
  // Register only a sentinel for the SDK's credential-presence check. Its
  // stream implementation below has no transport credentials or network.
  modelRuntime.registerProvider(model.provider,{baseUrl:model.baseUrl,api:model.api,apiKey:'host-managed',models:[model]});
  const settingsManager=SettingsManager.inMemory({retry:{enabled:false,maxRetries:0,provider:{maxRetries:0}},
    compaction:{enabled:false},cacheWarming:'off',extensions:[],skills:[],packages:[]});
  const resourceLoader=new DefaultResourceLoader({cwd,agentDir:cwd,settingsManager,noExtensions:true,
    noSkills:true,noThemes:true,noContextFiles:true,noPromptTemplates:true,systemPrompt:config.system,
    appendSystemPromptOverride:()=>[]});
  await resourceLoader.reload();
  const customTools=config.tools.map(t=>({...t,label:t.name,async execute(id,args){
    send({type:'tool',call:{id,name:t.name,arguments:args}});
    const response=await receive('observation');
    if(response.id!==id)throw new Error('tool identity');
    tools++;
    if(response.error)throw new Error(response.text);
    return {content:[{type:'text',text:response.text}],details:{}};
  }}));
  const created=await createAgentSession({cwd,agentDir:cwd,model,modelRuntime,resourceLoader,settingsManager,
    sessionManager:SessionManager.inMemory(cwd),thinkingLevel:'off',noTools:'builtin',
    tools:customTools.map(t=>t.name),customTools});
  session=created.session;
  if(created.modelFallbackMessage||created.extensionsResult.extensions.length)throw new Error('unexpected runtime');
  session.agent.toolExecution='sequential';
  session.agent.streamFunction=async(m,context)=>{
    const rows=context.messages.filter(v=>v.role==='toolResult');
    const latest=rows.at(-1);
    send({type:'request',provider:m.provider,model:m.id,step:turns++,tools:session.getActiveToolNames(),
      observations:rows.length,lastObservation:latest?.content?.find(item=>item.type==='text')?.text,
      lastToolId:latest?.toolCallId});
    const reply=await receive('reply');
    const stream=createAssistantMessageEventStream();
    const usage={input:reply.input,output:reply.output,cacheRead:0,cacheWrite:0,
      totalTokens:reply.input+reply.output,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
    const content=[...(reply.text?[{type:'text',text:reply.text}]:[]),
      ...reply.toolCalls.map(c=>({type:'toolCall',id:c.id,name:c.name,arguments:c.arguments}))];
    const result={role:'assistant',api:m.api,provider:m.provider,model:m.id,content,usage,
      stopReason:reply.toolCalls.length?'toolUse':'stop',timestamp:Date.now()};
    stream.push({type:'start',partial:{...result,content:[]}});
    stream.push({type:'done',reason:result.stopReason,message:result});
    stream.end();
    return stream;
  };
  await ask(config.prompt);
}
async function ask(prompt){
  await session.prompt(prompt,{expandPromptTemplates:false});
  const last=session.state.messages.at(-1);
  if(last?.role!=='assistant'||['error','aborted'].includes(last.stopReason))throw new Error('model turn stopped');
  send({type:'end',turns,tools});
}
process.on('disconnect',()=>process.exit(0));
process.on('message',msg=>{
  if(msg.type==='close'){session?.dispose();process.exit(0)}
  if(msg.type==='start'&&!session){void start(msg).catch(e=>fail('startup',e));return}
  if(msg.type==='append'&&session){void ask(msg.text).catch(e=>fail('followup',e));return}
  if(msg.type==='steer'&&session){void session.steer(msg.text).catch(e=>fail('steer',e));return}
  const resolve=pending?.resolve;
  if(!resolve||pending.type!==msg.type){fail('protocol');return}
  pending=undefined;
  resolve(msg);
});
