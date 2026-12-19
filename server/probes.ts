import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Evidence } from '../src/types/domain';
import { safePath } from './snapshots';
import { evaluateFilePolicy } from './policy';
import { executeAgentTool, type ToolExecutionContext } from './tools';
import { inspectWorkspaceWebpage, renderedPage } from './headlessInspect';

type Point = [number,number,number];
type Box = { min: Point; max: Point };
type JsonValue = string | number | boolean | null;
type Check = { criterion:string; file:string };
export type Probe = Check & (
  | { kind:'data'; pointer:string; expected:JsonValue }
  | { kind:'spatial'; left:string; right:string; relation:'above'|'separated'|'contains' }
  | { kind:'api'; url:string; method:'GET'|'POST'|'PUT'|'PATCH'|'DELETE'|'HEAD'|'OPTIONS'; body?:string; status:number; pointer?:string; expected?:JsonValue }
  | { kind:'performance'; command:string; maxMs:number }
  | { kind:'viewport'|'interaction'|'desktop'; width:number; height:number; target:string;
      click?:string; input?:string; value?:string; text?:string; beforeText?:string; repeatText?:string; separateFrom?:string }
);

const string=(v:unknown,n=300):v is string=>typeof v==='string' && !!v.trim() && !v.includes('\0') && v.length<=n;
const integer=(n:unknown,min:number,max:number)=>Number.isSafeInteger(n) && Number(n)>=min && Number(n)<=max;
const pointer=(v:unknown)=>typeof v==='string' && (v==='' || v.startsWith('/')) && v.length<=500;
const scalar=(v:unknown)=>v===null || typeof v==='boolean' || Number.isFinite(v) || (typeof v==='string' && v.length<=2000);
const selector=(value:unknown)=>value===undefined || string(value,120);
const invalid=():never=>{ throw new Error('专项验证参数、路径或验收编号不合法'); };

