import fs from 'node:fs';
import path from 'node:path';
import {runRequests} from './apiChecks';
import {verifyRoundTrip} from './fullStack';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Evidence } from '../src/types/domain';
import { safePath } from './snapshots';
import { commandBlocker, RunFailure } from './failures';
import { meetsLimit, bounds, boxRelation } from './proof';
import {validSeries} from './performanceSeries';
export { boxRelation } from './proof';
import { evaluateFilePolicy } from './policy';
import type { ToolExecutionContext } from './tools';
import { inspectWorkspaceWebpage, renderedPage } from './headlessInspect';
import { API_METHODS, PROBE_FIELDS, PROBE_KINDS, PROBE_RELATIONS, TIMING_COMPARISONS, VIEWPORT_LIMITS } from '../src/types/verification';

export type Probe = import('../src/types/verification').ProbeSpec & { criterion: string };
const string=(v:unknown,n=300):v is string=>typeof v==='string' && !!v.trim() && !v.includes('\0') && v.length<=n;
const integer=(n:unknown,min:number,max:number)=>Number.isSafeInteger(n) && Number(n)>=min && Number(n)<=max;
const pointer=(v:unknown)=>typeof v==='string' && (v==='' || v.startsWith('/')) && v.length<=500;
const scalar=(v:unknown):v is import('../src/types/verification').JsonValue=>v===null || typeof v==='boolean' || Number.isFinite(v) || (typeof v==='string' && v.length<=2000);
const selector=(value:unknown)=>value===undefined || string(value,120);
const FILE_PATH = /^[a-zA-Z0-9_\u4e00-\u9fff][\w.\u4e00-\u9fff /-]*$/;

