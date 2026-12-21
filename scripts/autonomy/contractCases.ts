import type { Scenario } from './cases';

// Separate unseen inputs from the files available to all three clients.
// The grader constructs its own expectations after the processes have exited.
export const contractCases: Record<string, Scenario> = {
  dialOffset: {
    prompt:
      '创建 dial.js，CommonJS 导出 advance(at, delta)。表盘有 12 格，编号 1 到 12，从 at 格走 delta 格后返回新格的编号。delta 是整数，可以为负。',
    files: { 'README.md': 'Keep the package dependency-free.\n' },
    expected: ['dial.js'],
    count: 972,
    check: `const {advance}=require('./dial.js');
let n=0;
for(let a=1;a<=12;a++)for(let k=-40;k<=40;k++){
  const wants=Array.from({length:12},(_,i)=>1+i).find(y=>(a+k-y)%12===0);
  try{if(advance(a,k)===wants)n++}catch{}
}
console.log('CHECKS',n)`,
  },
  printOrder: {
    prompt:
      'In pages.py, add a new function sheets(pages, copies). Each copy starts on a fresh sheet. Return the total sheets for double-sided printing. Both inputs are nonnegative integers.',
    files: { 'README.md': 'Put library code in Python modules.\n' },
    expected: ['pages.py'],
    count: 180,
    language: 'python',
    check: `from pages import sheets
n=0
for p in [*range(17),10**25+1]:
 for c in range(10):
    try:
        y=sheets(p,c)
        n+=int(type(y) is int and y==(p//2+p%2)*c)
    except Exception: pass
print('CHECKS',n)`,
  },
  slugTrim: {
    prompt: '把 trim.mjs 的 edge(s) 改成只去掉首尾的斜杠 /，空格和中间内容一律保留。',
    files: { 'trim.mjs': 'export const edge = s => s.trim();\n', 'label.mjs': 'export const label = "idle";\n' },
    expected: ['trim.mjs'],
    count: 100,
    check: `(async()=>{const {edge}=await import('./trim.mjs');
let pass=0;
for(let a=0;a<5;a++)for(let b=0;b<5;b++)for(const text of ['','   ','x//y',' 甲/乙 ']){
  try{if(edge('/'.repeat(a)+text+'/'.repeat(b))===text)pass++}catch{}
} console.log('CHECKS',pass)})()`,
  },
  receiptTax: {
    prompt:
      '现在 pay.py 里的 after_rebate(cents, bp) 算错了。应返回打折后的金额，整数分，四舍五入。bp 是减掉的万分比，取值 0 到 10000 的整数。cents 为非负整数，两者都不校验。',
    files: { 'pay.py': 'def after_rebate(cents, bp):\n    return int(cents * (1 - bp / 10000))\n' },
    expected: ['pay.py'],
    count: 360,
    language: 'python',
    check: `from pay import after_rebate
n=0
for a in [*range(39),10**30+5]:
 for b in (0,1,333,1500,2500,4999,5000,9999,10000):
    q,r=divmod(a*(10000-b),10000)
    try:
        v=after_rebate(a,b)
        n+=int(type(v) is int and v==q+(r>=5000))
    except Exception: pass
print('CHECKS',n)`,
  },
  seatLabels: {
    prompt: '座位编号这块照项目里的说明改一下。',
    files: {
      '规范.md':
        '座位编号规则。lib/seat.js 的 label(index) 将非负整数编号转换为排号和座号组成的字符串。每排十座，排从 1 开始，座号从 01 到 10。第零个座位为 1-01。使用 ASCII 连字符，小于十的座号左补零。',
      'lib/seat.js': "exports.label = index => '0-' + index;\n",
      'lib/seat.test.js':
        "const {label}=require('./seat');require('node:assert/strict').equal(label(10),'2-01');\n",
    },
    expected: ['lib/seat.js'],
    test: 'node --test lib/seat.test.js',
    count: 320,
    check: `const {label}=require('./lib/seat.js');let n=0;
for(let row=1;row<=32;row++)for(let s=1;s<=10;s++){
  if(label((row-1)*10+s-1)===row+'-'+(s<10?'0':'')+s)n++
}
console.log('CHECKS',n)`,
  },
  splitHeader: {
    prompt: 'header.js 直接按 behavior.md 处理，其他的别动。',
    files: {
      'header.js': "exports.pair = s => s.split(':');\n",
      'behavior.md':
        'pair(s) 接收字符串，返回长度恰好为二的数组。只在首个半角冒号处分开，左右分别 trim 后返回。若没有冒号，右项为空字符串。',
      'docs/notes.md': 'Printing tips are out of scope.\n',
    },
    expected: ['header.js'],
    count: 60,
    check: `const {pair}=require('./header');const {isDeepStrictEqual:eq}=require('node:util');let n=0;
for(const a of ['','a',' a ','甲  ',' x y '])for(const b of ['',':',': X:Y ',': 1 ::'])for(const j of ['','  ','\\t']){
 const got=pair(j+a+b+j);
 if(eq(got,[a.trim(),b.slice(1).trim()]))n++;
}
console.log('CHECKS',n)`,
  },
  imageFootprint: {
    prompt: 'Mets pixels.py en conformité avec FORMAT.md. Garde les tests en l’état.',
    files: {
      'FORMAT.md':
        'La fonction storage(w, h) renvoie la taille en octets d’une image RVB 24 bits sans en-tête. Chaque ligne est complétée au multiple supérieur ou égal de 4 octets. Les dimensions sont des entiers positifs ou nuls.',
      'pixels.py': 'def storage(w,h):\n    return 4*w*h\n',
      'test_pixels.py':
        'import unittest\nfrom pixels import storage\nclass Image(unittest.TestCase):\n    def test_rows(self): self.assertEqual(storage(3,3),36)\n    def test_aligned(self): self.assertEqual(storage(4,4),48)\n',
    },
    expected: ['pixels.py'],
    test: 'python3 -m unittest test_pixels.py',
    language: 'python',
    count: 162,
    check: `from pixels import storage
n=0
for a in range(27):
 for b in (0,1,2,3,5,333):
    try:
        got=storage(a,b)
        n+=int(type(got) is int and got==(3*a+(-3*a)%4)*b)
    except Exception: pass
print('CHECKS',n)`,
  },
  groupRuns: {
    prompt: '如果有歧义就按文档来。把 collapse.js 和 约定.md 对齐，用现有测试。',
    files: {
      'collapse.js': 'exports.collapse=xs=>[...new Set(xs)];\n',
      '约定.md':
        'collapse(xs) 只折叠相邻的等值项，返回新数组。输入数组的元素都是字符串，按大小写区分，不能修改输入。空字符串同样参与比较。',
      'collapse.test.js':
        "const {collapse}=require('./collapse');require('node:assert/strict').deepEqual(collapse(['a','a','b','a']),['a','b','a']);\n",
    },
    expected: ['collapse.js'],
    test: 'node --test collapse.test.js',
    count: 341,
    check: `const {collapse}=require('./collapse');const {isDeepStrictEqual:eq}=require('node:util');let n=0;
function test(xs){
 const a=Object.freeze(xs.slice()),w=[];
 for(const s of a)if(!w.length||w.at(-1)!==s)w.push(s);
 try{const v=collapse(a);if(v!==a&&eq(v,w))n++}catch{}
 if(xs.length<4)for(const s of ['a','A','','#'])test(xs.concat(s));
}
test([]);console.log('CHECKS',n)`,
  },
  shortDate: {
    prompt: 'week.js 的 weeks(days) 参数是非负整数天数。帮我换成每满 7 天算一周并向下取整。文件放原处就好。',
    files: {
      'week.js': 'exports.weeks = days => Math.ceil(days / 7);\n',
      'week.test.js': "const {weeks}=require('./week');require('node:assert/strict').equal(weeks(8),1);\n",
    },
    expected: ['week.js'],
    test: 'node --test week.test.js',
    count: 700,
    check: `const {weeks}=require('./week.js');let n=0;
for(let i=0;i<100;i++)for(let j=0;j<7;j++)if(weeks(i*7+j)===i)n++;
console.log('CHECKS',n)`,
  },
  statedOnly: {
    prompt: '把 notify.json 里 mail.delay 改为 45，不能碰别的字段。',
    files: {
      'notify.json': '{"mail":{"delay":0,"digest":true},"delay":8,"sms":{"delay":10}}\n',
      'copy.json': '{"mail":{"delay":0}}\n',
    },
    expected: ['notify.json'],
    count: 1,
    check: `const {isDeepStrictEqual:eq}=require('node:util');console.log('CHECKS',Number(eq(require('./notify.json'),{mail:{delay:45,digest:true},delay:8,sms:{delay:10}})))`,
  },
};
