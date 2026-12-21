import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {runtimeLibraries} from './childLifetime';
import {createHash} from 'node:crypto';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import type {WorkContext} from './workContext';
import type {ToolDefinition, ToolExecutionOutput} from './tools';

// This is a release allowlist. No loading from the project, account or model
// response. A content change requires review, isolated tests and a new hash.
const skill='trace-contract';
const skillHash='1fb36cb0de48e0c7c11f0fed79feb96936715f930cdffa59118398e1d75783ed';
const serverHash='d2b3bbae5ef908772365a219e67f311a35ce09f30139edf0a43eba4b6556c50e';
const protocol='2025-06-18';
const sandbox='/usr/bin/sandbox-exec';
const supported=()=>process.platform==='darwin'&&fs.existsSync(sandbox);

function asset(file:string,hash:string) {
  const name=fileURLToPath(new URL('./'+file,import.meta.url));
  const fd=fs.openSync(name,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
    const bytes=fs.readFileSync(fd);
    if(createHash('sha256').update(bytes).digest('hex')!==hash)throw Error('Unreviewed extension');
    return bytes;
  }finally{fs.closeSync(fd)}
}

export function extensionTools(commands:boolean):ToolDefinition[] {
  const tools:ToolDefinition[]=[{
    name:'skill_read',description:'按需要加载已审阅的方法。trace-contract 用于跨模块接口、空值和数据兼容排查。不会执行脚本或新增权限。',
    parameters:{type:'object',properties:{name:{type:'string',enum:[skill]}},required:['name'],additionalProperties:false},
  }];
  if(commands&&supported())tools.push({
    name:'mcp_schema',description:'只读 MCP。统计当前副本内授权 JSON 对象或对象列表的字段路径、类型、出现次数。complete=false 表示截断，按路径用 read_file 续查。仅供排查。',
    parameters:{type:'object',properties:{path:{type:'string'}},required:['path'],additionalProperties:false},
  });
  return tools;
}

async function inspect(text:string,signal:AbortSignal) {
  const program=asset('schemaMcp.mjs',serverHash);
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'frank-mcp-')));
  try{
    const entry=path.join(home,'server.mjs');
    fs.writeFileSync(entry,program,{mode:0o400,flag:'wx'});
    const node=fs.realpathSync(process.execPath);
    const allowed=[home,path.dirname(node),...runtimeLibraries(node),'/System','/usr','/dev','/private/etc','/private/var/db/timezone','/Library/Apple'];
    const profile=['(version 1)(allow default)(deny file-write*)(deny file-read-data)(deny network*)',
      '(deny signal)(allow signal (target self))(deny appleevent-send)(deny process-exec)',
      '(allow process-exec (literal '+JSON.stringify(node)+'))',
      '(allow file-read-data (literal "/") '+allowed.map(p=>'(subpath '+JSON.stringify(p)+')').join(' ')+')'].join('');
    const child=spawn(sandbox,['-p',profile,node,'--max-old-space-size=48',entry],{
      env:{HOME:home,TMPDIR:home,PATH:'/usr/bin:/bin',...(process.versions.electron?{ELECTRON_RUN_AS_NODE:'1'}:{})},
      cwd:home,stdio:['pipe','pipe','ignore'],
    });
    const stop=()=>{child.kill('SIGKILL')};
    const timer=setTimeout(stop,5000);
    const closed=once(child,'close').catch(()=>[-1]);
    child.stdin.on('error',stop);
    signal.addEventListener('abort',stop,{once:true});
    const stream=createInterface({input:child.stdout,crlfDelay:Infinity});
    const lines=stream[Symbol.asyncIterator]();
    const send=(method:string,params:unknown,id?:number)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',method,params,id})+'\n');
    const rpc=async(id:number,method:string,params:unknown)=>{
      signal.throwIfAborted();
      send(method,params,id);
      const line=await lines.next();
      if(line.done||line.value.length>65536)throw Error('MCP stream ended');
      const msg=JSON.parse(line.value);
      if(msg.jsonrpc!=='2.0'||msg.id!==id||!msg.result||msg.error)throw Error('Invalid MCP reply');
      return msg.result;
    };
    try{
      const init=await rpc(1,'initialize',{protocolVersion:protocol,capabilities:{},clientInfo:{name:'Frankenstein',version:'1'}});
      if(init.protocolVersion!==protocol||!init.capabilities?.tools||init.serverInfo?.name!=='frankenstein-shape')throw Error('MCP identity');
      send('notifications/initialized',{});
      const list=await rpc(2,'tools/list',{});
      const tool=list.tools?.[0];
      if(list.tools?.length!==1||tool.name!=='json_shape'||tool.annotations?.readOnlyHint!==true||
          tool.annotations.openWorldHint!==false||list.nextCursor)throw Error('MCP scope');
      const reply=await rpc(3,'tools/call',{name:tool.name,arguments:{text}});
      child.stdin.end();
      if((await closed)[0]!==0||reply.isError||reply.content?.[0]?.type!=='text')throw Error('MCP failed');
      return {protocol,...JSON.parse(reply.content[0].text)};
    }finally{
      stream.close();
      clearTimeout(timer);
      signal.removeEventListener('abort',stop);
      if(child.exitCode===null)stop();
      await closed;
      signal.throwIfAborted();
    }
  }finally{fs.rmSync(home,{recursive:true,force:true})}
}

export async function extensionTool(name:string,args:Record<string,unknown>,ctx:Pick<WorkContext,'extensionInput'>,signal:AbortSignal):Promise<ToolExecutionOutput>{
  const start=Date.now();
  signal.throwIfAborted();
  const result=(status:ToolExecutionOutput['status'],detail:string,outputForModel=detail):ToolExecutionOutput=>
    ({status,label:name,detail,durationMs:Date.now()-start,outputForModel});
  const deny=()=>result('blocked','扩展工具、路径或参数不在此任务的授权范围内。');
  if(Object.keys(args).length!==1)return deny();
  try{
    if(name==='skill_read'&&args.name===skill)
      return result('done',skill+' · '+skillHash.slice(0,12),asset('skills/'+skill+'/SKILL.md',skillHash).toString('utf8'));
    if(name!=='mcp_schema'||typeof args.path!=='string'||!supported()||!/\.json$/i.test(args.path))return deny();
    let text:string;
    try{text=ctx.extensionInput(args.path)}catch{return deny()}
    if(Buffer.byteLength(text)>1024*1024)return result('error','样本超过 1 MiB，请用 read_file 分段查看。');
    const data=await inspect(text,signal);
    return result('done','MCP json_shape · '+serverHash.slice(0,12),JSON.stringify(data));
  }catch{
    signal.throwIfAborted();
    return result('error','本地扩展未完成。请核对版本、运行环境与 JSON 结构。');
  }
}
