import type { Scenario } from './cases';

// Private checks live outside the client workspaces. The tests shipped in
// files[] are the only ones available to the coding agent during the trial.
export const transferCodingCases: Record<string, Scenario> = {
  ringIndex: {
    prompt:
      '编辑 ring.js 中的 position(i, size)。正整数 size 个格子从零编号，整数 i 可能是负数，按环形下标返回对应的非负格号。',
    files: { 'ring.js': 'exports.position = (i, size) => Math.abs(i) % size;\n' },
    expected: ['ring.js'],
    count: 1677,
    check:
      "const {position}=require('./ring');let n=0;for(let size=1;size<=13;size++)for(let i=-64;i<=64;i++)try{n+=Number(Object.is(position(i,size),i-size*Math.floor(i/size)))}catch{} console.log('CHECKS',n)",
  },
  shortLabel: {
    prompt:
      'Update labels.py. Fix caption(text, limit). If text exceeds limit characters, replace its tail with a single … character within the limit. A zero limit always gives an empty string. Inputs are Unicode strings and nonnegative integer limits.',
    files: { 'labels.py': 'def caption(text, limit):\n    return text[:limit]\n' },
    expected: ['labels.py'],
    language: 'python',
    count: 208,
    check:
      "from labels import caption\nn=0\nfor s in ('','🎐','1','a b c d','松风','éééééé','…abc','x'*37,'安全校对 / 终版','汉A英B','\\n  ','🇨🇳a','','z','  abc',' A … B '):\n for m in range(13):\n  e=s if len(s)<=m else (''.join(s[i] if i<m-1 else '…' for i in range(m)))\n  try:n+=int(caption(s,m)==e)\n  except Exception:pass\nprint('CHECKS',n)",
  },
  blockRanges: {
    prompt:
      '修改 span.ts 的 groups(values, width)，把整数数组按原顺序每 width 个分成一组，末组保留不足的元素。width 是正整数，空数组返回空数组。',
    files: {
      'span.ts': 'export function groups(values: number[], width:number):number[][] { return [values] }\n',
    },
    expected: ['span.ts'],
    count: 744,
    check:
      "import('./span.ts').then(({groups})=>{let n=0;const eq=require('node:util').isDeepStrictEqual;for(let w=1;w<=12;w++)for(let l=0;l<62;l++){let a=Array.from({length:l},(_,i)=>i%11-5),e=[];for(const x of a){if(!e.length||e.at(-1).length===w)e.push([]);e.at(-1).push(x)}try{n+=Number(eq(groups(a,w),e))}catch{}}console.log('CHECKS',n)})",
  },
  copyFront: {
    prompt:
      'Update public.js so lead(items) returns the first three entries in reverse order without adding missing values. Do not modify items.',
    files: { 'public.js': 'exports.lead=items=>items.reverse().slice(0,3)\n' },
    expected: ['public.js'],
    count: 750,
    check:
      "const eq=require('node:util').isDeepStrictEqual,{lead}=require('./public');let n=0;for(let i=0;i<750;i++){const a=Array.from({length:i%19},(_,j)=>[null,0,'',false,j,7,'甲',-i-1][(j+i)%8]),s=structuredClone(a),e=[];for(let j=0;j<Math.min(3,a.length);j++)e.unshift(a[j]);try{n+=Number(eq(lead(a),e)&&eq(s,a))}catch{}}console.log('CHECKS',n)",
  },
  preserveNames: {
    prompt:
      '修改 roster.py 的 names(rows)，rows 是姓名字符串列表，返回按出现顺序去重的新列表，空字符串也算一种姓名。不要修改 rows。',
    files: { 'roster.py': 'def names(rows):\n    return sorted(set(rows))\n' },
    expected: ['roster.py'],
    language: 'python',
    count: 1365,
    check:
      "from itertools import product\nfrom roster import names\nn=0\nfor m in range(6):\n for t in product(['A','Z','','A '],repeat=m):\n  a=list(t);e=[x for i,x in enumerate(t) if x not in t[:i]]\n  try:\n   r=names(a);n+=int(type(r) is list and r is not a and a==list(t) and r==e)\n  except Exception:pass\nprint('CHECKS',n)",
  },
  nestedPreference: {
    prompt: '把 layout.json 的 archive 面板里每页显示条数 pageSize 改成 75。',
    files: { 'layout.json': '{"pageSize":30,"archive":{"pageSize":20,"sort":"new"},"recent":{"pageSize":20}}\n' },
    expected: ['layout.json'],
    count: 1,
    check:
      "console.log('CHECKS',Number(require('node:util').isDeepStrictEqual(require('./layout.json'),{pageSize:30,archive:{pageSize:75,sort:'new'},recent:{pageSize:20}})))",
  },
  bilingualNote: {
    prompt: '把 handbook.md 中的「North track / 北线」换成「North route / 北路」。',
    files: { 'handbook.md': '# 乘车提示\n\nNorth track / 北线\n\nSouth track / 南线\n' },
    expected: ['handbook.md'],
    count: 1,
    check:
      "console.log('CHECKS',Number(require('node:fs').readFileSync('handbook.md','utf8')==='# 乘车提示\\n\\nNorth route / 北路\\n\\nSouth track / 南线\\n'))",
  },
  weatherGuide: {
    prompt: '按本地文档把 climate.js 对齐一下。',
    files: {
      '分档.md':
        'climate.js 中的 season(m) 按北半球气象月份返回英文小写季节代码。三至五月是 spring，六至八月是 summer，九至十一月是 autumn，其他有效月份是 winter。m 为整数，超出 1 到 12 时统一返回 unknown。',
      'climate.js': "exports.season = m => m < 7 ? 'spring' : 'summer';\n",
    },
    expected: ['climate.js'],
    count: 101,
    check:
      "const {season}=require('./climate');let n=0;for(let i=-50;i<=50;i++){let answer='unknown';for(const [j,x]of Object.entries({winter:[12,1,2],spring:[3,4,5],summer:[6,7,8],autumn:[9,10,11]}))if(x.includes(i))answer=j;try{n+=Number(season(i)===answer)}catch{}}console.log('CHECKS',n)",
  },
  newPocket: {
    prompt:
      '在 pocket.py 里实现 label(n)。非负整数 n 用大写十六进制表示，在前面补零到至少四位，去掉任何进制前缀。',
    files: { 'local.txt': '这里保留项目随附文字。' },
    expected: ['pocket.py'],
    language: 'python',
    count: 517,
    check:
      "from pocket import label\nn=0\nfor x in list(range(513))+[4095,8192,65535,10123456]:\n try:n+=int(label(x)==('%04X'%x))\n except Exception:pass\nprint('CHECKS',n)",
  },
  rerunSuite: {
    prompt: '这里 node --test 没过，帮我修一下。',
    files: {
      'lib/fee.js': 'exports.extra = g => Math.floor(g / 250);\n',
      'lib/fee.test.js':
        "const a=require('node:assert/strict'),{extra}=require('./fee');\n// 非负整数克数，前 250 克免费，超出后每 250 克或不足收两元。\nfor (const [x,y] of [[0,0],[129,0],[250,0],[251,2],[500,2],[501,4],[766,6]])a.equal(extra(x),y);\n",
      'meta.js': 'exports.version = 1;\n',
    },
    expected: ['lib/fee.js'],
    test: 'node --test',
    count: 1601,
    check:
      "let n=0;const {extra}=require('./lib/fee');for(let i=0;i<=1600;i++)try{let e=0;for(let x=250;x<i;x+=250)e+=2;n+=Number(extra(i)===e)}catch{}console.log('CHECKS',n)",
  },
  idWidth: {
    prompt: '请根据 docs/编号.md 修复 seq.js，运行 node --test，别改已有测试。',
    files: {
      'docs/编号.md':
        'seq.js 的 code(s) 过滤掉所有非 ASCII 数字，取剩余的末四位，左侧用 0 补足四位。s 为任意字符串。',
      'seq.js': 'exports.code=s=>s.substring(0,4)\n',
      'seq.test.js': "const {code}=require('./seq');require('node:assert/strict').equal(code('X1T4'),'0014');\n",
    },
    expected: ['seq.js'],
    test: 'node --test',
    count: 880,
    check:
      "let n=0;const {code}=require('./seq');for(let i=0;i<880;i++){let s='０'.repeat(i%3)+'c'+String(i*i).padEnd(i%11,'-')+' '+(i%2?'':'41');let answer='0000';for(let x of s)if('0123456789'.includes(x))answer=answer.slice(1)+x;try{n+=Number(code(s)===answer)}catch{}} console.log('CHECKS',n)",
  },
  weekdayRule: {
    prompt: 'Please fix calendar_days.py to match RULES.md and run python3 -m unittest.',
    files: {
      'RULES.md':
        'For ISO weekday numbers 1 to 7, charge(day, base) adds 8 only on weekends. base is a nonnegative integer. Any other integer day must return zero.',
      'calendar_days.py': 'def charge(day,base):\n    return base\n',
      'test_calendar_days.py':
        'from unittest import TestCase\nfrom calendar_days import charge\nclass Cost(TestCase):\n def test_weekend(self):self.assertEqual(charge(7,0),8)\n',
    },
    expected: ['calendar_days.py'],
    test: 'python3 -m unittest',
    language: 'python',
    count: 1875,
    check:
      "from calendar_days import charge\nn=0\nfor d in range(-8,17):\n for b in range(75):\n  try:n+=int(charge(d,b)==(b+(8 if d in [6,7] else 0) if 1<=d<=7 else 0))\n  except Exception:pass\nprint('CHECKS',n)",
  },
  handleList: {
    prompt: '按照 spec.md 同时改 tag.js、summary.js，跑一下 node --test。',
    suite: 'complex',
    files: {
      'spec.md':
        'tag.js 的 tag(s) 只保留字符串里的 ASCII 字母和数字并转成小写。summary.js 的 render(words) 调用 tag 清理字符串数组，过滤空结果、按首次出现的顺序去重，再用 / 分隔。',
      'tag.js': 'exports.tag = s => s.toLowerCase();\n',
      'summary.js': "const {tag}=require('./tag');exports.render = a=>a.map(tag).join(',')\n",
      'complete.test.js':
        "const a=require('node:assert/strict');a.equal(require('./summary').render(['*Mar','!','MAR','5 ']),'mar/5');\n",
    },
    expected: ['tag.js', 'summary.js'],
    test: 'node --test',
    count: 1089,
    check:
      "const {tag}=require('./tag'),{render}=require('./summary');let n=0;for(let i=0;i<1089;i++){const inputs=['a-b','/','-','!','CaT','x0','A B','a','1b','cAt','∞日'],xs=[inputs[i%11],inputs[Math.floor(i/11)%11],inputs[Math.floor(i/121)]],e=xs.map(s=>s.replace(/[^a-z0-9]/gi,'').toLowerCase());try{n+=Number(render(xs)===Array.from(new Set(e.filter(Boolean))).join('/')&&xs.every((v,j)=>tag(v)===e[j]))}catch{}}console.log('CHECKS',n)",
  },
  trayBill: {
    prompt: 'Read costs.md and fix box.py and checkout.py. Run python3 -m unittest.',
    suite: 'complex',
    files: {
      'costs.md':
        'box.py defines boxes(n), the number of eight-slot trays required to hold n objects. checkout.py defines total(n), which uses boxes(n). Each tray costs 5 and an order with at least 3 trays gets a single discount of 4. Inputs are nonnegative integers. Zero objects cost zero.',
      'box.py': 'def boxes(n):return n//8\n',
      'checkout.py': 'from box import boxes\ndef total(n):return boxes(n)*2\n',
      'test_flow.py':
        'from unittest import TestCase\nfrom checkout import total\nclass Verify(TestCase):\n def test_flow(self):self.assertEqual(total(17),11)\n',
    },
    expected: ['box.py', 'checkout.py'],
    test: 'python3 -m unittest',
    language: 'python',
    count: 810,
    check:
      "from box import boxes\nfrom checkout import total\nn=0\nfor i in range(810):\n b=len(range(0,i,8))\n try:n+=int(boxes(i)==b and total(i)==5*b-4*(b>2))\n except Exception:pass\nprint('CHECKS',n)",
  },
  assemblyLine: {
    prompt: '按照流程.md 修改 limit.js、name.js 和 batch.js，用 node --test 验证。',
    suite: 'complex',
    files: {
      '流程.md':
        '工作输入是整数。limit.js 的 clamp(n) 返回截断在 0 到 9（含）区间内的值。name.js 的 name(n) 给数字加上大写字母 R 前缀。batch.js 的 all(xs) 对数组中的每个整数依次调用 clamp、name，保持原有顺序，返回字符串数组。',
      'limit.js': 'exports.clamp=n=>n;\n',
      'name.js': "exports.name=n=>'Q'+n;\n",
      'batch.js':
        "const {clamp}=require('./limit'),{name}=require('./name');exports.all=xs=>xs.map(n=>name(clamp(n))).reverse();\n",
      'batch.test.js':
        "require('node:assert/strict').deepEqual(require('./batch').all([3,12,-1]),['R3','R9','R0']);\n",
    },
    expected: ['limit.js', 'name.js', 'batch.js'],
    test: 'node --test',
    count: 961,
    check:
      "const {clamp}=require('./limit'),{name}=require('./name'),{all}=require('./batch');let n=0;for(let i=-15;i<=15;i++)for(let j=-15;j<=15;j++){let xs=[i,0,j],e=xs.map(v=>v>9?9:v<0?0:v);try{n+=Number(xs.every((x,i)=>clamp(x)===e[i]&&name(e[i])==='R'+e[i])&&require('node:util').isDeepStrictEqual(all(xs),e.map(x=>'R'+x)))}catch{}}console.log('CHECKS',n)",
  },
};
