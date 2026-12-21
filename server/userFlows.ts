import { textPageBytes } from './textWindow';
import { registeredMethod } from './publicSurface';
import { objectFrom } from './delivery';

type Point=[number,number];
type PointerOptions = {
  button?:'left'|'middle'|'right';
  modifiers?:('Alt'|'Control'|'Meta'|'Shift')[];
};
type FixtureFormat='json'|'csv'|'txt';
type Step=
  | {act:'capture'|'reopen'}
  | {act:'motion';target:string;ms:number;minChanges:number}
  | {act:'resize';width:number;height:number}
  | {act:'assert';field:'text'|'value'|'checked'|'focused'|'visible';target:string;equals:string|boolean}
  | {act:'wheel';target:string;at?:Point;dy:number}
  | {act:'hover'|'doubleClick';target:string;at?:Point}
  | ({act:'click';target:string;at?:Point} & PointerOptions)
  | ({act:'drag';target:string;from:Point;to:Point;toTarget?:string} & PointerOptions)
  | {act:'fill'|'select';target:string;value:string}
  | {act:'importText';target:string;format:FixtureFormat;value:string}
  | {act:'restoreExport';target:string}
  | {act:'key';value:string;holdMs?:number}
  | {act:'wait';ms:number};
export interface UserFlow {goal:string;steps:Step[];readout?:string}
interface StepReceipt extends PointerOptions {
  motion?:{source:'chromium-compositor';durationMs:number;frames:number;changes:number;updatesPerSecond:number;
    p95GapMs:number|null;samples:{atMs:number;digest:string}[]};
  actual?:string|boolean;
  act:string;target?:string;value?:string;dy?:number;ok:boolean;notice?:string;change?:string;
  hit?:{role:string;xy:Point};
  visibleFraction?:number;
  keyHit?:{role:string;code:string};
  keyRelease?:{code:string};holdMs?:number;heldMs?:number;
  release?:{role:string;xy:Point};
  inputTrusted?:boolean;
  bytes?:number;
  format?:FixtureFormat;
  states?:{control:string;key:string;from:string;to:string}[];
}
export interface Survey {
  complete:boolean;
  trace:StepReceipt[];
  controls:{index:string;id?:string;role:string;label:string;rect?:number[];value?:string;disabled?:boolean;options?:string[]}[];
  fileInputs?:{index:string;id?:string;label:string;accept:string}[];
  omittedFileInputs?:number;
  body:string;
  viewport:number[];
  overflow:number;
  omittedControls?:number;
  omittedText?:number;
}
const point=(v:unknown)=>Array.isArray(v)&&v.length===2&&v.every(n=>Number.isFinite(n)&&n>=0&&n<=1);
const small=(s:unknown,n=140):s is string=>typeof s==='string'&&s.length<=n&&!s.includes('\0');
export function validFlowStep(value:unknown):value is Step {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const s=value as Record<string,unknown>;
  const keys=(...fields:string[])=>Object.keys(s).every(k=>k==='act'||fields.includes(k));
  if(s.act==='capture'||s.act==='reopen')return keys();
  if(s.act==='motion')return keys('target','ms','minChanges')&&small(s.target)&&/^#[\p{L}\p{N}_-]+$/u.test(s.target)&&
    Number.isInteger(s.ms)&&Number(s.ms)>=500&&Number(s.ms)<=2500&&
    Number.isInteger(s.minChanges)&&Number(s.minChanges)>=2&&Number(s.minChanges)<=120;
  if(s.act==='resize')return keys('width','height')&&Number.isInteger(s.width)&&Number(s.width)>=320&&Number(s.width)<=1920&&
    Number.isInteger(s.height)&&Number(s.height)>=240&&Number(s.height)<=1200;
  if(s.act==='assert')return keys('target','field','equals')&&small(s.target)&&!!s.target.trim()&&
    ((['value','text'].includes(String(s.field))&&typeof s.field==='string'&&small(s.equals,320)&&!!s.equals.trim())||
      (['visible','checked','focused'].includes(String(s.field))&&typeof s.field==='string'&&typeof s.equals==='boolean'));
  if(s.act==='wait')return keys('ms')&&Number.isInteger(s.ms)&&Number(s.ms)>=50&&Number(s.ms)<=2500;
  if(s.act==='key'&&s.holdMs!==undefined)return keys('value','holdMs')&&small(s.value)&&
    /^(?:Arrow(?:Left|Right|Up|Down)| |[a-zA-Z0-9])$/.test(s.value)&&
    Number.isInteger(s.holdMs)&&Number(s.holdMs)>=50&&Number(s.holdMs)<=2500;
  if(s.act==='key')return keys('value')&&small(s.value)&&/^(?:Enter|Escape|Backspace|Tab|Delete|Arrow(?:Left|Right|Up|Down)| |[a-zA-Z0-9]|(?:Control|Meta)\+(?:Shift\+)?z|Control\+y)$/.test(s.value);
  if(!small(s.target)||!s.target.trim())return false;
  if(s.act==='importText'||s.act==='restoreExport'){
    if(!/^(?:#[^\s]+|@file(?:0|[1-9]\d?))$/.test(s.target))return false;
    if(s.act==='restoreExport')return keys('target');
    return keys('target','format','value')&&typeof s.format==='string'&&
      ['json','csv','txt'].includes(s.format)&&small(s.value,4096);
  }
  const pointer=()=> (s.button===undefined||s.button==='left'||s.button==='middle'||s.button==='right')&&
    (s.modifiers===undefined||Array.isArray(s.modifiers)&&s.modifiers.length<=4&&
      new Set(s.modifiers).size===s.modifiers.length&&s.modifiers.every(k=>['Alt','Control','Meta','Shift'].includes(k)));
  switch(s.act) {
    case 'wheel':return keys('target','at','dy')&&Number.isInteger(s.dy)&&Math.abs(Number(s.dy))<=1200&&s.dy!==0&&
      (s.at===undefined||point(s.at));
    case 'click':return keys('target','at','button','modifiers')&&pointer()&&(s.at===undefined||point(s.at));
    case 'doubleClick':case 'hover': return keys('target','at')&&(s.at===undefined||point(s.at));
    case 'drag':return keys('target','from','to','toTarget','button','modifiers')&&pointer()&&point(s.from)&&point(s.to)&&
      (s.toTarget===undefined||small(s.toTarget)&&!!s.toTarget.trim());
    case 'fill':case 'select':return keys('target','value')&&small(s.value,320);
    default:return false;
  }
}
function validFixtures(steps:Step[]){
  let bytes=0,canExport=false;
  let afterInput=false,sampled=false;
  const reopen=steps.findIndex(s=>s.act==='reopen');
  if(reopen>=0&&(!reopen||!steps.slice(reopen+1).some(s=>s.act==='assert')||
     steps.filter(s=>s.act==='reopen').length>1))return false;
  for(const step of steps){
    if(step.act==='motion'){
      if(!afterInput||sampled)return false;
      sampled=true;
    }
    if(['key','click','doubleClick','drag','fill','select','hover','wheel'].includes(step.act))afterInput=true;
    if(step.act==='reopen')afterInput=false;
    if(step.act==='click'||step.act==='doubleClick'||step.act==='key')canExport=true;
    if(step.act==='restoreExport'&&!canExport)return false;
    if(step.act==='importText'&&(bytes+=Buffer.byteLength(step.value))>4096)return false;
  }
  return true;
}
function usefulCaptures(steps:Step[]) {
  let changed=false,count=0;
  for(const step of steps){
    if(step.act==='capture'){
      if(!changed||++count>2)return false;
      changed=false;
    }else if(step.act!=='wait')changed=true;
  }
  return !count||changed;
}
export function readFlows(text:string,methods:string[]=[]):UserFlow[] {
  const {flows}=objectFrom(text);
  if(!Array.isArray(flows))return [];
  return flows.filter(f=>f&&typeof f==='object'&&small(f.goal,300)&&f.goal.trim()&&
    Object.keys(f).every(k=>['goal','steps','readout'].includes(k))&&
    (f.readout===undefined||registeredMethod(f.readout,methods))&&
    Array.isArray(f.steps)&&f.steps.length>0&&f.steps.length<=12&&f.steps.every(validFlowStep)&&validFixtures(f.steps)&&usefulCaptures(f.steps)&&
    f.steps.reduce((n:number,s:Step)=>n+(s.act==='wait'||s.act==='motion'?s.ms:s.act==='key'?s.holdMs??0:0),0)<=6000).slice(0,4);
}

export const flowProtocol=[
  '需要检查持续变化时，可在实际操作后插入一次 {"act":"motion","target":"#stage","ms":1200,"minChanges":3}。选择位置固定、无遮挡的可见容器。采样 500 至 2500 毫秒，要求 2 至 120 次区域画面变化。此数值只反映当前窗口实测变化，不能替代功能断言、导出回放或显示设备帧率。',
  '根据原始需求给关键结果加入可观察断言，例如 {"act":"assert","target":"#result","field":"text","equals":"实际预期文字"}。仅在预期明确时使用。text、value 精确匹配非空字符串，focused、checked、visible 匹配布尔值。核实保存时在操作后插入一次 {"act":"reopen"}，宿主关闭旧窗口后重新打开同一入口，必须随后断言真实保存内容。resize 用 width 320 至 1920 和 height 240 至 1200 调整窗口。',
  '你是本地产品体验测试工程师。根据实际可见控件和用户目标设计最多四条高价值的操作路径，包含从输入到可见结果的主路径、关键边界或恢复、容易被忽略的交互。每条从全新页面开始。只返回 JSON {"flows":[{"goal":"操作和预期变化","steps":[{"act":"click","target":"标签"}]}]}。',
  'target 只允许唯一的控件文本、#id 或 @编号。后续弹出的控件可按真实标签定位。支持 click、doubleClick、hover、wheel（滚轮带非零整数 dy，负为上，绝对值至多 1200，可选 at:[x,y]），drag（from 和 to），fill、select（value 是字符串），key（value 为键名，方向键、单个字母、数字、空格可加 holdMs 连续按住 50 至 2500 毫秒），wait（只带 ms，50 至 2500），坐标是相对于目标的 0 至 1 比例。每条最多十二步，按住与等待总计不超过六秒。不要输出代码、地址或选择器。明确要求导出时可点本地应用的导出按钮，宿主会拦截下载。禁止提交对外表单、外部导航和文件操作。',
  'click 和 drag 可附 button（默认 left，另有 middle、right）与 modifiers（Shift、Control、Alt、Meta 组成的数组），只对当次操作生效。按应用实际交互核对多选、平移等行为。',
  '跨控件拖动时在 drag 中加 toTarget，to 是终点控件内的比例。撤销或重做可用 key 值 Control+z、Control+Shift+z、Control+y、Meta+z 或 Meta+Shift+z。用 fill 设置输入框值（含数字、颜色和可编辑文本），select 设置下拉框，禁止点击系统选色器或日期选择器。禁止操作系统对话框。',
  '只有明确的 fileInputs 控件可用内存测试文件，target 用 #id 或 @file0 等独立编号。可用 {"act":"importText","target":"@file0","format":"json","value":"{}"}，格式限 json、csv、txt，一条路径内样本文字合计最多 4096 字节。也可点击导出、改变内容，再用 {"act":"restoreExport","target":"@file0"} 回放同一页面的首个可读取文本导出（至多 256 KiB）。检查实际恢复的内容。文件输入是模拟事件，不能证明系统选择器有效。禁止指定路径、文件名或操作本机文件。',
  '每条路径都有最终截图。关键中间画面之后会消失时，可在两次实际操作之间插入 {"act":"capture"}，每条最多两次，计入步骤数。截图按操作先后排列，最后是结束画面。等待和截图本身不证明响应。',
  '同一功能有多种必需输入方式时分别实测。click、doubleClick、hover 也可带 at:[x,y]。对照截图和 rect=[左,上,宽,高]，用目标内的比例定位，不要直接用屏幕坐标。操作后保留能观察到结果的画面，必要时等待过渡完成。步骤执行完不代表功能有效。',
].join('\n');

// Constant implementation running in a fresh isolated world. The only
// variable fragment is serialized, validated JSON. No action accepts JS,
// navigation, a path, a URL, a user-supplied selector or a privileged API.
export function pageSurvey(steps:Step[]=[]) {
  if(steps.length&&readFlows(JSON.stringify({flows:[{goal:'probe',steps}]})).length!==1)
    throw new Error('页面操作参数不合法');
  return 'const steps = '+JSON.stringify(steps)+'; const pageSize = '+textPageBytes+';\n'+String.raw`
    const sleep=ms=>new Promise(ok=>setTimeout(ok,ms));
    const text=()=>String(document.body?.innerText||'').trim();
    const shown=e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0&&e.checkVisibility({checkOpacity:true,checkVisibilityCSS:true});
    const controls=()=>Array.from(document.querySelectorAll('button,a,input,select,textarea,summary,canvas,[data-action],[data-command],[onclick],[role="button"],[role="switch"],[role="checkbox"],[role="radio"],[role="treeitem"],[role="menuitemcheckbox"],[role="tab"],[role="option"],[role="menuitem"],[role="slider"],[contenteditable]:not([contenteditable="false"]),[tabindex="0"]')).filter(e=>shown(e)&&!e.matches('input[type="password"],input[type="file"],[download]'));
    const labels=e=>[e.getAttribute('aria-label'),e.title,e.placeholder,e.innerText,e.labels?.[0]?.innerText,e.getAttribute('name'),e.getAttribute('alt'),e.getAttribute('data-action'),e.getAttribute('data-command')].map(s=>typeof s==='string'?s.trim():'').filter(Boolean);
    // File inputs are an independent namespace. Never include their value
    // or current files in the survey, or turn them into pointer targets.
    const inputs=()=>Array.from(document.querySelectorAll('input[type="file"]')).filter(e=>
      !e.multiple&&!e.webkitdirectory&&!e.closest('a,[download],[inert],:disabled,[aria-disabled="true"],[aria-readonly="true"]'));
    const applyFixture=(target,file,row)=>{
      const list=inputs();
      let input;
      if(target.startsWith('#')){
        const matches=Array.from(document.querySelectorAll('[id]')).filter(e=>e.id===target.slice(1));
        if(matches.length===1&&list.includes(matches[0]))input=matches[0];
      }else input=list[Number(target.slice(5))];
      if(!input)throw Error('file input unavailable or ambiguous');
      if(!file)throw Error('no verified text export from this page');
      const {value,format}=file;
      const type={json:'application/json',csv:'text/csv',txt:'text/plain'}[format];
      const accept=input.accept.toLowerCase().split(',').map(s=>s.trim()).filter(Boolean);
      if(accept.length&&!accept.some(s=>s==='.'+format||s===type||s==='*/*'||s===type.split('/')[0]+'/*'))
        throw Error('file input does not accept this format');
      const fixture=new File([value],'fixture.'+format,{type});
      const data=new DataTransfer();
      data.items.add(fixture);
      input.files=data.files;
      row.inputTrusted=false;
      row.bytes=fixture.size;
      row.format=format;
      input.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
      input.dispatchEvent(new Event('change',{bubbles:true}));
    };
    const trace=globalThis.__frankPrior??[];
    delete globalThis.__frankPrior;
    const role=e=>String(e.getAttribute('role')||e.type||e.tagName.toLowerCase()).slice(0,50);
    const state=e=>{
      const value={};
      for(const k of ['aria-pressed','aria-selected','aria-checked','aria-expanded','aria-current','aria-valuenow'])
        if(e.hasAttribute(k))value[k]=e.getAttribute(k).slice(0,48);
      if(e.matches('input[type="checkbox"],input[type="radio"]'))value.checked=String(e.checked);
      if(e.matches('select,input[type="range"],input[type="number"],input[type="color"]'))value.value=String(e.value).slice(0,48);
      if(e.disabled)value.disabled='true';
      return value;
    };
    const stateMap=()=>new Map(controls().map((e,i)=>[e,{control:e.id?'#'+e.id.slice(0,48):'@'+i,state:state(e)}]));
    const changes=before=>{
      const out=[];
      for(const [node,{state:next}] of stateMap()){
        const entry=before.get(node);
        if(!entry)continue;
        for(const key of new Set([...Object.keys(entry.state),...Object.keys(next)])){
          if(entry.state[key]!==next[key])
            out.push({control:entry.control,key,from:entry.state[key]??'',to:next[key]??''});
          if(out.length===4)return out;
        }
      }
      return out;
    };
    const find=target=>{
      const list=controls();
      if(target[0]==='#')return document.getElementById(target.slice(1));
      if(/^@\d+$/.test(target))return list[Number(target.slice(1))];
      const eq=list.filter(e=>labels(e).includes(target));
      return eq.length===1?eq[0]:null;
    };
    const restricted='input[type="file"],input[type="password"]';
    const picker='input[type="color"],input[type="date"],input[type="time"],input[type="week"],input[type="month"],input[type="datetime-local"]';
    const guarded=(e,types)=>!!e?.closest(types)||!!e?.closest('label')?.control?.matches(types);
    const usable=e=>e&&shown(e)&&!e.disabled&&!e.closest('a,[download],iframe,object,embed,[inert],:disabled,[aria-disabled="true"]')&&
      !guarded(e,restricted);
    function locate(e,p,r=e.getBoundingClientRect()) {
      const x=r.left+Math.max(.1,Math.min(r.width-.1,r.width*p[0]));
      const y=r.top+Math.max(.1,Math.min(r.height-.1,r.height*p[1]));
      if(x<0||x>=innerWidth||y<0||y>=innerHeight)throw Error('outside viewport');
      const hit=document.elementFromPoint(x,y);
      if(!hit||!e.contains(hit)||!usable(hit))
        throw Error('target obscured or unavailable');
      return [x,y];
    }
    async function pointerStart(e,s,row) {
      if(s.from||s.at||s.act==='drag')return locate(e,s.from||s.at);
      const center=[.5,.5];
      try{return locate(e,center);}
      catch(error){
        // A small scrolling ancestor can clip even a freshly scrolled row.
        // Only try the visible rectangle, never hunt around an overlay.
        const entry=await new Promise(resolve=>{
          const done=result=>{observer.disconnect();clearTimeout(timer);resolve(result)};
          const observer=new IntersectionObserver(entries=>done(entries.at(-1)));
          const timer=setTimeout(()=>done(null),250);
          observer.observe(e);
        });
        if(!entry?.isIntersecting||entry.intersectionRatio<=0||entry.intersectionRatio>=1||
            !usable(e)||find(s.target)!==e)throw error;
        const rect=entry.intersectionRect;
        if(rect.width<1||rect.height<1)throw error;
        row.visibleFraction=entry.intersectionRatio;
        return locate(e,center,rect);
      }
    }
    async function* interact() {
    for(const s of steps.slice(trace.length)){
      const before=text();
      const prior=stateMap();
      const row={...s,ok:false};
      if(s.act==='importText')delete row.value;
      trace.push(row);
      try{
        if(s.act==='capture'){
          yield {act:'capture',step:trace.length};
          row.ok=true;
          continue;
        }
        if(s.act==='reopen'){
          row.ok=true;
          yield {act:'reopen',trace};
          throw Error('window was not replaced');
        }
        if(s.act==='motion'){
          const e=find(s.target);
          const region=()=>{
            if(!e||find(s.target)!==e||!shown(e)||guarded(e,restricted)||e.querySelector(restricted))
              throw Error('motion region unavailable');
            const r=e.getBoundingClientRect();
            if(r.width<16||r.height<16||r.x<0||r.y<0||r.right>innerWidth||r.bottom>innerHeight)
              throw Error('motion region outside viewport');
            for(const x of [.1,.5,.9])for(const y of [.1,.5,.9]){
              const hit=document.elementFromPoint(r.x+r.width*x,r.y+r.height*y);
              if(!hit||!e.contains(hit))throw Error('motion region obscured');
            }
            return [r.x/innerWidth,r.y/innerHeight,r.right/innerWidth,r.bottom/innerHeight];
          };
          const box=region();
          row.motion=yield {act:'motion',box,ms:s.ms};
          if(JSON.stringify(box)!==JSON.stringify(region()))throw Error('motion region moved');
          if(!row.motion?.frames)throw Error('no compositor frames observed');
          if(row.motion.changes<s.minChanges)throw Error('insufficient regional updates');
        }else if(s.act==='resize'){
          yield {act:'resize',width:s.width,height:s.height};
          await sleep(120);
          if(innerWidth!==s.width||innerHeight!==s.height)throw Error('viewport size mismatch');
        }else if(s.act==='assert'){
          const e=find(s.target);
          if(!e||guarded(e,restricted)||e.matches('script,style,iframe,object,embed,input[type="hidden"]'))
            throw Error('unavailable assertion target');
          if(s.field!=='visible'&&!shown(e))throw Error('target not visible');
          const actual=s.field==='visible'?shown(e):s.field==='focused'?document.activeElement===e:
            s.field==='checked'?e.checked:s.field==='text'?e.innerText?.trim():e.value;
          if(!['boolean','string'].includes(typeof actual))throw Error('unavailable assertion property');
          row.actual=typeof actual==='string'?actual.slice(0,340):actual;
          if(actual!==s.equals)throw Error('observed value differs from expected');
        }else if(s.act==='wait')await sleep(s.ms);
        else if(s.act==='importText')applyFixture(s.target,s,row);
        else if(s.act==='restoreExport')applyFixture(s.target,(yield {act:'restoreExport'}),row);
        else if(s.act==='key'){
          if(guarded(document.activeElement,restricted+','+picker+',a,[download],[aria-disabled="true"]'))
            throw Error('unsupported keyboard target');
          let pressed;
          const record=event=>{
            if(!event.isTrusted||row.keyHit||!(event.target instanceof Element))return;
            row.inputTrusted=true;
            pressed=performance.now();
            row.keyHit={role:role(event.target),code:event.code};
            const chord=s.value.split('+'),key=chord.pop();
            if(event.key!==key||event.altKey||event.ctrlKey!==chord.includes('Control')||
              event.shiftKey!==chord.includes('Shift')||event.metaKey!==chord.includes('Meta'))
              row.notice='keyboard key or modifier mismatch';
          };
          const release=event=>{
            if(!event.isTrusted||!row.keyHit||row.keyRelease||event.code!==row.keyHit.code)return;
            row.keyRelease={code:event.code};
            row.heldMs=Math.round(performance.now()-pressed);
          };
          window.addEventListener('keydown',record,true);
          if(s.holdMs)window.addEventListener('keyup',release,true);
          try{yield {act:'key',value:s.value,holdMs:s.holdMs};}
          finally{
            window.removeEventListener('keydown',record,true);
            window.removeEventListener('keyup',release,true);
          }
          if(!row.keyHit)row.notice='trusted key input was not observed';
          else if(s.holdMs&&!row.keyRelease)row.notice='trusted key release was not observed';
          if(row.notice)break;
        }else{
          const e=find(s.target);
          if(!usable(e))throw Error('missing, disabled or unsupported control');
          e.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
          if(['click','doubleClick','hover','drag','wheel'].includes(s.act)){
            const from=await pointerStart(e,s,row);
            if(!['hover','wheel'].includes(s.act)&&guarded(document.elementFromPoint(...from),picker))
              throw Error('native picker requires fill');
            const destination=s.toTarget?find(s.toTarget):e;
            if(!usable(destination))throw Error('missing, disabled or unsupported destination');
            const to=s.act==='drag'?locate(destination,s.to):undefined;
            const type=s.act==='hover'?'pointermove':s.act==='wheel'?'wheel':'pointerdown';
            const verifyPointer=event=>{
              if(!s.button&&!s.modifiers)return;
              const expected=['left','middle','right'].indexOf(s.button||'left');
              const modifiers=s.modifiers||[];
              if(event.button!==expected||event.shiftKey!==modifiers.includes('Shift')||
                 event.metaKey!==modifiers.includes('Meta')||event.altKey!==modifiers.includes('Alt')||
                 event.ctrlKey!==modifiers.includes('Control'))row.notice='pointer button or modifier mismatch';
            };
            const record=event=>{
              if(!event.isTrusted||row.hit||!(event.target instanceof Element))return;
              verifyPointer(event);
              row.hit={role:role(event.target),xy:[event.clientX,event.clientY].map(Math.round)};
              if(!event.composedPath().includes(e))row.notice='pointer reached a different target';
            };
            const release=event=>{
              if(event.isTrusted&&event.target instanceof Element&&!row.release){
                verifyPointer(event);
                row.release={role:role(event.target),xy:[event.clientX,event.clientY].map(Math.round)};
              }
            };
            window.addEventListener(type,record,{capture:true,passive:true});
            if(to)window.addEventListener('pointerup',release,{capture:true,passive:true});
            try{
              yield {act:s.act,from,dy:s.dy,to,button:s.button,modifiers:s.modifiers};
              if(type==='wheel')await sleep(60);
            }finally{
              window.removeEventListener(type,record,true);
              if(to)window.removeEventListener('pointerup',release,true);
            }
            if(!row.hit)row.notice='trusted pointer input was not observed';
            if(to&&(s.button||s.modifiers)&&!row.release)row.notice='trusted pointer release was not observed';
            if(row.notice)break;
          }else{
            locate(e,[.5,.5]);
            if(e.readOnly||e.getAttribute('aria-readonly')==='true')throw Error('read-only field');
            const editable=e.isContentEditable&&e.hasAttribute('contenteditable');
            if(s.act==='select'?!e.matches('select'):!editable&&!e.matches('input,textarea'))throw Error('expected a form field');
            if(editable&&e.querySelector('input,button,textarea,select,[contenteditable=false]'))throw Error('complex editor cannot be replaced');
            if(e.matches('input[type=button],input[type=submit],input[type=checkbox],input[type=radio],input[type=image],input[type=reset]'))
              throw Error('not a value field');
            const setter=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;
            let v=s.value;
            if(s.act==='select'){
              const options=Array.from(e.options);
              const matching=options.filter(o=>o.label.trim()===v||o.value===v);
              if(matching.length!==1||matching[0].matches(':disabled,[aria-disabled="true"]')||
                options.find(o=>o.value===matching[0].value)!==matching[0])throw Error('missing, ambiguous or disabled option');
              v=matching[0].value;
            }
            e.focus();
            if(!usable(e)||document.activeElement!==e)throw Error('field cannot be focused');
            const value=()=>editable?e.innerText:e.value;
            if(editable||e.matches('textarea')||['text','search','url','tel','email'].includes(e.type)){
              if(editable){
                const range=document.createRange();
                range.selectNodeContents(e);
                const sel=getSelection();
                sel.removeAllRanges();sel.addRange(range);
              }else e.select();
              if(document.activeElement!==e||e.readOnly)throw Error('field focus changed');
              const record=event=>{if(event.target===e&&event.isTrusted)row.inputTrusted=true};
              e.addEventListener('input',record,true);
              try{
                if(v)yield {act:'insertText',value:v};
                else if(value())yield {act:'key',value:'Backspace'};
              }finally{e.removeEventListener('input',record,true);}
            }else{
              if(!setter)throw Error('field has no setter');
              row.inputTrusted=false;
              setter.call(e,v);
              e.dispatchEvent(new Event('input',{bubbles:true,composed:true}));
              e.dispatchEvent(new Event('change',{bubbles:true}));
            }
            if(value()!==v)throw Error('field changed or rejected input');
          }
        }
        await sleep(130);
        row.ok=true;
        const states=changes(prior);
        if(states.length)row.states=states;
        const after=text();
        if(after!==before){
          let j=0;while(j<before.length&&after[j]===before[j])j++;
          row.change=after.slice(Math.max(0,j-18),j+160);
        }
      }catch(err){row.notice=String(err).slice(0,200);break;}
    }
    await sleep(180);
    const all=controls(), files=inputs(), body=text();
    // No serialized control can fit in fewer than 32 bytes. Cap the
    // transfer as well as the eventual display, and account for both.
    const visible=all.slice(0,Math.floor(pageSize/32));
    const excerpt=body.slice(0,pageSize).replace(/[\uD800-\uDBFF]$/,'');
    return {complete:trace.every(r=>r.ok),trace,body:excerpt,viewport:[innerWidth,innerHeight],
      omittedControls:all.length-visible.length,omittedText:body.length-excerpt.length,
      fileInputs:files.length?files.slice(0,16).map((e,i)=>({index:'@file'+i,
        id:e.id&&e.id.length<=139?'#'+e.id:undefined,accept:e.accept.slice(0,120),label:(labels(e)[0]||'').slice(0,100)})):undefined,
      omittedFileInputs:files.length>16?files.length-16:undefined,
      overflow:Math.max(0,document.documentElement.scrollWidth-innerWidth),
      controls:visible.map((e,i)=>({index:'@'+i,id:e.id?'#'+e.id.slice(0,100):undefined,
        rect:(r=>[r.x,r.y,r.width,r.height].map(Math.round))(e.getBoundingClientRect()),
        value:e.matches('input,textarea,select')?String(e.value).slice(0,100):undefined,
        role:role(e),
        label:(labels(e)[0]||'').slice(0,120),disabled:e.disabled||!!e.closest('[aria-disabled="true"],:disabled,[inert]')||undefined,
        options:e.matches('select')?[...e.options].filter(o=>!o.matches(':disabled,[aria-disabled="true"]')).slice(0,12).map(o=>o.label.slice(0,64)):undefined}))};
    }
    const walk=interact();
    if(!steps.length)return (await walk.next()).value;
    globalThis.__frankWalk=walk;
    return await walk.next();
  `;
}

export type PageTarget = Extract<import('../src/types/verification').VerificationCheck,{entry:string}>;
type Receipt=import('../src/types/domain').Evidence;
export interface WalkAttempt { flow:UserFlow; evidence:Receipt }

// Describe the actual input and observed changes, without guessing whether
// they prove the intended effect. Keep failures and missing observations.
export function describeWalk({flow,evidence}:WalkAttempt) {
  const result={steps:flow.steps,complete:evidence.observation?.flowComplete,rendered:evidence.ok};
  try{
    const {evalResult,readout}=JSON.parse(evidence.log);
    const survey=evalResult as Survey|undefined;
    if(!Array.isArray(survey?.trace))return result;
    const observations=survey.trace.map(({ok,hit,visibleFraction,keyHit,keyRelease,heldMs,release,inputTrusted,format,bytes,notice,change,states,motion})=>
      ({ok,hit,visibleFraction,keyHit,keyRelease,heldMs,release,inputTrusted,format,bytes,notice,change,states,motion}));
    return {...result,observations,readout};
  }catch{return result;}
}
/** A trusted pointer hit alone cannot distinguish a visual-only response
 * from a missed target. Offer the observer a second look, not a pass. */
export function uncertainInteraction({evidence}:WalkAttempt) {
  if(!evidence.ok||evidence.blocked)return false;
  try{
    const {evalResult,readout,exports}=JSON.parse(evidence.log);
    const trace=(evalResult as Survey|undefined)?.trace;
    if(!Array.isArray(trace)||!trace.length)return false;
    if(evidence.observation?.flowComplete===false)return true;
    if(readout?.ok===false)return true;
    if(readout?.ok===true)return false;
    const last=trace.filter(s=>['click','doubleClick','drag','key','wheel','importText','restoreExport'].includes(s.act)).at(-1);
    if(exports?.length&&last?.act!=='importText'&&last?.act!=='restoreExport')return false;
    return !!last&&last.ok&&!last.change&&!last.states?.length;
  }catch{return false;}
}

export interface WalkPage {
  (page:PageTarget, opening:Receipt):Promise<UserFlow[]>;
  replay?(page:PageTarget):{focus:import('./replayChecks').ReplayFocus[]; pass:number};
  carry?(page:PageTarget):UserFlow[];
  examples?(page:PageTarget):import('./publicSurface').PublicExample[];
  repair?(page:PageTarget, opening:Receipt, failed:WalkAttempt[]):Promise<UserFlow[]>;
  extend?(page:PageTarget,opening:Receipt,attempts:WalkAttempt[]):Promise<UserFlow[]>;
  revisit?(page:PageTarget,opening:Receipt,recent:WalkAttempt[]):Promise<UserFlow[]>;
  remember?(page:PageTarget, opening:Receipt, attempts:WalkAttempt[]):void;
}

/** Keep all of the trace before spending space on repeated body text.
 * The report describes actions, not a model's interpretation of success. */
export function flowReport(probe:import('./headlessInspect').WebpageInspectResult) {
  const {screenshotSaved:_,moments,evalResult,...facts}=probe;
  const observed=evalResult as Survey|undefined;
  if(!observed?.controls)return JSON.stringify(facts);
  const {controls,body,omittedControls=0,omittedText=0,...survey}=observed;
  const info={mode:facts.mode,accessibility:facts.accessibility,network:facts.network,readout:facts.readout,moments:moments?.map(({step,image})=>({step,image})),loaded:facts.loaded,exports:facts.exports,
    viewport:facts.viewport,image:facts.image,visualCheck:facts.visualCheck,evalError:facts.evalError,
    consoleErrors:facts.consoleErrors,consoleWarnings:facts.consoleWarnings,loadErrors:facts.loadErrors,
    pageErrors:facts.pageErrors,notFoundPaths:facts.notFoundPaths};
  const render=(items:number,chars:number)=>{
    const excerpt=body.slice(0,chars).replace(/[\uD800-\uDBFF]$/,'');
    return JSON.stringify({...info,omittedControls:omittedControls+controls.length-items,
      omittedText:omittedText+body.length-excerpt.length,
      evalResult:{...survey,body:excerpt,controls:controls.slice(0,items)}});
  };
  const raw=render(controls.length,body.length);
  if(Buffer.byteLength(raw)<=textPageBytes)return raw;
  // Keep observations, errors and the readout intact even on very dense
  // screens. A clipped control list cannot authorize reuse by index.
  function fits(n:number,format:(n:number)=>string){
    let lo=0,hi=n;
    while(lo<hi){
      const mid=Math.ceil((lo+hi)/2);
      if(Buffer.byteLength(format(mid))<=textPageBytes)lo=mid;
      else hi=mid-1;
    }
    return lo;
  }
  const items=fits(controls.length,n=>render(n,Math.min(1024,body.length)));
  return render(items,fits(body.length,n=>render(items,n)));
}

/** A plan can be used again after an edit. Test results never are.
 * Ignore volatile text, such as clocks, but never assume indices are stable
 * when the opening report omitted controls. */
export function flowLayout(report:string) {
  try {
    const {evalResult,omittedControls}=JSON.parse(report);
    if(omittedControls!==0||!evalResult?.complete||!Array.isArray(evalResult.viewport)||
        !Array.isArray(evalResult.controls)||!evalResult.controls.length)return;
    if(evalResult.omittedFileInputs)return;
    return JSON.stringify([evalResult.viewport,evalResult.controls,evalResult.fileInputs]);
  } catch {return;}
}
