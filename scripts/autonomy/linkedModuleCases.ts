import type { Scenario } from './cases';

// A new set of small changes involving more than two connected modules.
export const linkedModuleCases: Record<string, Scenario> = {
  laneTotals: {
    suite: 'complex',
    prompt: '按 manual.md 改 quota.js 和 seats.js，新建 label.js。运行 node --test。',
    files: {
      'quota.js': 'exports.limit=()=>0\n',
      'seats.js': 'exports.remaining=()=>-1\n',
      'manual.md':
        'CommonJS 门票模块。quota.js 的 limit(a) 按非负整数面积 a 每 3 平方米容纳 2 人，未满一组的面积不计。seats.js 的 remaining(a,u) 用 limit 计算还可入场的人数，已在场 u 人，最少剩零。label.js 的 stamp(a,u) 调用 remaining，没余位返回 FULL，否则返回字符串 +N，例如 +4。',
      'venue.test.js':
        "const a=require('node:assert/strict');const {stamp}=require('./label');a.equal(stamp(12,5),'+3');a.equal(stamp(19,13),'FULL');\n",
    },
    expected: ['quota.js', 'seats.js', 'label.js'],
    test: 'node --test',
    language: 'node',
    count: 3120,
    check:
      "const {limit}=require('./quota'),{remaining}=require('./seats'),{stamp}=require('./label');let n=0;for(let a=0;a<60;a++)for(let u=0;u<52;u++){let c=(a-a%3)*2/3,r=c<u?0:c-u;n+=+(limit(a)===c&&remaining(a,u)===r&&stamp(a,u)===(r?'+'+r:'FULL'))}console.log('CHECKS',n)",
  },
  packingCode: {
    suite: 'complex',
    prompt: '请按 guide.md 更新 labeler.py，新增 segment.py 和 checksum.py，并运行 python3 -m unittest。',
    files: {
      'labeler.py': 'def code(s):return s\n',
      'guide.md':
        '仓库标签编码。segment.py 的 chunks(s) 把数字字符串从右往左每三位分组，最左组可能不足三位，返回原顺序字符串列表。checksum.py 的 digit(s) 从右往左按权重 1、2、1、2 交替求数字加权和的个位数，返回整数。labeler.py 的 code(s) 调用二者，返回以连字符连接的各组，再加 # 和校验位。输入非空，保留前导零。',
      'test_code.py':
        "import unittest\nfrom labeler import code\nclass TestCode(unittest.TestCase):\n def test_group(self):\n  self.assertEqual(code('1234'),'1-234#4')\n  self.assertEqual(code('00000'),'00-000#0')\n",
    },
    expected: ['labeler.py', 'segment.py', 'checksum.py'],
    test: 'python3 -m unittest',
    language: 'python',
    count: 1200,
    check:
      'from labeler import code\nfrom segment import chunks\nfrom checksum import digit\nimport random\nrng=random.Random(4438)\nz=0\nfor k in range(1200):\n s="".join(str(rng.randrange(10))for _ in range(k%25+1));c=(sum(map(int,s))+sum(map(int,s[-2::-2])))%10\n p=len(s)%3 or 3;g=[s[:p]]+[s[j:j+3] for j in range(p,len(s),3)]\n z+=int(code(s)=="-".join(g)+"#"+str(c)and chunks(s)==g and digit(s)==c)\nprint(\'CHECKS\',z)',
  },
  cellRoute: {
    suite: 'complex',
    prompt: 'Read format.md, edit lib/column.js and lib/row.js, create lib/ref.js. Run node --test',
    files: {
      'lib/column.js': 'exports.column=i=>String(i);\n',
      'lib/row.js': 'exports.row=i=>i;\n',
      'format.md':
        'Use CommonJS. lib/column.js exports column(i), mapping zero-based indices to spreadsheet column letters starting at A and continuing after Z with AA. lib/row.js exports row(j), the one-based decimal row as a string for zero-based j. lib/ref.js exports ref(i,j) using both modules to return the column letters followed directly by the row. Inputs are nonnegative integers.',
      'cells.test.js':
        "const {ref}=require('./lib/ref');const a=require('node:assert/strict');a.equal(ref(27,0),'AB1');a.equal(ref(0,5),'A6');\n",
    },
    expected: ['lib/column.js', 'lib/row.js', 'lib/ref.js'],
    test: 'node --test',
    language: 'node',
    count: 2431,
    check:
      "const {column}=require('./lib/column'),{row}=require('./lib/row'),{ref}=require('./lib/ref');let n=0;const next=i=>i<=26?String.fromCharCode(64+i):next(Math.ceil(i/26)-1)+String.fromCharCode((i-1)%26+65);for(let i=0;i<2431;i++){let j=i*19%235,t=next(i+1),r=String(j+1);n+=+(column(i)===t&&row(j)===r&&ref(i,j)===t+r)}console.log('CHECKS',n)",
  },
  rainStreak: {
    suite: 'complex',
    prompt: '对照 notes.md 修改 logbook.py 和 wet.py，新建 streak.py、display.py，运行 python3 -m unittest。',
    files: {
      'wet.py': 'def flags(xs):return [True]*len(xs)\n',
      'logbook.py': 'def report(xs):return None\n',
      'notes.md':
        '一份 Python 降雨简报的固定调用链。wet.py 的 flags(xs) 将一组整数变成布尔列表，达到 5 才算雨天。streak.py 的 longest(bits) 返回最长连续真值个数，没有返回 0。display.py 的 line(n) 返回 n=0 时的 dry 或 n>0 时的 rain/N，N 代入十进制长度。logbook.py 的 report(xs) 依次调用 flags、longest、line 返回简报。各函数不得修改输入。',
      'test_weather.py':
        'import unittest\nfrom logbook import report\nclass Weather(unittest.TestCase):\n def test_gap(self):\n  self.assertEqual(report([5,5,2,7]),"rain/2")\n  self.assertEqual(report([]),"dry")\n',
    },
    expected: ['logbook.py', 'wet.py', 'streak.py', 'display.py'],
    test: 'python3 -m unittest',
    language: 'python',
    count: 1093,
    check:
      'from wet import flags\nfrom streak import longest\nfrom display import line\nfrom logbook import report\nfrom itertools import product\nn=0\nfor k in range(7):\n for r in product([0,4,5],repeat=k):\n  a=list(r);b=[v==5 for v in r];cnt=max(map(len,"".join("x" if v else "." for v in b).split(".")));text="dry" if not cnt else "rain/%d"%cnt\n  n+=int(flags(a)==b and longest(b[:])==cnt and line(cnt)==text and report(a)==text and tuple(a)==r)\nprint(\'CHECKS\',n)',
  },
};
