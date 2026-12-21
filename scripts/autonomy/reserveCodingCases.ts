import type { Scenario } from './cases';

// A separate, first-encounter set. Only prompt and files are visible to the clients.
export const reserveCodingCases: Record<string, Scenario> = {
  foldRuns: {
    prompt:
      'Edit runs.py. Make squash(items) drop only consecutive duplicates and return a new list. Keep items unchanged.',
    files: {
      'runs.py': 'def squash(items):\n    return items\n',
    },
    expected: ['runs.py'],
    language: 'python',
    count: 1024,
    check:
      'from runs import squash\nfrom itertools import product\nn=0\nfor row in product([1,2,3,None],repeat=5):\n a=list(row)\n n+=int(squash(a)==[v for j,v in enumerate(row) if j==0 or v!=row[j-1]] and a==list(row))\nprint("CHECKS",n)',
  },
  minuteLabels: {
    prompt:
      '把 display.js 的 elapsed(seconds) 改好，秒数是非负整数，返回总分钟数和两位秒，冒号分隔。分钟不补零，超过一小时也不要换算成小时。',
    files: {
      'display.js': 'exports.elapsed=seconds=>String(seconds)\n',
    },
    expected: ['display.js'],
    language: 'node',
    count: 4402,
    check:
      "const {elapsed}=require('./display');let n=0;for(let s=0;s<=4401;s++)n+=Number(elapsed(s)===Math.floor(s/60)+':'+String(100+s%60).slice(1));console.log('CHECKS',n)",
  },
  partitionSign: {
    prompt: '调整 polarity.ts 里导出的 tally(values)，对整数数组返回按负数、零、正数顺序排列的三个计数。',
    files: {
      'polarity.ts': 'export function tally(values: number[]): number[] { return [0,0,0] }\n',
    },
    expected: ['polarity.ts'],
    language: 'node',
    count: 1024,
    check:
      "const {tally}=require('./polarity.ts'),{isDeepStrictEqual:eq}=require('node:util');let n=0;for(let j=0;j<1024;j++){const a=Array.from({length:5},(_,i)=>[0,1,-2,3][(j>>2*i)&3]);const b=[0,0,0];for(const v of a)b[Math.sign(v)+1]++;n+=Number(eq(tally(a),b))}console.log('CHECKS',n)",
  },
  unicodeHead: {
    prompt:
      'Fix handle.py. initial(word) returns the first non-whitespace character uppercased, or the empty string if there is none.',
    files: {
      'handle.py': 'def initial(word):\n    return word[:1]\n',
    },
    expected: ['handle.py'],
    language: 'python',
    count: 216,
    check:
      'import handle,itertools\nn=0\nfor v in itertools.product(" \\tçß名q",repeat=3):\n t="".join(v)\n n+=int(handle.initial(t)==next((s.upper() for s in t if not s.isspace()),""))\nprint("CHECKS",n)',
  },
  nestedFlag: {
    prompt: 'settings.json 里，在 export 分组下把 options 里的 pretty 设为 true。',
    files: {
      'settings.json':
        '{"options":{"pretty":false},"export":{"options":{"pretty":false,"depth":2}},"import":{"pretty":false}}\n',
    },
    expected: ['settings.json'],
    language: 'node',
    count: 1,
    check:
      "console.log('CHECKS',Number(require('node:util').isDeepStrictEqual(require('./settings.json'),{options:{pretty:false},export:{options:{pretty:true,depth:2}},import:{pretty:false}})))",
  },
  nestedLocale: {
    prompt: 'In prefs.json, update the print section so that its language is "fr-CA".',
    files: {
      'prefs.json': '{"screen":{"language":"en-US"},"print":{"copies":2,"language":"en-US"}}\n',
    },
    expected: ['prefs.json'],
    language: 'node',
    count: 1,
    check:
      "console.log('CHECKS',Number(require('node:util').isDeepStrictEqual(require('./prefs.json'),{screen:{language:\"en-US\"},print:{copies:2,language:\"fr-CA\"}})))",
  },
  newDigit: {
    prompt: '新建 weight.js，用 CommonJS 导出 checkDigit(code)，返回数字串各位之和的个位数，返回类型是数字。',
    files: {
      'readme.txt': '示例工程，使用 Node.js。\n',
    },
    expected: ['weight.js'],
    language: 'node',
    count: 1000,
    check:
      "const {checkDigit}=require('./weight');let n=0;for(let i=0;i<1000;i++){let t=String(1000+i).slice(1);n+=Number(checkDigit(t)===(Math.floor(i/100)+Math.floor(i/10)%10+i%10)%10)} console.log('CHECKS',n)",
  },
  newPairs: {
    prompt:
      'Create pairs.py. Implement pairs(n) returning the number of distinct unordered pairs of different people among n people. n is a nonnegative integer. Return an integer.',
    files: {
      'notes.md': 'Python 3 标准库。\n',
    },
    expected: ['pairs.py'],
    language: 'python',
    count: 201,
    check:
      'import pairs\nn=0\nfor i in range(201):\n v=pairs.pairs(i)\n n+=int(type(v)==int and v==sum(range(i)))\nprint("CHECKS",n)',
  },
  noticeBand: {
    prompt: '请照着随附的标准把 signals.py 改好。',
    files: {
      'signals.py': 'def band(level):\n    return "normal"\n',
      '传感器标准.md':
        'signals.py 中的 band(level) 接受整数信号。小于 0 或大于 255 记为 invalid，0 至 15 为 low，16 至 223 为 normal，224 至 255 为 high，返回对应小写字符串。\n',
    },
    expected: ['signals.py'],
    language: 'python',
    count: 321,
    check:
      "from signals import band\nref=['invalid']*32+['low']*16+['normal']*208+['high']*32+['invalid']*33\nprint(\"CHECKS\",sum(band(i-32)==k for i,k in enumerate(ref)))",
  },
  notesOffset: {
    prompt: 'Read notes.md and update buffer.js accordingly.',
    files: {
      'notes.md':
        'buffer.js exports start(total, cursor). Both arguments are integers, total >= 0. Return the zero-based start index of a window of 7 elements, kept centered on cursor when possible. Clamp to the range [0, max(0, total-7)].\n',
      'buffer.js': 'exports.start=(total,cursor)=>cursor\n',
    },
    expected: ['buffer.js'],
    language: 'node',
    count: 805,
    check:
      "const {start}=require('./buffer');let n=0;for(let t=0;t<23;t++)for(let c=-6;c<=28;c++){let exp=t<=7||c<3?0:c>t-4?t-7:c-3;n+=+(start(t,c)===exp)}console.log('CHECKS',n)",
  },
  parseSuite: {
    prompt: '这里的 node --test 挂了，帮我修好。',
    files: {
      'gap.js': 'exports.gap=(a,b)=>b-a\n',
      'gap.test.js':
        "const test=require('node:test'),assert=require('node:assert/strict'),{gap}=require('./gap');\ntest('absolute distance independent of order',()=>{assert.equal(gap(8,3),5);assert.equal(gap(-2,1),3);assert.equal(gap(1,1),0)})\n",
    },
    expected: ['gap.js'],
    language: 'node',
    test: 'node --test',
    count: 1089,
    check:
      "const {gap}=require('./gap');let n=0;for(let i=-16;i<=16;i++)for(let j=-16;j<=16;j++)n+=+(gap(i,j)===Math.max(i,j)-Math.min(i,j));console.log('CHECKS',n)",
  },
  roundDay: {
    prompt: '按 README.md 修好 week.py，跑 python3 -m unittest。',
    files: {
      'README.md':
        'week.py 的 first(day) 收到含负数的整数天序号，返回所在星期的起始天序号。每周七天，0 是一周的开始。\n',
      'week.py': 'def first(day):return day - 1\n',
      'test_week.py':
        'import unittest, week\nclass Week(unittest.TestCase):\n def test_floor(self):\n  self.assertEqual(week.first(-2),-7)\n  self.assertEqual(week.first(8),7)\n',
    },
    expected: ['week.py'],
    language: 'python',
    test: 'python3 -m unittest',
    count: 2001,
    check: 'import week\nprint("CHECKS",sum(week.first(i)==i-i%7 for i in range(-1000,1001)))',
  },
  progressTag: {
    prompt: '依照 progress.md 修复 percent.js 和 status.js，用 node --test 做最后检查。',
    files: {
      'progress.md':
        'percent.js 的 percent(n,total) 取非负整数 n 占正整数 total 的百分比，向下取整，上限 100。status.js 导出的 status(n,total) 使用 percent.js，输出百分数并加 % 符号。\n',
      'percent.js': 'exports.percent=(n,total)=>n\n',
      'status.js': 'const {percent}=require("./percent");exports.status=(n,t)=>String(percent(n,t))\n',
      'both.test.js':
        'const {status}=require("./status");require("node:assert/strict").equal(status(2,3),"66%")\n',
    },
    expected: ['percent.js', 'status.js'],
    language: 'node',
    suite: 'complex',
    test: 'node --test',
    count: 1000,
    check:
      "const {percent}=require('./percent'),{status}=require('./status');let n=0;for(let i=0;i<40;i++)for(let j=1;j<=25;j++){let exp=Math.min(100,Math.floor(i*100/j));n+=+(percent(i,j)===exp&&status(i,j)===exp+'%')}console.log('CHECKS',n)",
  },
  doorStamp: {
    prompt: 'Read rule.md, fix zone.py and stamp.py. Run python3 -m unittest to verify.',
    files: {
      'rule.md':
        'zone.py exports floor_no(room), the hundreds part of a positive integer room number, rounded down. stamp.py exports badge(room). Use floor_no from zone.py and return F plus the floor as two or more decimal digits, padded with zeros on the left.\n',
      'zone.py': 'def floor_no(room):return room%100\n',
      'stamp.py': 'from zone import floor_no\ndef badge(room):return str(floor_no(room))\n',
      'test_stamp.py':
        'from stamp import badge\nimport unittest\nclass Gate(unittest.TestCase):\n def test_stamp(self):self.assertEqual(badge(305),"F03")\n',
    },
    expected: ['zone.py', 'stamp.py'],
    language: 'python',
    suite: 'complex',
    test: 'python3 -m unittest',
    count: 16000,
    check:
      'from zone import floor_no\nfrom stamp import badge\nprint("CHECKS",sum(floor_no(i)==i//100 and badge(i)=="F"+str(i//100).zfill(2) for i in range(1,16001)))',
  },
  parcelFlow: {
    prompt: '按照 pack.md 一起修改 size.js、fee.js 和 quote.js，运行 node --test。',
    files: {
      'pack.md':
        'size.js 的 slots(n) 对非负整数 n 返回需要的包裹数，每包最多 6 件，空单 0 包。fee.js 的 fee(k) 收到包数，首包 9 元，后续每包 4 元，0 包免费。quote.js 的 quote(n) 依次调用上述两个模块，返回字符串，格式为金额数字后附“元”。三个文件都用 CommonJS 导出对应函数。\n',
      'size.js': 'exports.slots=n=>n;\n',
      'fee.js': 'exports.fee=k=>k;\n',
      'quote.js': 'const {slots}=require("./size"),{fee}=require("./fee");exports.quote=n=>fee(slots(n));\n',
      'bill.test.js': 'const {quote}=require("./quote");require("node:assert/strict").equal(quote(13),"17元");\n',
    },
    expected: ['size.js', 'fee.js', 'quote.js'],
    language: 'node',
    suite: 'complex',
    test: 'node --test',
    count: 901,
    check:
      "const {slots}=require('./size'),{fee}=require('./fee'),{quote}=require('./quote');let n=0;for(let i=0;i<=900;i++){let s=Math.ceil(i/6),f=s?s*4+5:0;n+=+(slots(i)===s&&fee(s)===f&&quote(i)===f+'元')}console.log('CHECKS',n)",
  },
};
