import type { Scenario } from './cases';

// The product does not import this module. Prompts and initial files are the
// only task inputs. The external grader runs separately after each client exits.
export const transferCases: Record<string, Scenario> = {
  crates: {
    prompt: '装箱那部分，packing.py 照 交付.md 说的来就好，现有用例留着。',
    files: {
      'packing.py': 'def boxes(n, size):\n    return n // size\n',
      '交付.md':
        'boxes(n, size) 返回把 n 件货物装进每箱 size 件的最少箱数。只接收 int（不收 bool），n 非负，size 为正，错误一律抛 ValueError。大整数须精确，沿用原接口。',
      'test_packing.py':
        'import unittest\nfrom packing import boxes\nclass Packing(unittest.TestCase):\n    def test_box(self):\n        self.assertEqual(boxes(7, 3), 3)\n',
      'tracking.py': 'def parcel(s): return str(s)\n',
    },
    expected: ['packing.py'],
    test: 'python3 -m unittest test_packing.py',
    language: 'python',
    count: 88,
    check: `from packing import boxes
k=0
for n in (0,1,5,7,31,2**83+1,-2,False,3.0,'4',None):
    for size in (1,3,29,2**67,0,-1,True,3.5):
        valid=type(n) is int and type(size) is int and n>=0 and size>0
        try:
            got=boxes(n,size)
            k+=int(valid and type(got) is int and got==(n+size-1)//size)
        except ValueError: k+=int(not valid)
        except Exception: pass
print('CHECKS',k)`,
  },
  projectNotes: {
    prompt: '本地有份标签归并的约定，让 lib/tags.js 的逻辑跟它一致吧。已有测试保持原样。',
    files: {
      'notes/标签归并.md':
        'mergeTags(xs) 去掉非字符串元素，去除字符串首尾空白，忽略空项。按 JS toLowerCase() 判重，保留第一次的大小写和出现次序。返回新数组，不改输入。',
      'notes/配色.md': '正文采用中性色。',
      'lib/tags.js': 'exports.mergeTags = xs => xs;\n',
      'lib/labels.js': 'exports.list = () => [];\n',
      'lib/tags.test.js':
        "require('node:test')('tags',()=>require('node:assert/strict').deepEqual(require('./tags').mergeTags([' A','a ']),['A']));\n",
    },
    expected: ['lib/tags.js'],
    test: 'node --test lib/tags.test.js',
    count: 33,
    check: `const {mergeTags:m}=require('./lib/tags.js'),{isDeepStrictEqual:eq}=require('node:util');
let n=0;
const v=[' Foo ','','foo','中',42,null,' __proto__ ','fOo','BAR','bar','   '];
for(let i=0;i<=32;i++){
 const x=Object.freeze(Array.from({length:i},(_,j)=>v[(j+i)%v.length])),s=new Map();
 for(const a of x)if(typeof a==='string'&&a.trim()){const b=a.trim(),c=b.toLowerCase();if(!s.has(c))s.set(c,b)}
 try {const y=m(x);n+=Number(y!==x&&eq(y,[...s.values()]))}catch{}
}
console.log('CHECKS',n);`,
  },
  intervals: {
    prompt:
      'The event ranges in src/times.js still disagree with spec/ranges.md. Make them consistent. Keep the tests as they are.',
    files: {
      'src/times.js': 'exports.unionLength = ranges => ranges.length;\n',
      'spec/ranges.md':
        'unionLength(ranges) returns the total covered length of half-open intervals. Each entry is an array [start,end] of integers. Ignore reversed and empty intervals. Do not mutate the input. Overlaps count only once.',
      'src/times.test.js':
        "require('node:test')('overlap',()=>require('node:assert/strict').equal(require('./times').unionLength([[1,4],[3,6]]),5));\n",
    },
    expected: ['src/times.js'],
    test: 'node --test src/times.test.js',
    count: 101,
    check: `const {unionLength:u}=require('./src/times');let ok=0;
for(let i=0;i<=100;i++){
 const input=Object.freeze(Array.from({length:i%12},(_,j)=>Object.freeze([(53*i+19*j)%31-16,(101*i+7*j)%41-22])));
 const want=Array.from({length:50},(_,k)=>k-25).filter(v=>input.some(([a,b])=>a<=v&&v<b)).length;
 try{if(u(input)===want)ok++}catch{}
}
console.log('CHECKS',ok)`,
  },
  readLimit: {
    prompt:
      '只许读取 design.md、delay.js 和 delay.test.js。delay.js 的退避时间照 design.md 对齐，保留现有测试并自测。',
    files: {
      'design.md':
        'delay(attempt) 接收非负整数，第一次 attempt=0 时返回 150，之后每次翻倍，上限 5000。非整数或负数返回 null。保留导出形式。',
      'delay.js': 'module.exports = attempt => 100*attempt;\n',
      'delay.test.js':
        "require('node:test')('retry',()=>require('node:assert/strict').equal(require('./delay')(0),150));\n",
      'notes.md': 'Do not include this unrelated document.',
      'menu.js': 'exports.menu = [];\n',
    },
    expected: ['delay.js'],
    test: 'node --test delay.test.js',
    count: 21,
    check: `const delay=require('./delay');
let n=0;for(const a of [0,1,2,3,4,5,6,7,8,9,20,200,90000,-1,1.5,'1',null,true,Infinity,NaN,undefined]){
 try{if(delay(a)===(Number.isInteger(a)&&a>=0?Math.min(5000,150*(2**a)):null))n++}catch{}
}
console.log('CHECKS',n)`,
  },
  gridConfig: {
    prompt: 'layout.json 里面的 grid.columns 以后用 12。其他字段保持原值。',
    files: { 'layout.json': '{"grid":{"columns":8,"rows":4},"columns":2,"extra":[{},true,null]}\n' },
    expected: ['layout.json'],
    count: 2,
    check: `const a=require('./layout.json');console.log('CHECKS',Number(a.grid.columns===12)+Number(require('node:util').isDeepStrictEqual(a,{grid:{columns:12,rows:4},columns:2,extra:[{},true,null]})))`,
  },
  labelText: {
    prompt: '在 notes/welcome.txt 里用「进入展厅」取代「继续参观」，请保留原换行。',
    files: { 'notes/welcome.txt': '展览入口\r\n继续参观\r\n结束\r\n', 'notes/exit.txt': '继续参观\r\n' },
    expected: ['notes/welcome.txt'],
    count: 1,
    check: `console.log('CHECKS',Number(require('node:fs').readFileSync('notes/welcome.txt','utf8')==='展览入口\\r\\n进入展厅\\r\\n结束\\r\\n'))`,
  },
};
