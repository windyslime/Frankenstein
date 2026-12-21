import { objectFrom } from './delivery';

export interface PublicExample {
  method: string;
  args: unknown[];
}
const reserved =
  /^(?:prototype|constructor|toString|valueOf|toJSON|hasOwnProperty|eval|Function|window|self|top|parent|opener|frames|document|history|location|navigator|localStorage|sessionStorage|indexedDB|caches|crypto|console|screen|performance|origin|external|chrome|trustedTypes|customElements|globalThis|Object|Reflect|Proxy|Intl|WebAssembly|JSON|Math|CSS|URL|navigation|scheduler|cookieStore|speechSynthesis|browser|process|require|module|electron|ipcRenderer|postMessage|fetch|open|alert|prompt|confirm)$/;
const name = (s: string) => /^[A-Za-z][A-Za-z0-9_$]{0,63}$/.test(s) && !reserved.test(s);
function identifier(s: string) {
  const pair = s.split('.');
  return pair.length === 2 && (pair[0] === 'window' || name(pair[0])) && name(pair[1]);
}

/** Derive a narrow vocabulary from a request and named specifications,
 * never from model-generated code, page content or a tool result. */
export function publicMethods(descriptions: string[], hasReplay = false) {
  const methods = new Set<string>();
  for (const text of descriptions) {
    const mentions = [...text.matchAll(/\bwindow\.([\w$]+)(?:\.([\w$]+))?/g)];
    for (const [i, m] of mentions.entries()) {
      if (!name(m[1]) || (hasReplay && m[1] === 'videoExport')) continue;
      const add = (method: string) => {
        if (name(method)) methods.add(m[1] + '.' + method);
      };
      const start = m.index! + m[0].length;
      const next = text.slice(start).trimStart()[0];
      if (next === '.' || next === '[') continue;
      if (m[2]) add(m[2]);
      else if (next === '(') methods.add('window.' + m[1]);
      else {
        // A description can name the object once and list its signatures.
        const part = text.slice(start, Math.min(start + 3200, mentions[i + 1]?.index ?? text.length));
        for (const sig of part.matchAll(/(?:^|[^.$\w])([A-Za-z][A-Za-z0-9_$]{0,63})\s*\(/g)) add(sig[1]);
      }
      if (methods.size >= 40) break;
    }
    if (methods.size >= 40) break;
  }
  return [...methods].slice(0, 40);
}

export function registeredMethod(value: unknown, methods: string[]): value is string {
  return typeof value === 'string' && identifier(value) && methods.includes(value);
}

function data(value: unknown, depth = 0): boolean {
  if (depth > 8) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string' || Number.isFinite(value))
    return true;
  if (typeof value !== 'object') return false;
  return Object.entries(value).every(
    ([k, v]) => !['__proto__', 'constructor', 'prototype'].includes(k) && data(v, depth + 1),
  );
}

function valid(x: unknown, methods: string[]): x is PublicExample {
  if (!x || typeof x !== 'object' || Object.keys(x).length !== 2) return false;
  const { method, args } = x as PublicExample;
  return (
    registeredMethod(method, methods) &&
    Array.isArray(args) &&
    args.length <= 8 &&
    data(args) &&
    JSON.stringify(args).length <= 1400
  );
}

export function readExamples(text: string, methods: string[]): PublicExample[] {
  const { examples } = objectFrom(text);
  if (!Array.isArray(examples)) return [];
  return examples.filter((x) => valid(x, methods)).slice(0, 8);
}

export function exampleProtocol(methods: string[], includeExamples = true) {
  if (!methods.length) return '';
  const readout =
    '若用户明确约定了只读、无参数的状态查询，可在单条 flow 的 goal、steps 旁加 readout 字段，从上述方法名中选一个字符串。在实际操作并截图后查询同一页面，辅助确认界面背后的结果。没有合适的方法则省略。';
  if (!includeExamples) return '当前可观测接口 ' + JSON.stringify(methods) + '。' + readout;
  return (
    '另在同一 JSON 顶层的 examples 数组中列出少量有区分度的公开接口示例，每项仅含 method 和 args。' +
    'method 从 ' +
    JSON.stringify(methods) +
    ' 选择，args 为参数数组，仅用小型 JSON 字面量。' +
    '每项 args 总长度不超过 1400 字符，最多八次调用，共用一个独立的新页面，按次序执行，与 flows 不共享状态。' +
    '测试数据边界、状态和返回值，不能传入指令、脚本、路径、网址或系统操作。不清楚签名时留空。' +
    readout
  );
}

/** The source of the measured value is untrusted page code. This runs only
 * inside a fresh sandboxed page without a host bridge, never the server.
 * Only simple application objects and own data properties are callable.
 * No arbitrary expression, function body or selector is interpolated. */
export function exampleProbe(
  examples: PublicExample[],
  methods: string[],
  mode: 'examples' | 'readout' = 'examples',
) {
  if (!examples.length || examples.length > 8 || examples.some((x) => !valid(x, methods)))
    throw new Error('页面接口示例未通过校验');
  return (
    'const examples=JSON.parse(' +
    JSON.stringify(JSON.stringify(examples)) +
    ');\nconst total=' +
    (mode === 'readout' ? 1800 : 5900) +
    ';\n' +
    String.raw`
    const rows=[];
    const own=(o,key)=>o&&Object.getOwnPropertyDescriptor(o,key)?.value;
    const limit=Math.floor(total/examples.length);
    for(const {method,args} of examples) {
      const [root,key]=method.split('.');
      const row={method,ok:false};
      rows.push(row);
      try {
        const direct=root==='window';
        if(direct && (typeof hostBrowserKeys==='undefined' || hostBrowserKeys.includes(key)))
          throw Error('not an application method');
        const obj=direct?window:own(window,root);
        if(!direct && (!obj||typeof obj!=='object'||![null,Object.prototype].includes(Object.getPrototypeOf(obj))))
          throw Error('missing plain application object');
        const fn=own(obj,key);
        if(typeof fn!=='function'||Function.prototype.toString.call(fn).includes('[native code]'))
          throw Error('missing own method');
        const input=JSON.stringify(args);
        const result=await Promise.race([
          Reflect.apply(fn,obj,args),
          new Promise((_,reject)=>setTimeout(()=>reject(Error('call timed out')),1500))
        ]);
        row.mutated=JSON.stringify(args)!==input;
        const output=JSON.stringify(result);
        row.type=result===null?'null':Array.isArray(result)?'array':typeof result;
        if(output!==undefined) {
          row.length=output.length;
          if(output.length<=limit)row.value=JSON.parse(output);
          else {
            row.truncated=true;
            row.begin=output.slice(0,Math.floor(limit*.65));
            row.end=output.slice(-Math.floor(limit*.25));
          }
        }
        row.ok=true;
      }catch(err){row.error=String(err).slice(0,240);}
    }
    return rows;
  `
  );
}