export function parseProbes(raw:unknown, workspace:string, criteria:string[]):Probe[] {
  if (raw===undefined) return [];
  if (!Array.isArray(raw) || raw.length>12) return invalid();
  return raw.map((p):Probe=>{
    if (!p || typeof p!=='object' || !criteria.includes(p.criterion) || !string(p.file) ||
        path.posix.normalize(p.file)!==p.file || !safePath(workspace,p.file) ||
        !/^[a-zA-Z0-9_\u4e00-\u9fff][\w.\u4e00-\u9fff /-]*$/.test(p.file)) return invalid();
    const fields=(...keys:string[])=>Object.keys(p).every(k=>['kind','criterion','file',...keys].includes(k));
    switch (p.kind) {
      case 'data':
        if (fields('pointer','expected') && p.file.endsWith('.json') && pointer(p.pointer) && scalar(p.expected)) return p;
        break;
      case 'spatial':
        if (fields('left','right','relation') && p.file.endsWith('.json') && pointer(p.left) && pointer(p.right) &&
            p.left!==p.right && ['above','separated','contains'].includes(p.relation)) return p;
        break;
      case 'api':
        if (fields('method','url','body','status','pointer','expected') && /\.[cm]?js$/.test(p.file) &&
            ['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].includes(p.method) && string(p.url) && /^\/(?!\/)[^\\\s]*$/.test(p.url) &&
            (!('body' in p) || (!['GET','HEAD'].includes(p.method) && string(p.body,4000))) &&
            integer(p.status,100,599) && ((!('pointer' in p) && !('expected' in p)) ||
              (p.method!=='HEAD' && pointer(p.pointer) && scalar(p.expected)))) return p;
        break;
      case 'performance':
        if (fields('command','maxMs') && string(p.command,1000) && integer(p.maxMs,1,300000)) return p;
        break;
      case 'viewport': case 'interaction': case 'desktop':
        if (fields('width','height','target','click','input','value','text','beforeText','repeatText','separateFrom') && /\.html?$/.test(p.file) &&
            integer(p.width,320,3000) && integer(p.height,300,2160) && string(p.target,120) && selector(p.click) &&
            selector(p.input) && selector(p.separateFrom) && (!('text' in p) || string(p.text,500)) &&
            (!('beforeText' in p) || string(p.beforeText,500)) &&
            (!('repeatText' in p) || (p.click && p.text && string(p.repeatText,500))) &&
            (p.input ? typeof p.value==='string' && p.value.length<=500 : p.value===undefined) &&
            (p.kind==='viewport' || ((p.click || p.input) && p.text))) return p;
        break;
    }
    return invalid();
  });
}

export function atPointer(root:unknown,key:string):unknown {
  if (!key) return root;
  let value=root;
  for (const token of key.slice(1).split('/')) {
    const name=token.replace(/~1/g,'/').replace(/~0/g,'~');
    if (!value || typeof value!=='object' || !Object.hasOwn(value,name)) throw new Error('缺少指定 JSON 字段');
    value=(value as Record<string,unknown>)[name];
  }
  return value;
}

export function boxRelation(a:unknown,b:unknown,relation:'above'|'contains'|'separated') {
  function valid(box:unknown):box is Box {
    const c=box as Box;
    return !!c && [c.min,c.max].every(v=>Array.isArray(v) && v.length===3 && v.every(Number.isFinite)) &&
      c.min.every((x,i)=>x<c.max[i]);
  }
  if (!valid(a)||!valid(b)) throw new Error('包围盒必须包含三维世界坐标 min、max，且体积大于零');
  if (relation==='above') return a.min[1]>=b.max[1];
  if (relation==='contains') return a.min.every((x,i)=>x<=b.min[i] && a.max[i]>=b.max[i]);
  return a.min.some((x,i)=>x>=b.max[i] || b.min[i]>=a.max[i]);
}

type Observation = Omit<Evidence,'id'>;
function pageScript(p:Extract<Probe,{width:number}>) {
  // Serialize selectors as data. The page's main JavaScript world cannot
  // replace the DOM functions used by this isolated observer.
  return 'const q='+JSON.stringify(p)+';\n'+[
    'const find=s=>{const node=document.querySelector(s);if(!node)throw Error("没有找到控件 "+s);return node};',
    'const visible=el=>{const r=el.getBoundingClientRect(),style=getComputedStyle(el),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);',
    'if(el.checkVisibility&&!el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}))return false;',
    'return r.width>0&&r.height>0&&r.left>=0&&r.top>=0&&r.right<=innerWidth+1&&r.bottom<=innerHeight+1&&style.visibility==="visible"&&Number(style.opacity)>0&&(hit===el||el.contains(hit))};',
    'const text=()=>document.querySelector(q.target)?.innerText?.trim()??"";',
    'const before=text(), initialOK=q.beforeText===undefined||before===q.beforeText;',
    'const usable=el=>visible(el)&&!el.matches(":disabled,[aria-disabled=true],[inert]")&&!el.closest("[inert]");',
    'if(q.input){const field=find(q.input);if(!usable(field)||field.readOnly)return {visible:false};field.value=q.value;field.dispatchEvent(new Event("input",{bubbles:true}));field.dispatchEvent(new Event("change",{bubbles:true}))}',
    'const click=()=>{const button=find(q.click); if(!usable(button))return false;button.click();return true};',
    'if(q.click&&!click())return {visible:false};',
    'await new Promise(r=>setTimeout(r,180));',
    'const first=text(), firstOK=(!q.text||first===q.text)&&visible(find(q.target));',
    'if(q.repeatText!==undefined){if(!click())return {visible:false};await new Promise(r=>setTimeout(r,180))}',
    'const el=find(q.target), r=el.getBoundingClientRect(), other=q.separateFrom?find(q.separateFrom):null;',
    'const b=other?.getBoundingClientRect();',
    'const separate=!b||visible(other)&&(r.right<=b.left||r.bottom<=b.top||b.right<=r.left||b.bottom<=r.top);',
    'const match=initialOK&&firstOK&&(q.repeatText===undefined||text()===q.repeatText);',
    'return {visible:visible(el),separate,match,changed:!(q.input||q.click)||before!==first,initialOK,firstOK,rect:r.toJSON(),viewport:[innerWidth,innerHeight]}',
  ].join('\n');
}

export async function runProbe(p:Probe,ctx:ToolExecutionContext,outDir:string,commands:Evidence[],noCommands:boolean):Promise<Observation> {
  const base={kind:'assertion' as const,validator:p.kind,criterion:p.criterion,label:p.criterion+' · '+p.kind+' · '+p.file};
  const finish=(ok:boolean,details:unknown,blocked=false):Observation=>({...base,ok,blocked,log:JSON.stringify(details)});
  const root=ctx.workspacePath;
  const pathname=path.join(root,p.file);
  if (!safePath(root,p.file) || !fs.statSync(pathname,{throwIfNoEntry:false})?.isFile()) return finish(false,'验证对象缺失');
  const permission=evaluateFilePolicy(p.file,'read',root,ctx.activeTier,ctx.rules,ctx.taskApprovedResources);
  if (permission.verdict==='deny' || (permission.verdict==='ask' && !await ctx.requestPermission({
    commandOrResource:'read_file '+p.file,approvalKey:'read:'+p.file,matchedRule:permission.matchedRule,
    expectedSideEffect:'在隔离目录读取专项验证的目标文件',
  }))) return finish(false,'禁止读取验证对象',true);
  try {
    if (p.kind==='data' || p.kind==='spatial') {
      if (fs.statSync(pathname).size>4*1024*1024) return finish(false,'JSON 文件超过 4 MiB');
      const data=JSON.parse(fs.readFileSync(pathname,'utf8'));
      if (p.kind==='data') {
        const actual=atPointer(data,p.pointer);
        if (!scalar(actual)) return finish(false,'指定字段不是可比的标量');
        return finish(isDeepStrictEqual(actual,p.expected),{pointer:p.pointer,actual,expected:p.expected});
      }
      const a=atPointer(data,p.left),b=atPointer(data,p.right);
      return finish(boxRelation(a,b,p.relation),{left:a,right:b,leftPointer:p.left,rightPointer:p.right,relation:p.relation});
    }
    if (p.kind==='performance') {
      const sample=commands.find(e=>e.kind==='command' && e.label===p.command);
      return finish(!!sample?.ok && sample.exitCode===0 && sample.durationMs!==undefined && sample.durationMs<=p.maxMs,
        {command:p.command,actualMs:sample?.durationMs,limitMs:p.maxMs},!!sample?.blocked || noCommands);
    }
    if (p.kind==='api') {
      if (noCommands) return finish(false,'禁止运行接口检查命令',true);
      const script='frank-api-'+randomUUID()+'.mjs';
      const marker=randomUUID();
      const content=[
        'const now=process.hrtime.bigint, encode=JSON.stringify, log=console.log.bind(console);',
        'const request=new Request('+JSON.stringify('https://offline.invalid'+p.url)+','+
          JSON.stringify({method:p.method,body:p.body})+');',
        'const {handle}=await import('+JSON.stringify('./'+p.file)+');',
        'const start=now(), response=await handle(request);',
        'if (!(response instanceof Response)) throw new Error("expected a Response");',
        'const raw=await response.text(), actualMs=Number(now()-start)/1e6;',
        'log('+JSON.stringify(marker)+'+encode({status:response.status,actualMs'+
          (p.pointer===undefined?'':',json:JSON.parse(raw)')+'}));',
      ].join('\n');
      fs.writeFileSync(path.join(root,script),content,{flag:'wx'});
      const command='node '+script;
      const out=await executeAgentTool({id:randomUUID(),name:'run_command',arguments:{command}},
        {...ctx,isolateCommand:true,requestPermission:question=>ctx.requestPermission({...question,
          expectedSideEffect:'在隔离副本调用 '+p.file+' 的 handle，使用本地 Request 对象 '+p.method+' '+p.url})});
      if (out.status!=='done'||out.commandResult?.exitCode!==0)
        return finish(false,out.outputForModel,out.status==='blocked'||out.commandResult?.exitCode===126);
      const lines=out.commandResult.lines.filter(line=>line.startsWith(marker));
      if (lines.length!==1) return finish(false,'未收到唯一的接口响应');
      const response=JSON.parse(lines[0].slice(marker.length));
      const actual=p.pointer===undefined ? undefined : atPointer(response.json,p.pointer);
      return finish(response.status===p.status && Number.isFinite(response.actualMs) && response.actualMs>=0 &&
        isDeepStrictEqual(actual,p.expected), {method:p.method,url:p.url,status:response.status,actualMs:response.actualMs,
          pointer:p.pointer,actual,expected:p.expected,expectedStatus:p.status});
    }
    fs.mkdirSync(outDir,{recursive:true,mode:0o700});
    const probe=await inspectWorkspaceWebpage({workspacePath:root,entryPath:p.file,viewportWidth:p.width,
      viewportHeight:p.height,signal:ctx.signal,waitMs:400,evalScript:pageScript(p),isolatedWorld:true,
      screenshotAbsPath:path.join(outDir,randomUUID()+'.png')});
    const v=probe.evalResult as Record<string,unknown>|undefined;
    const ok=renderedPage(probe) && v?.visible===true && v.separate===true && v.match===true && v.changed===true;
    return {...finish(ok,{viewport:[p.width,p.height],target:p.target,measurement:v,visual:probe.visualCheck,errors:[probe.evalError,...probe.loadErrors,...probe.pageErrors,...probe.consoleErrors,...probe.notFoundPaths].filter(Boolean)}),
      screenshot:probe.screenshotSaved ?? undefined};
  } catch(error) {
    ctx.signal.throwIfAborted();
    return finish(false,ctx.vault.redact(String(error)).slice(0,500));
  }
}