// Return the first problem with one draft probe, or undefined when it is valid.
// `contract.ts` reuses this to report a field-specific path for invalid draft
// probes instead of a single opaque error.
export function probeProblem(p: unknown, workspace: string, criteria?: string[]):{field:string;message:string}|undefined {
  const bad = (field: string, message: string) => ({ field, message });
  if (!p || typeof p !== 'object' || Array.isArray(p)) return bad('', 'probe 必须是对象');
  const raw = p as Record<string, unknown>;
  if (criteria && (typeof raw.criterion !== 'string' || !criteria.includes(raw.criterion)))
    return bad('criterion', '验收编号不匹配');
  if (!string(raw.file)) return bad('file', 'probe 缺少必填字段 file');
  if (path.posix.normalize(raw.file) !== raw.file || !safePath(workspace, raw.file) || !FILE_PATH.test(raw.file))
    return bad('file', '需要工作区相对路径');
  const kind = PROBE_KINDS.find(k => k === raw.kind);
  if (!kind) return bad('kind', '必须为 ' + PROBE_KINDS.join('/'));
  const allowed = ['kind', 'criterion', 'file', ...PROBE_FIELDS[kind]];
  const extra = Object.keys(raw).find(k => !allowed.includes(k));
  if (extra !== undefined) return bad(extra, '未知字段，只接受 ' + allowed.join('/'));
  if ('maxMs' in raw && (!Number.isFinite(raw.maxMs) || Number(raw.maxMs) <= 0 || Number(raw.maxMs) > 300000))
    return bad('maxMs', '毫秒数须大于 0 且不超过 300000');
  if ('comparison' in raw && (!('maxMs' in raw) || !TIMING_COMPARISONS.some(c => c === raw.comparison)))
    return bad('comparison', '需要 maxMs，比较符为 ' + TIMING_COMPARISONS.join('/'));
  switch (kind) {
    case 'json': case 'data': case 'spatial':
      if (!raw.file.endsWith('.json')) return bad('file', '必须以 .json 结尾');
      if (kind === 'data') {
        if (!pointer(raw.pointer)) return bad('pointer', '需要 JSON Pointer');
        if (!scalar(raw.expected)) return bad('expected', '需要 JSON 标量');
      } else if (kind === 'spatial') {
        if (!pointer(raw.left)) return bad('left', '需要 JSON Pointer');
        if (!pointer(raw.right) || raw.left === raw.right) return bad('right', '需要不同于 left 的 JSON Pointer');
        if (!PROBE_RELATIONS.some(r => r === raw.relation)) return bad('relation', '必须为 ' + PROBE_RELATIONS.join('/'));
      }
      break;
    case 'api':
      if('next' in raw){
        if(!Array.isArray(raw.next)||!raw.next.length||raw.next.length>20)return bad('next','需要 1 至 20 个后续操作');
        let parallel=1;
        for(const [i,step] of raw.next.entries()){
          if(!step||typeof step!=='object'||Array.isArray(step)||['criterion','file','kind','next'].some(k=>Object.hasOwn(step,k)))
            return bad('next.'+i,'操作必须沿用同一处理器');
          const {restart,concurrent,...request}=step;
          parallel=concurrent?parallel+1:1;
          if(('restart'in step&&restart!==true)||('concurrent'in step&&concurrent!==true)||restart&&concurrent||parallel>4)
            return bad('next.'+i,'新进程和并发调用互斥，同组最多四个请求');
          const issue=probeProblem({kind:'api',file:raw.file,...request},workspace);
          if(issue)return bad('next.'+i+'.'+issue.field,issue.message);
        }
      }
      if (!/\.[cm]?js$/.test(raw.file)) return bad('file', '需要 .js/.mjs/.cjs 文件');
      if (!API_METHODS.some(m => m === raw.method)) return bad('method', '必须为 ' + API_METHODS.join('/'));
      if (!string(raw.url) || !/^\/(?!\/)[^\\\s]*$/.test(raw.url)) return bad('url', '需要以 / 开头的请求路径');
      if ('body' in raw && (raw.method === 'GET' || raw.method === 'HEAD' || !string(raw.body, 4000)))
        return bad('body', '需要字符串，GET/HEAD 不接受请求体');
      if (!integer(raw.status, 100, 599)) return bad('status', '需要 100-599 的整数');
      if ('pointer' in raw || 'expected' in raw) {
        if (raw.method === 'HEAD' || !pointer(raw.pointer)) return bad('pointer', '需要 JSON Pointer，HEAD 不支持');
        if (!scalar(raw.expected)) return bad('expected', '需要与 pointer 配对的 JSON 标量');
      }
      break;
    case 'fullstack': {
      const {minWidth,maxWidth,minHeight,maxHeight}=VIEWPORT_LIMITS;
      if(!integer(raw.width,minWidth,maxWidth)||!integer(raw.height,minHeight,maxHeight))
        return bad('width','需要支持的页面尺寸');
      if(!/\.html?$/.test(raw.file))return bad('file','需要 HTML 入口');
      if(!string(raw.handler)||!FILE_PATH.test(raw.handler)||!/\.[cm]?js$/.test(raw.handler)||
        path.posix.normalize(raw.handler)!==raw.handler||!safePath(workspace,raw.handler))
        return bad('handler','需要工程内的 JS 处理器');
      if(!string(raw.url,140)||!/^\/api(?:\/[a-zA-Z0-9_-]+)+$/.test(raw.url))return bad('url','只支持本地 /api/ 路由');
      if(!string(raw.pointer,140)||!/^((\/)[\w-]+)+$/.test(raw.pointer))
        return bad('pointer','需要 JSON 字段路径');
      if(!integer(raw.status,200,299))return bad('status','需要 POST 成功状态码');
      const ids=[raw.input,raw.click,raw.target];
      if(new Set(ids).size!==3||ids.some(id=>!string(id,120)||!/^#[\p{L}\d_-]+$/u.test(id)))
        return bad('target','需要三个不同的 #id');
      if(!string(raw.value,120)||!string(raw.text,260)||!string(raw.beforeText,260)||
        raw.text.split(raw.value).length!==2||raw.beforeText.includes(raw.value))
        return bad('text','操作前不应存在样本，结果文字应包含一次输入值');
      break;
    }
    case 'performance':
      if (!string(raw.command, 1000) || raw.command !== raw.command.trim()) return bad('command', '需要不含首尾空格的命令');
      if (!('maxMs' in raw)) return bad('maxMs', '需要耗时上限（毫秒）');
      if(['samples','statistic','warmups','expectedOutput','maxRssMiB'].some(k=>k in raw)){
        if(!integer(raw.samples,3,100))return bad('samples','独立进程采样需 3 至 100 次');
        if(!integer(raw.warmups,0,10))return bad('warmups','需明确 0 至 10 次预热');
        if(raw.statistic!=='median'&&raw.statistic!=='p95')return bad('statistic','选 median 或 p95');
        if(!string(raw.expectedOutput,2000)||raw.expectedOutput.trimEnd()!==raw.expectedOutput)
          return bad('expectedOutput','需预先指定可核对的非空输出，去掉末尾空白');
        if('maxRssMiB' in raw&&(!Number.isFinite(raw.maxRssMiB)||Number(raw.maxRssMiB)<=0))
          return bad('maxRssMiB','内存上限需大于零');
        if(!raw.command.split(' ').includes(raw.file)||!/^([\p{L}\d_./-]+)( [\p{L}\d_./-]+)*$/u.test(raw.command)||
           raw.command.includes('..'))return bad('command','重复测量只接受明确引用目标文件的单条本地命令');
      }
      break;
    case 'viewport': case 'interaction': case 'desktop': {
      if (!/\.html?$/.test(raw.file)) return bad('file', '需要 HTML 文件');
      const {minWidth,maxWidth,minHeight,maxHeight} = VIEWPORT_LIMITS;
      if (!integer(raw.width, minWidth, maxWidth)) return bad('width', `需要 ${minWidth}-${maxWidth} 的整数`);
      if (!integer(raw.height, minHeight, maxHeight)) return bad('height', `需要 ${minHeight}-${maxHeight} 的整数`);
      if (!string(raw.target, 120)) return bad('target', '需要目标选择器');
      for (const key of ['click', 'input', 'separateFrom'])
        if (!selector(raw[key])) return bad(key, '需要 120 字以内的选择器');
      for (const key of ['text', 'beforeText', 'repeatText'])
        if (key in raw && !string(raw[key], 500)) return bad(key, '需要 500 字以内的文字');
      if ('repeatText' in raw && !(raw.click && raw.text)) return bad('repeatText', '需要 click 和 text');
      if (raw.input ? typeof raw.value !== 'string' || raw.value.length > 500 : raw.value !== undefined)
        return bad('value', '必须与 input 配对，最多 500 字');
      if (kind !== 'viewport' && !(raw.click || raw.input)) return bad('click', '需要 click 或 input+value');
      if (kind !== 'viewport' && !raw.text) return bad('text', '需要操作后的目标文字');
    }
  }
}

export function parseProbes(raw:unknown, workspace:string, criteria:string[],
  stage: 'requirement' | 'planning' = 'planning'):Probe[] {
  const invalid = (detail?: string): never => {
    throw new RunFailure(stage, '专项验证参数、路径或验收编号不合法' + (detail ? '：' + detail : ''));
  };
  if (raw===undefined) return [];
  if (!Array.isArray(raw) || raw.length>12) return invalid();
  return raw.map((p):Probe=>{
    const problem = probeProblem(p, workspace, criteria);
    return problem ? invalid(problem.field + '：' + problem.message) : p as Probe;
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

type Observation = Omit<Evidence,'id'>;
function pageScript(p:Exclude<Extract<Probe,{width:number}>,{kind:'fullstack'}>) {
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

export async function runProbe(p:Probe,ctx:ToolExecutionContext,outDir:string,commands:Evidence[],noCommands:boolean,
  fork?:()=>string):Promise<Observation> {
  const base={kind:'assertion' as const,validator:p.kind,criterion:p.criterion,label:p.criterion+' · '+p.kind+' · '+p.file};
  const finish = (ok: boolean, details: unknown, blockedBy?: Evidence['blockedBy']): Observation =>
    ({ ...base, ok: ok && !blockedBy, blocked: !!blockedBy, blockedBy, log: JSON.stringify(details) });
  // Persist only the measured scalar. Withhold unexpected text that could
  // contain private file or response content from durable observations.
  const measured = (v: unknown, expected: unknown) =>
    scalar(v) && (typeof v !== 'string' || (v === expected && ctx.vault.redact(v) === v)) ? v : undefined;
  const root=ctx.workspacePath;
  const pathname=path.join(root,p.file);
  if (!safePath(root,p.file) || !fs.statSync(pathname,{throwIfNoEntry:false})?.isFile()) return finish(false,'验证对象缺失');
  const permission=evaluateFilePolicy(p.file,'read',root,ctx.activeTier,ctx.rules,ctx.taskApprovedResources);
  if (permission.verdict==='deny' || (permission.verdict==='ask' && !await ctx.requestPermission({
    commandOrResource:'read_file '+p.file,approvalKey:'read:'+p.file,matchedRule:permission.matchedRule,
    expectedSideEffect:'在隔离目录读取专项验证的目标文件',
  }))) return finish(false,'禁止读取验证对象','permission');
  try {
    if (p.kind==='json' || p.kind==='data' || p.kind==='spatial') {
      if (fs.statSync(pathname).size>4*1024*1024) return finish(false,'JSON 文件超过 4 MiB');
      const data=JSON.parse(fs.readFileSync(pathname,'utf8'));
      if (p.kind==='json') return { ...finish(true, {parseable:true}), observation:{ jsonValid:true } };
      if (p.kind==='data') {
        const actual=atPointer(data,p.pointer);
        if (!scalar(actual)) return finish(false,'指定字段不是可比的标量');
        const ok = isDeepStrictEqual(actual,p.expected);
        return { ...finish(ok,{pointer:p.pointer,actual,expected:p.expected}), observation: { actual: measured(actual,p.expected) } };
      }
      const left=bounds(atPointer(data,p.left)),right=bounds(atPointer(data,p.right));
      return { ...finish(boxRelation(left,right,p.relation),{left,right,leftPointer:p.left,rightPointer:p.right,relation:p.relation}),
        observation: { left, right } };
    }
    if (p.kind==='performance') {
      const sample=commands.find(e=>e.kind==='command' && e.command===p.command);
      const blockedBy = noCommands ? 'permission' : sample?.blockedBy ?? commandBlocker(sample?.exitCode, sample?.blocked);
      const series=sample?.observation?.series;
      return { ...finish(!!sample?.ok && sample.exitCode===0 && validSeries(p,series,sample.durationMs) && meetsLimit(sample.durationMs, p.maxMs, p.comparison),
        {command:p.command,actualMs:sample?.durationMs,limitMs:p.maxMs},blockedBy),
        observation: { actualMs: sample?.durationMs,...(series&&{series}) } };
    }
    if(p.kind==='fullstack'){
      if(noCommands)return finish(false,'已禁止启动服务端处理器','permission');
      if(!fork)return finish(false,'缺少隔离副本，未启动服务端','environment');
      if(probeProblem(p,root))return finish(false,'服务端验证计划已失效');
      const policy=evaluateFilePolicy(p.handler,'read',root,ctx.activeTier,ctx.rules,ctx.taskApprovedResources);
      if(policy.verdict==='deny'||policy.verdict==='ask'&&!await ctx.requestPermission({
        commandOrResource:'read_file '+p.handler,approvalKey:'read:'+p.handler,matchedRule:policy.matchedRule,
        expectedSideEffect:'在独立副本中检查页面数据保存与重开',
      }))return finish(false,'禁止读取处理器','permission');
      fs.mkdirSync(outDir,{recursive:true,mode:0o700});
      return {...base,...await verifyRoundTrip(p,ctx,outDir,fork)};
    }
    if (p.kind==='api') {
      if (noCommands) return finish(false,'禁止运行接口检查命令','permission');
      const requests=[p,...p.next??[]];
      const {rows,error,blocked}=await runRequests(p.file,requests,ctx);
      if(!rows)return finish(false,error,blocked);
      const ok=rows.length===requests.length&&requests.every((q,i)=>rows[i].status===q.status&&
        (q.maxMs===undefined||meetsLimit(rows[i].actualMs,q.maxMs,q.comparison))&&
        (q.pointer===undefined||isDeepStrictEqual(rows[i].actual,q.expected)));
      const {status,actualMs,actual}=rows[0];
      const sequence=p.next?{responses:rows}:{};
      return {...finish(ok,{method:p.method,url:p.url,status,actualMs,pointer:p.pointer,actual,expected:p.expected,
        expectedStatus:p.status,...sequence}),observation:{status,actualMs,actual,...sequence}};
    }
    fs.mkdirSync(outDir,{recursive:true,mode:0o700});
    const probe=await inspectWorkspaceWebpage({workspacePath:root,entryPath:p.file,viewportWidth:p.width,
      viewportHeight:p.height,signal:ctx.signal,waitMs:400,evalScript:pageScript(p),isolatedWorld:true,
      screenshotAbsPath:path.join(outDir,randomUUID()+'.png')});
    const v=probe.evalResult as Record<string,unknown>|undefined;
    const ok=renderedPage(probe) && probe.viewport?.width===p.width && probe.viewport?.height===p.height &&
      v?.visible===true && v.separate===true && v.match===true && v.changed===true;
    return {...finish(ok,{viewport:[p.width,p.height],target:p.target,measurement:v,visual:probe.visualCheck,errors:[probe.evalError,...probe.loadErrors,...probe.pageErrors,...probe.consoleErrors,...probe.notFoundPaths].filter(Boolean)}),
      observation: {visible:v?.visible === true, changed:v?.changed === true, separate:v?.separate===true,
        match:v?.match===true,viewport:probe.viewport,image:probe.image},
      ...(probe.mode==='static-fallback' || probe.unavailable ? {blocked:true,blockedBy:'environment' as const} : {}),
      screenshot:probe.screenshotSaved ?? undefined};
  } catch(error) {
    ctx.signal.throwIfAborted();
    return finish(false,ctx.vault.redact(String(error)).slice(0,500));
  }
}
