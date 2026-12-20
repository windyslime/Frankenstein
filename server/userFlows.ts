import { objectFrom } from './delivery';

type Point=[number,number];
type Step=
  | {act:'click'|'hover';target:string;at?:Point}
  | {act:'drag';target:string;from:Point;to:Point}
  | {act:'fill'|'select';target:string;value:string}
  | {act:'key';value:string}
  | {act:'wait';ms:number};
export interface UserFlow {goal:string;steps:Step[]}
export interface Survey {
  complete:boolean;
  trace:{act:string;target?:string;ok:boolean;notice?:string;change?:string}[];
  controls:{index:string;id?:string;role:string;label:string;disabled?:boolean;options?:string[]}[];
  body:string;
  viewport:number[];
  overflow:number;
}
const point=(v:unknown)=>Array.isArray(v)&&v.length===2&&v.every(n=>Number.isFinite(n)&&n>=0&&n<=1);
const small=(s:unknown,n=140):s is string=>typeof s==='string'&&s.length<=n&&!s.includes('\0');
function valid(value:unknown):value is Step {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const s=value as Record<string,unknown>;
  const keys=(...fields:string[])=>Object.keys(s).every(k=>k==='act'||fields.includes(k));
  if(s.act==='wait')return keys('ms')&&Number.isInteger(s.ms)&&Number(s.ms)>=50&&Number(s.ms)<=2500;
  if(s.act==='key')return keys('value')&&small(s.value)&&/^(?:Enter|Escape|Backspace|Tab|Delete|Arrow(?:Left|Right|Up|Down)| |[a-zA-Z0-9])$/.test(s.value);
  if(!small(s.target)||!s.target.trim())return false;
  switch(s.act) {
    case 'click': case 'hover': return keys('target','at')&&(s.at===undefined||point(s.at));
    case 'drag':return keys('target','from','to')&&point(s.from)&&point(s.to);
    case 'fill':case 'select':return keys('target','value')&&small(s.value,320);
    default:return false;
  }
}
export function readFlows(text:string):UserFlow[] {
  const {flows}=objectFrom(text);
  if(!Array.isArray(flows))return [];
  return flows.filter(f=>f&&typeof f==='object'&&small(f.goal,300)&&f.goal.trim()&&
    Array.isArray(f.steps)&&f.steps.length>0&&f.steps.length<=12&&f.steps.every(valid)&&
    f.steps.reduce((n:number,s:Step)=>n+(s.act==='wait'?s.ms:0),0)<=6000).slice(0,4);
}

export const flowProtocol=[
  '你是本地产品体验测试工程师。根据实际可见控件和用户目标设计最多四条高价值的操作路径，包含从输入到可见结果的主路径、关键边界或恢复、容易被忽略的交互。每条从全新页面开始。只返回 JSON {"flows":[{"goal":"操作和预期变化","steps":[{"act":"click","target":"标签"}]}]}。',
  'target 只允许唯一的控件文本、#id 或 @编号。后续弹出的控件可按真实标签定位。支持 click、hover（可选 at:[x,y]），drag（from 和 to），fill、select（value 是字符串），key（只带 value 键名），wait（只带 ms，50 至 2500），坐标是相对于目标的 0 至 1 比例。每条最多十二步，等待总计不超过六秒。不要输出代码、地址或选择器。避免下载、提交对外表单、外部导航和文件操作。',
].join('\n');

