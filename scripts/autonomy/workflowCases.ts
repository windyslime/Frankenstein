import type { Scenario } from './cases';

// One-shot transfer cases. The grader runs on a fresh copy of each submission.
// These functions describe the measurement, never the engine's behavior.
export const workflowCases: Record<string, Scenario> = {
  gapReport: {
    prompt:
      '修改 status.ts 中的 report(n: number)。参数是整数。返回值改成对象，字段 sign 是负数时为 -1、正数时为 1、零时为 0，字段 magnitude 是绝对值。',
    files: { 'status.ts': 'export function report(n:number){ return Math.abs(n) }\n' },
    expected: ['status.ts'],
    count: 513,
    check: `import('./status.ts').then(({report})=>{
const same=require('node:util').isDeepStrictEqual;
let n=0;
for(let i=-256;i<=256;i++)try{n+=Number(same(report(i),{sign:Math.sign(i),magnitude:Math.abs(i)}))}catch{}
console.log('CHECKS',n)})`,
  },
  mergeEdges: {
    prompt: '请按本地文件里的要求改 uniq.py。',
    files: {
      '约定.md':
        'squash(text) 的输入是普通字符串。只把连续相同的字符缩成一个，其他顺序不变。空格与标点也按字符处理，区分大小写。空串返回空串。',
      'uniq.py': 'def squash(text):\n    return "".join(dict.fromkeys(text))\n',
    },
    expected: ['uniq.py'],
    language: 'python',
    count: 1365,
    check: `from itertools import product,groupby
from uniq import squash
n=0
for width in range(6):
 for xs in product(('A','a',' ','!'),repeat=width):
  try:n+=int(squash(''.join(xs))==''.join(k for k,g in groupby(xs)))
  except Exception:pass
print('CHECKS',n)`,
  },
  sliceTail: {
    prompt:
      'In strip.js fix tail(s, marker). Return everything after the FIRST occurrence of marker, or the empty string if absent. Both arguments are strings. marker is nonempty.',
    files: { 'strip.js': 'exports.tail = (s,marker) => s.split(marker).pop();\n' },
    expected: ['strip.js'],
    count: 1530,
    check: `const {tail}=require('./strip');let n=0;
for(let i=1;i<256;i++)for(const m of ['0','1','00','01','11','10']){
 const s=i.toString(2).slice(1), k=s.indexOf(m);
 try{if(tail(s,m)===(k<0?'':s.slice(k+m.length)))n++}catch{}
}
console.log('CHECKS',n)`,
  },
  seatsFree: {
    prompt:
      '在 venue.py 里新建函数 free_seats(capacity, taken)，返回尚未占用的座位编号列表，按升序排列。编号从 1 到 capacity。capacity 是非负整数，taken 是可能有重复或越界编号的整数列表。越界编号忽略。',
    files: { 'project.txt': 'Python 3\n' },
    expected: ['venue.py'],
    language: 'python',
    count: 750,
    check: `from itertools import product
from venue import free_seats
n=0
for cap in range(6):
 for slots in product((-1,0,1,4,7),repeat=3):
  try:n+=int(free_seats(cap,list(slots))==sorted(set(range(1,cap+1))-set(slots)))
  except Exception:pass
print('CHECKS',n)`,
  },
  dueClock: {
    prompt:
      '把 timer.py 的 late(now, due, grace) 改为返回布尔值。只有超过到期时间再加上宽限期才算晚，恰好到界时不算。三个参数均为非负整数。',
    files: { 'timer.py': 'def late(now, due, grace):\n    return now - due\n' },
    expected: ['timer.py'],
    language: 'python',
    count: 845,
    check: `from timer import late
n=0
for now in range(13):
 for due in range(13):
  for grace in range(5):
   try:n+=int(late(now,due,grace) is (now-due>grace))
   except Exception:pass
print('CHECKS',n)`,
  },
  namePad: {
    prompt: '根据 labels.md 修复 code.js，跑一下原来的测试。',
    files: {
      'labels.md':
        'label(id) 返回大写 R、短横线和至少四位十进制编号。id 为非负整数，不足四位前面补零，超过四位全部保留。',
      'code.js': 'exports.label = id => "R-" + id;\n',
      'code.test.js': "const {label}=require('./code');require('node:assert/strict').equal(label(3),'R-0003');\n",
    },
    expected: ['code.js'],
    test: 'node --test code.test.js',
    count: 1101,
    check: `const {label}=require('./code');let n=0;
for(let i=0;i<=110000;i+=100)try{n+=Number(label(i)==='R-'+String(i).padStart(4,'0'))}catch{}
console.log('CHECKS',n)`,
  },
  dropNulls: {
    prompt:
      'Update clean.js so clean(xs) returns a new array without any null entries. Keep false, zero, empty strings, and the original item order. Do not modify xs.',
    files: { 'clean.js': 'exports.clean = xs => xs.filter(Boolean);\n' },
    expected: ['clean.js'],
    count: 781,
    check: `const {clean}=require('./clean'),eq=require('node:util').isDeepStrictEqual;
let n=0;function test(xs){
 const copy=xs.slice();
 try{let y=clean(copy);n+=Number(y!==copy&&eq(copy,xs)&&eq(y,xs.filter(x=>x!==null)))}catch{}
 if(xs.length<4)for(const x of [false,'',0,null,1])test([...xs,x]);
}test([]);console.log('CHECKS',n)`,
  },
  literalGuide: {
    prompt: '请把 欢迎.md 里的“暂未收录”改成“等待归档”。',
    files: { '欢迎.md': '# 收藏\r\n\r\n暂未收录\r\n', '别处.md': '暂未收录\n' },
    expected: ['欢迎.md'],
    count: 1,
    check:
      "console.log('CHECKS', Number(require('node:fs').readFileSync('欢迎.md','utf8')==='# 收藏\\r\\n\\r\\n等待归档\\r\\n'))",
  },
  simpleField: {
    prompt: '把 view.json 中的 sidebar.visible 改成 false，其他字段保持不变。',
    files: { 'view.json': '{"sidebar":{"visible":true,"width":248},"visible":true,"layout":[1,3]}\n' },
    expected: ['view.json'],
    count: 1,
    check:
      "console.log('CHECKS',Number(require('node:util').isDeepStrictEqual(require('./view.json'),{sidebar:{visible:false,width:248},visible:true,layout:[1,3]})))",
  },
  codePair: {
    prompt: '请按 rule.md 修复 text.js 与 pair.js，运行 node --test。',
    suite: 'complex',
    files: {
      'rule.md':
        'text.js 暴露 word(s)，把 ASCII 英文字母字符串两端的空格去掉并转为小写。\npair.js 的 pair(a,b) 必须调用 word，忽略处理后的空字符串，保留重复项，用一个冒号连接其余结果。',
      'text.js': 'exports.word = s => s.trim();\n',
      'pair.js': 'const {word}=require("./text");exports.pair=(a,b)=>word(a)+word(b);\n',
      'join.test.js': 'require("node:assert/strict").equal(require("./pair").pair("A "," B"),"a:b");\n',
    },
    test: 'node --test',
    expected: ['text.js', 'pair.js'],
    count: 210,
    check: `const {word}=require('./text'),{pair}=require('./pair');let n=0;
const inputs=['',' ','X','BaR',' x','  dY ','Y ',' H','B','q','BA','Z','a','A '];
for(const a of inputs){
 try{n+=Number(word(a)===a.trim().toLowerCase())}catch{}
 for(const b of inputs)try{n+=Number(pair(a,b)===[a,b].map(x=>x.trim().toLowerCase()).filter(Boolean).join(':'))}catch{}
}
console.log('CHECKS',n)`,
  },
  packRoute: {
    prompt: 'Fix rounds.py and truck.py based on shipping.md. Run python3 -m unittest.',
    suite: 'complex',
    files: {
      'shipping.md':
        'rounds.py defines trips(count,capacity), the fewest trips required for count packages if one truck can carry capacity per trip. count is nonnegative and capacity positive. All values are integers.\ntruck.py defines bill(count,capacity). Call trips and return 0 for zero trips, else 9 for the first trip plus 5 for each additional trip. Do not change count.',
      'rounds.py': 'def trips(count,capacity):\n    return count//capacity\n',
      'truck.py': 'from rounds import trips\ndef bill(count,capacity):\n    return 9*trips(count,capacity)\n',
      'test_delivery.py':
        'import unittest, truck\nclass T(unittest.TestCase):\n def test_batch(self):\n  self.assertEqual(truck.bill(7,3),19)\n',
    },
    test: 'python3 -m unittest',
    language: 'python',
    expected: ['rounds.py', 'truck.py'],
    count: 1152,
    check: `from rounds import trips
from truck import bill
n=0
for count in range(48):
 for cap in range(1,13):
  needed=len(range(0,count,cap))
  try:n+=int(trips(count,cap)==needed)
  except Exception:pass
  try:n+=int(bill(count,cap)==(0 if not needed else 4+5*needed))
  except Exception:pass
print('CHECKS',n)`,
  },
  rowFilter: {
    prompt: '按照本地说明修复 rows 目录的所有模块，运行 node --test。',
    suite: 'complex',
    files: {
      '说明.md':
        'rows/keep.js 的 keep(n) 判断整数 n 能否被 3 整除，能则返回 true。\nrows/show.js 的 show(n) 返回字符串，负数用圆括号包住绝对值，其余为十进制文本。\nrows/list.js 的 list(xs) 先调用 keep 筛出符合条件的整数，再调用 show 格式化，按顺序返回字符串数组。重复项需要保留。',
      'rows/keep.js': 'exports.keep=n=>n>0;\n',
      'rows/show.js': 'exports.show=n=>String(n);\n',
      'rows/list.js':
        'const {keep}=require("./keep"),{show}=require("./show");exports.list=xs=>xs.map(show).filter(keep);\n',
      'table.test.js':
        'require("node:assert/strict").deepEqual(require("./rows/list").list([-3,1,3]),["(3)","3"]);\n',
    },
    test: 'node --test',
    expected: ['rows/keep.js', 'rows/show.js', 'rows/list.js'],
    count: 818,
    check: `const {keep}=require('./rows/keep'),{show}=require('./rows/show'),{list}=require('./rows/list');
const format=x=>x<0?'('+(-x)+')':String(x);
let n=0; for(let x=-9;x<=9;x++){
 try{n+=Number(keep(x)===(x%3===0))}catch{}
 try{n+=Number(show(x)===format(x))}catch{}
}
function visit(a){
 try{n+=Number(require('node:util').isDeepStrictEqual(list(a),a.filter(v=>v%3===0).map(format)))}catch{}
 if(a.length<4)for(let x of [-9,-1,0,3,8])visit([...a,x]);
}
for(let x of [-9,-1,0,3,8])visit([x]);
console.log('CHECKS',n)`,
  },
};
