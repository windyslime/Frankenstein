import type { AcceptanceCheck, Evidence } from '../src/types/domain';

const commands = '(?:pnpm|npm|yarn|bun|node|python3?|pytest|vitest|tsc|go|cargo|mvn|gradle|deno|dotnet|make|swift|ruff|eslint|npx)';
const commandName=new RegExp('^'+commands+'(?:\\s|$)');
const unquoted=new RegExp('(?:运行|执行|run|invoke)\\s*('+commands+'(?:\\s+[a-zA-Z0-9_@.:=/+-]+)*)','gi');
export function explicitCommands(text:string) {
  const quoted=[...text.matchAll(/\x60([^\x60\n]+)\x60/g)].map(m=>m[1].trim().replace(/\s+/g,' ')).filter(s=>commandName.test(s));
  const bare=[...text.matchAll(unquoted)].map(m=>m[1].trim().replace(/\s+/g,' ')
    .replace(/\s+(?:and|must|should|to|with|then|successfully|exits?)\b.*$/i,'').replace(/[.]$/,''));
  return [...new Set([...quoted,...bare])];
}

export function informational(command:string) {
  if (/(?:^|\s)(?:--(?:version|help|listTests|list|collect-only|showConfig|listFilesOnly|dry-run|passWithNoTests)|-[Vh])(?:\s|$)/.test(command)) return true;
  const verbose = /(?:^|\s)(?:pytest|unittest|go\s+test|cargo\s+test|ruff\s+check)(?:\s|$)/.test(command);
  return !verbose && /(?:^|\s)-v(?:\s|$)/.test(command);
}

