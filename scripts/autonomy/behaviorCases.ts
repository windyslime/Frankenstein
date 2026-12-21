import type { Scenario } from './cases';

// Independent call-site checks. The clients receive only the prompt and files.
// Include both stable public contracts and requests to change the result type.
export const behaviorCases: Record<string, Scenario> = {
  stableBuckets: {
    prompt:
      '修复 split.js 的 split(xs)，返回两个数组组成的数组，前一组为偶数，后一组为奇数。保留每组原顺序，输入是整数数组且必须保持原样。',
    files: { 'split.js': 'exports.split = xs => [xs, []];\n' },
    expected: ['split.js'],
    count: 364,
    check: String.raw`const {split}=require('./split');
const equal=require('node:util').isDeepStrictEqual;
let n=0;
function test(xs) {
  const a=xs.slice();
  try {
    const value=split(a);
    if(equal(xs,a)&&equal(value,[xs.filter(x=>x%2===0),xs.filter(x=>x%2!==0)]))n++;
  } catch {}
  if(xs.length<5)for(const x of [-3,0,2])test([...xs,x]);
}
test([]);console.log('CHECKS',n);`,
  },
  ledgerChange: {
    prompt:
      'In stats.py update stats(values) to return a dictionary with keys min, max and total instead of a sum. The input is a nonempty list of integers and must stay unchanged.',
    files: { 'stats.py': 'def stats(values):\n    return sum(values)\n' },
    expected: ['stats.py'],
    language: 'python',
    count: 340,
    check: `from stats import stats
import itertools
n=0
for k in range(1,5):
 for xs in itertools.product((-4,0,9,2),repeat=k):
  a=list(xs)
  try:
   v=stats(a)
   n+=int(tuple(a)==xs and type(v) is dict and v==dict(min=min(xs),max=max(xs),total=sum(xs)))
  except Exception: pass
print('CHECKS',n)`,
  },
  weekMarks: {
    prompt:
      '请修改 week.ts 的 week(day: number)，现在要返回一个布尔值，周六和周日为 true，其余为 false。day 是从周一算起的天数，起点为零，可以为负数。',
    files: { 'week.ts': 'export function week(day:number):string { return day % 7 > 4 ? "off" : "on"; }\n' },
    expected: ['week.ts'],
    count: 427,
    check: `import('./week.ts').then(({week})=>{
 let n=0;
 for(let i=-30;i<=30;i++)for(let j=0;j<7;j++) {
   try {if(week(i*7+j)===(j>=5))n++;} catch {}
 }
 console.log('CHECKS',n);
});`,
  },
  intervalCover: {
    prompt:
      'Fix spans.mjs. The named export cover(a, b) returns all integer points strictly between a and b in ascending order, even if a is greater. Both arguments are integers.',
    files: { 'spans.mjs': 'export function cover(a,b){ return [a,b]; }\n' },
    expected: ['spans.mjs'],
    count: 361,
    check: `import('./spans.mjs').then(({cover})=>{
 let n=0;
 for(let a=-9;a<=9;a++)for(let b=-9;b<=9;b++){
  const v=[];
  for(let p=-9;p<=9;p++)if((p-a)*(p-b)<0)v.push(p);
  try {if(require('node:util').isDeepStrictEqual(cover(a,b),v))n++;}catch{}
 }
 console.log('CHECKS',n);
});`,
  },
  mapLabels: {
    prompt: '按照 编目.md 改 labels.py。',
    files: {
      '编目.md':
        'labels(items) 接受字符串列表，返回新列表，其中每项写成从 1 开始的序号、一个冒号、原文。任意重复、空白和空字符串都要保留。输入不得被修改。\n',
      'labels.py': 'def labels(items):\n    return sorted(items)\n',
    },
    expected: ['labels.py'],
    language: 'python',
    count: 341,
    check: `from labels import labels
import itertools
n=0
for k in range(5):
 for xs in itertools.product(('','zz',' 小 猫','a:'),repeat=k):
  a=list(xs)
  try:
   v=labels(a)
   n+=int(tuple(a)==xs and v is not a and v==[f'{i+1}:{x}' for i,x in enumerate(xs)])
  except Exception: pass
print('CHECKS',n)`,
  },
  rotateLetters: {
    prompt:
      'In roll.ts fix roll(s: string, k: number). Rotate the string k positions left. A negative k rotates it right. The string consists of ASCII letters, possibly empty, and k is an integer.',
    files: { 'roll.ts': 'export const roll = (s:string,k:number) => s.slice(k);\n' },
    expected: ['roll.ts'],
    count: 17 * 99,
    check: `import('./roll.ts').then(({roll})=>{
 let n=0;
 const strings=['','a','Ab','ccc','FixtUre',...Array.from({length:12},(_,i)=>'ZyXwVuTsRqPo'.slice(0,i+1))];
 for(let k=-49;k<=49;k++)for(const s of strings){
  let a=s.split('');
  for(let t=0;a.length&&t<Math.abs(k);t++)if(k>=0)a.push(a.shift());else a.unshift(a.pop());
  try {if(roll(s,k)===a.join(''))n++;}catch{}
 }
 console.log('CHECKS',n);
});`,
  },
  tallySwitch: {
    prompt:
      '把 count.cjs 里 count(items) 的返回值改成一个整数，表示恰好只出现过一次的不同字符串的数量。参数是字符串数组。',
    files: { 'count.cjs': 'exports.count = items => [...new Set(items)];\n' },
    expected: ['count.cjs'],
    count: 341,
    check: `const {count}=require('./count.cjs');
let n=0;
function visit(xs) {
 const unique=xs.filter((x,i)=>xs.indexOf(x)===i&&xs.lastIndexOf(x)===i);
 try {if(count(xs.slice())===unique.length)n++;}catch{}
 if(xs.length<4)for(const x of ['','__proto__','tea','TeA'])visit([...xs,x]);
}
visit([]);console.log('CHECKS',n);`,
  },
  validPacket: {
    prompt:
      '请修复 text.py 里的 valid(s)，当且仅当字符串是长度 2 到 5 的 ASCII 大写英文字母串时返回 True，否则为 False。',
    files: { 'text.py': 'def valid(s):\n    return s.isupper()\n' },
    expected: ['text.py'],
    language: 'python',
    count: 217,
    check: `from text import valid
n=0
for k in range(7):
 for part in ['','A','Z','a','9','Á',' ','\\n','-','汉','🙂','AA','ZZZ','aB','A1','Z_','ABCD','ab','Az','aä','B B',' B','B ','Z\\n','あ','Ω','Ａ','+','!',':','F']:
  s='D'*k+part
  try:n+=int(valid(s) is (2<=len(s)<=5 and all('A'<=x<='Z' for x in s)))
  except Exception:pass
print('CHECKS',n)`,
  },
  invoiceLines: {
    prompt: '按 price.md 调整 bill.js，沿用现有测试。',
    files: {
      'bill.js': 'exports.cents = (n,price) => n*price;\n',
      'price.md': 'cents(n, price) 返回总价，单位是分。每满五件免其中一件的价钱。n 是非负整数，price 为正整数。\n',
      'bill.test.js': "require('node:assert/strict').equal(require('./bill').cents(6,120),600);\n",
    },
    expected: ['bill.js'],
    test: 'node --test bill.test.js',
    count: 324,
    check: `const {cents}=require('./bill');let n=0;
for(const price of [1,3,101,899])for(let k=0;k<=80;k++){
 let total=0;
 for(let j=1;j<=k;j++)if(j%5)total+=price;
 try{if(cents(k,price)===total)n++;}catch{}
}
console.log('CHECKS',n);`,
  },
  indexSpans: {
    prompt:
      '新增 locate.js，用 CommonJS 具名导出 locate(xs, value)，返回整数数组 xs 里 value 第一次和最后一次出现的位置，形式为 {first, last}，下标从 0 算起。不存在时两个位置都是 -1。',
    files: {},
    expected: ['locate.js'],
    count: 484,
    check: `const {locate}=require('./locate');
let n=0;
function visit(xs){
 for(const x of [0,1,2,3]){
  const hits=xs.flatMap((s,i)=>s===x?[i]:[]);
  try{if(require('node:util').isDeepStrictEqual(locate(xs.slice(),x),{first:hits[0]??-1,last:hits.at(-1)??-1}))n++;}catch{}
 }
 if(xs.length<4)for(const e of [0,1,2])visit([...xs,e]);
}
visit([]);console.log('CHECKS',n);`,
  },
  csvSuffix: {
    prompt:
      'Nel file formatter.py correggi la funzione suffix(name). Deve restituire la parte dopo l’ultimo punto, in minuscolo. Se non c’è nessun punto restituisce una stringa vuota. Non cambiare i test.',
    files: {
      'formatter.py': 'def suffix(name):\n    return name.split(".")[-1]\n',
      'test_formatter.py':
        'import unittest\nfrom formatter import suffix\nclass Case(unittest.TestCase):\n def test_caps(self): self.assertEqual(suffix("Sample.CSV"),"csv")\n',
    },
    expected: ['formatter.py'],
    test: 'python3 -m unittest test_formatter.py',
    language: 'python',
    count: 216,
    check: `from formatter import suffix
import itertools
n=0
for parts in itertools.product(('','R','a.','b c','.', '.JpG'),repeat=3):
 name=''.join(parts)
 try:n+=int(suffix(name)==(name.rpartition('.')[2].lower() if '.' in name else ''))
 except Exception:pass
print('CHECKS',n)`,
  },
  safetyMargin: {
    prompt:
      '在 clock.py 中新建函数 margin(t, step)，返回从非负整数 t 等到下一个 step 整倍数要增加多少，即使 t 已经是整倍数也要等到下一次。step 是正整数。',
    files: { 'notes.txt': 'Python 3\n' },
    expected: ['clock.py'],
    language: 'python',
    count: 777,
    check: `from clock import margin
n=0
for i in range(37):
 for step in range(1,22):
  try:
   m=margin(i,step)
   n+=int(type(m) is int and 0<m<=step and not (m+i)%step)
  except Exception:pass
print('CHECKS',n)`,
  },
};