// Constant implementation running in a fresh isolated world. The only
// variable fragment is serialized, validated JSON. No action accepts JS,
// navigation, a path, a URL, a user-supplied selector or a privileged API.
export function pageSurvey(steps:Step[]=[]) {
  if(steps.length&&readFlows(JSON.stringify({flows:[{goal:'probe',steps}]})).length!==1)
    throw new Error('页面操作参数不合法');
  return 'const steps = '+JSON.stringify(steps)+';\n'+String.raw`
    const sleep=ms=>new Promise(ok=>setTimeout(ok,ms));
    const text=()=>String(document.body?.innerText||'').trim().slice(0,4200);
    const shown=e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0&&e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
    const controls=()=>Array.from(document.querySelectorAll('button,a,input,select,textarea,summary,canvas,[role="button"],[role="tab"],[role="option"],[role="menuitem"],[role="slider"],[contenteditable="true"],[tabindex="0"]')).filter(shown).slice(0,180);
    const labels=e=>[e.getAttribute('aria-label'),e.title,e.placeholder,e.innerText,e.labels?.[0]?.innerText,e.getAttribute('name'),e.getAttribute('alt')].map(s=>s?.trim()).filter(Boolean);
    const trace=[];
    const find=target=>{
      const list=controls();
      if(target[0]==='#')return document.getElementById(target.slice(1));
      if(/^@\d+$/.test(target))return list[Number(target.slice(1))];
      const eq=list.filter(e=>labels(e).includes(target));
      return eq.length===1?eq[0]:null;
    };
    function locate(e,p) {
      const r=e.getBoundingClientRect();
      const x=r.left+Math.max(.1,Math.min(r.width-.1,r.width*p[0]));
      const y=r.top+Math.max(.1,Math.min(r.height-.1,r.height*p[1]));
      if(x<0||x>=innerWidth||y<0||y>=innerHeight)throw Error('outside viewport');
      const hit=document.elementFromPoint(x,y);
      if(!hit||!e.contains(hit)||hit.closest('a,[download],iframe,input[type="file"],input[type="password"]'))
        throw Error('target obscured or unavailable');
      return [x,y];
    }
    async function* interact() {
    for(const s of steps){
      const before=text();
      const row={act:s.act,target:s.target,ok:false};
      trace.push(row);
      try{
        if(s.act==='wait')await sleep(s.ms);
        else if(s.act==='key'){
          if(document.activeElement?.matches('input[type="file"],input[type="password"],a,[download]'))
            throw Error('unsupported keyboard target');
          yield {act:'key',value:s.value};
        }else{
          const e=find(s.target);
          if(!e||!shown(e)||e.disabled||e.matches('a,[download],input[type="file"],input[type="password"]')||e.closest('a,[download]'))throw Error('missing, disabled or unsupported control');
          e.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
          if(e.matches('iframe,object,embed')||e.control?.matches('input[type="file"],input[type="password"]'))
            throw Error('unsupported control');
          if(s.act==='click'||s.act==='hover'||s.act==='drag'){
            const from=locate(e,s.from||s.at||[.5,.5]);
            yield {act:s.act,from,to:s.act==='drag'?locate(e,s.to):undefined};
          }else{
            locate(e,[.5,.5]);
            if(!e.matches('input,textarea,select'))throw Error('expected a form field');
            const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;
            if(!setter)throw Error('field has no setter');
            const v=s.act==='select'?[...e.options].find(o=>o.text.trim()===s.value)?.value??s.value:s.value;
            e.focus();setter.call(e,v);
            e.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
            e.dispatchEvent(new Event('change',{bubbles:true}));
            if(e.value!==v)row.notice='field changed or rejected input';
          }
        }
        await sleep(130);
        row.ok=true;
        const after=text();
        if(after!==before){
          let j=0;while(j<before.length&&after[j]===before[j])j++;
          row.change=after.slice(Math.max(0,j-18),j+160);
        }
      }catch(err){row.notice=String(err).slice(0,200);break;}
    }
    await sleep(180);
    return {complete:trace.every(r=>r.ok),trace,body:text(),viewport:[innerWidth,innerHeight],
      overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth),
      controls:controls().map((e,i)=>({index:'@'+i,id:e.id?'#'+e.id.slice(0,100):undefined,
        role:e.getAttribute('role')||e.type||e.tagName.toLowerCase(),
        label:(labels(e)[0]||'').slice(0,120),disabled:e.disabled||undefined,
        options:e.matches('select')?[...e.options].slice(0,12).map(o=>o.text.slice(0,64)):undefined}))};
    }
    const walk=interact();
    if(!steps.length)return (await walk.next()).value;
    globalThis.__frankWalk=walk;
    return await walk.next();
  `;
}

export type PageTarget = Extract<import('../src/types/verification').VerificationCheck,{entry:string}>;
export type WalkPage = (page:PageTarget, opening:import('../src/types/domain').Evidence)=>Promise<UserFlow[]>;

/** Keep all of the trace before spending space on repeated body text.
 * The report describes actions, not a model's interpretation of success. */
export function flowReport(probe:import('./headlessInspect').WebpageInspectResult) {
  const {screenshotSaved:_,evalResult,...facts}=probe;
  const observed=evalResult as Survey|undefined;
  if(!observed?.controls)return JSON.stringify(facts);
  const top=(a:string[])=>a.slice(0,3).map(s=>s.slice(0,200));
  const info={mode:facts.mode,viewport:facts.viewport,image:facts.image,visualCheck:facts.visualCheck,
    consoleErrors:top(facts.consoleErrors),consoleWarnings:top(facts.consoleWarnings),loadErrors:top(facts.loadErrors),
    pageErrors:top(facts.pageErrors),notFoundPaths:top(facts.notFoundPaths),evalError:facts.evalError,
    evalResult:{...observed},omittedControls:0};
  let text=JSON.stringify(info);
  if(text.length>7800){
    info.evalResult.body=observed.body.slice(0,1050);
    info.evalResult.controls=observed.controls.slice(0,60);
    for(;;){
      info.omittedControls=observed.controls.length-info.evalResult.controls.length;
      text=JSON.stringify(info);
      if(text.length<=7800||!info.evalResult.controls.length)break;
      info.evalResult.controls.pop();
    }
  }
  return text;
}

/** A plan can be used again after an edit. Test results never are.
 * Ignore volatile text, such as clocks, but never assume indices are stable
 * when the opening report omitted controls. */
export function flowLayout(report:string) {
  try {
    const {evalResult,omittedControls}=JSON.parse(report);
    if(omittedControls!==0||!evalResult?.complete||!Array.isArray(evalResult.viewport)||
        !Array.isArray(evalResult.controls)||!evalResult.controls.length)return;
    return JSON.stringify([evalResult.viewport,evalResult.controls]);
  } catch {return;}
}