export function requiredMeasurements(text:string, interactive:boolean):NonNullable<Evidence['validator']>[] {
  if (/(?:README|说明文档|文档说明|示例代码|文档中|document the|describe how)/i.test(text)) return [];
  const required:NonNullable<Evidence['validator']>[]=[];
  if (/(?:\b(?:GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+\/\S*|API|接口).{0,50}(?:响应|返回|状态码|status|respond|returns?)/i.test(text)) required.push('api');
  if (/(?:耗时|延迟|用时|响应时间|latency|duration|complete within).{0,25}\d+(?:\.\d+)?\s*(?:毫秒|秒|ms|s\b)/i.test(text)) required.push('performance');
  if (/(?:包围盒|bounding box|AABB).{0,50}(?:上方|分离|包含|不重叠|不相交|above|contain|separat|overlap)/i.test(text)) required.push('spatial');
  if (interactive && /点击|单击|双击|点按|按下|按住|键入|填写|勾选|悬停|拖动|拖拽|回车|滚动|提交(?!按钮)|输入(?!框)|按钮.{0,12}(?:打开|关闭|取消|触发|更新)|\b(?:click|tap|type|press|submit|enter|hover|drag|scroll|toggle)(?:s|ed|ing)?\b/i.test(text))
    required.push(/桌面|desktop/i.test(text)?'desktop':'interaction');
  if (!required.includes('api') && /\bjson\b/i.test(text) && expectedFields(text).length) required.push('data');
  return required;
}

const parse=(e:Evidence)=>{
  try {const v=JSON.parse(e.log);return v && typeof v==='object' && !Array.isArray(v) ? v : undefined;}
  catch{return undefined;}
};

const filePattern=/(?:^|[^\w./-])((?:\.\/)?(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:[cm]?[jt]sx?|html?|css|json|toml|ya?ml|txt|md|py|go|rs|csv|xml|swift|java|vue|svelte|cpp|c|h|sh))(?=$|[^\w/-])/gi;
function mentionedFiles(text:string) {
  return [...new Set([...text.matchAll(filePattern)].map(m=>m[1].replace(/^\.\//,'')))];
}

type Observation = Record<string,unknown>;
function durationMatches(text:string, sample:Observation) {
  const limits=[...text.matchAll(/(不超过|不高于|低于|少于|小于|至多|<=|<|≤|under|less than|within|at most)?\s*(\d+(?:\.\d+)?)\s*(毫秒|秒|ms|s\b)/gi)];
  const ms=sample.actualMs;
  return typeof ms==='number' && Number.isFinite(ms) && ms>=0 && limits.length>0 &&
    limits.every(([,op,num,units])=>{
      const limit=Number(num)*(/^(秒|s)$/i.test(units)?1000:1);
      return /^(低于|少于|小于|<|under|less than)$/i.test(op) ? ms<limit : ms<=limit;
    });
}

function toPointer(name:string) {
  if (name.startsWith('/')) return name;
  return '/'+name.replace(/\[(\d+)\]/g,'.$1').split('.').map(s=>s.replace(/~/g,'~0').replace(/\//g,'~1')).join('/');
}

// Only interpret literal, checkable scalar obligations. Never evaluate a
// user expression or coerce JSON strings to numbers or booleans.
function expectedFields(text:string) {
  const fields:{pointer:string;actual:unknown}[]=[];
  const expression=/(?:字段\s*|field\s+)?["'\x60“]?((?:\/[\w~.\/-]+|[a-z_][\w.-]*(?:\[\d+\][\w.-]*)*))["'\x60”]?\s*(?:字段|field)?\s*(?:的?值)?\s*(?:等于|是|为|应为|必须为|必须等于|={1,3}|:|：|\bis\b|\bequals?\b|\bmust be\b)\s*(true|false|null|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|"(?:[^"\\]|\\.)*"|'[^']*'|“[^”]*”|\x60[^\x60]*\x60)(?![\w%])/gi;
  for (const [,key,value] of text.matchAll(expression)) {
    if (/\.(?:json|js|mjs)$|^(?:status|code|http|ms|time|latency|duration)$/i.test(key) &&
        !/字段|\bfield\b/i.test(text)) continue;
    let actual:unknown;
    try { actual=JSON.parse(value); }
    catch { actual=value.slice(1,-1); }
    fields.push({pointer:toPointer(key),actual});
  }
  return fields;
}

function matchingFields(text:string, values:Observation[]) {
  const expected=expectedFields(text);
  return expected.every(field=>values.some(v=>v.pointer===field.pointer && v.actual===field.actual));
}

function checkEndpoint(text:string, values:Observation[], timed:boolean) {
  const calls=[...text.matchAll(/\b(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(\/[a-z0-9_./~%?&=+#-]*)/gi)];
  const code=/(?:返回|响应|状态码|status|returns?|responds?)(?:\s*(?:码|是|为|等于|HTTP|status|code|with|[:：=]))*\s*(\d{3})\b/i;
  const check=(clause:string, method?:string, url?:string)=>{
    const expected=code.exec(clause)?.[1];
    const matching=values.filter(v=>(!method || (v.method===method && v.url===url)) &&
      Number.isInteger(v.status) && (!expected || v.status===Number(expected)) &&
      (!timed || durationMatches(clause,v)));
    return matching.length>0 && matchingFields(clause,matching);
  };
  if (!calls.length) return check(text);
  return calls.every((m,i)=>check(text.slice(m.index!,calls[i+1]?.index),m[1].toUpperCase(),m[2]));
}

function objectTargets(text:string) {
  const objects=/(?:包围盒|bounding boxes?|AABB)\s*[\x60"“]?([a-z_\/][\w.\/~-]*)[\x60"”]?\s*(?:在|位于|与|和|包含|(?:is\s+)?above|and|contains)\s*[\x60"“]?([a-z_\/][\w.\/~-]*)/i.exec(text);
  return objects && [toPointer(objects[1]),toPointer(objects[2])];
}

function targetFiles(text:string,kind:string) {
  const names=mentionedFiles(text);
  if (kind==='api') return names.filter(n=>/\.[cm]?js$/i.test(n));
  if (kind==='spatial' || kind==='data') return names.filter(n=>/\.json$/i.test(n));
  if (['interaction','desktop','viewport'].includes(kind)) return names.filter(n=>/\.html?$/i.test(n));
  return names;
}

export function coversMeasurements(ac:AcceptanceCheck,proof:Evidence[],required:ReturnType<typeof requiredMeasurements>) {
  const text=ac.text;
  const timed=required.includes('performance') && required.includes('api');
  return required.every(kind=>{
    // A separate command timer cannot attest to an API response.
    if (timed && kind==='performance') return true;
    const names=targetFiles(text,kind);
    const samples=proof.filter(e=>e.kind==='assertion' && !e.truncated && e.criterion===ac.id &&
      (e.validator===kind || (kind==='interaction' && e.validator==='desktop')));
    return (names.length?names:['']).every(name=>{
      const relevant=samples.filter(e=>!name || e.label.endsWith(' · '+name));
      if (kind==='interaction'||kind==='desktop')
        return relevant.some(e=>!!e.screenshot && parse(e)?.measurement?.changed===true);
      const values:Observation[]=relevant.map(parse).filter(Boolean);
      if (!values.length) return false;
      if (kind==='api') return checkEndpoint(text,values,timed);
      if (kind==='data') return matchingFields(text,values);
      if (kind==='performance') {
        const specified=explicitCommands(text);
        return (specified.length?specified:['']).every(cmd=>values.some(v=>
          (!cmd || v.command===cmd) && (typeof v.command!=='string' || !informational(v.command)) &&
          (!name || (typeof v.command==='string' && mentionedFiles(v.command).includes(name))) && durationMatches(text,v)));
      }
      if (kind==='spatial') {
        const relations=[[/上方|above/i,'above'],[/分离|不重叠|不相交|separat|non.?overlap|not overlap/i,'separated'],
          [/包含|contain/i,'contains']] as const;
        const matched=relations.filter(([re])=>re.test(text));
        const names=objectTargets(text);
        return !!matched.length && matched.every(([,rel])=>values.some(v=>v.relation===rel &&
          (!names || (names[0]===v.leftPointer && names[1]===v.rightPointer))));
      }
      return false;
    });
  });
}

export function coversRequestedEdits(text:string,proof:Evidence[]) {
  const change=/(?:创建|新建|新增|生成|写入|添加|编写|更新|修改|改动|修复|删除|移除|重构|交付|输出|替换|将|把|(?:^|\s)(?:create|write|add|edit|update|modify|fix|change|delete|remove|refactor)\b)/i;
  const names=text.split(/[。；;，,\n]|并(?:确保|验证|执行|运行)|\band (?:run|verify|ensure)\b/i)
    .filter(clause=>change.test(clause)).flatMap(mentionedFiles);
  return names.every(name=>proof.some(e=>e.kind==='diff' && e.label===name && !e.truncated));
}

export function supportsFiles(text:string,proof:Evidence[]) {
  const names=mentionedFiles(text);
  const parseOnly=/可解析|有效的?\s*JSON|合法的?\s*JSON|JSON\s*(?:格式|语法)(?:正确|有效|合法|通过)|valid JSON|parseable/i.test(text) &&
    !/(?:字段|内容|等于|值为|包含|amount|value|field|[=])/.test(text);
  const usable=proof.filter(e=>e.kind!=='diff' || !e.label.endsWith('.json JSON') || parseOnly);
  if (!names.length) return usable;
  const matches=names.every(name=>usable.some(e=>
    e.kind==='diff' && (e.label===name || e.label===name+' JSON') ||
    e.kind==='assertion' && e.label.endsWith(' · '+name) ||
    e.kind==='document' && e.label===name));
  return matches ? usable : [];
}
