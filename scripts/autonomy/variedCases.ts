import type { Scenario } from './cases';

// First-run tasks. The peer tools receive just the request and fixture.
// Expected values below are computed outside all three working trees.
export const variedCases: Record<string, Scenario> = {
  tickMark: {
    prompt:
      '刻度从 0 开始，每隔 step 一个。在 grid.ts 里实现并具名导出 nextTick(n: number, step: number)，返回严格大于 n 的第一个刻度。n 是非负整数，step 是正整数。',
    files: { 'NOTES.md': 'Keep the package dependency free.\n' },
    expected: ['grid.ts'],
    count: 1024,
    check:
      "import('./grid.ts').then(({nextTick})=>{let k=0;for(let step=1;step<=16;step++)for(let n=0;n<64;n++){let t=n+1;while(t%step)t++;try{if(nextTick(n,step)===t)k++}catch{}}console.log('CHECKS',k)})",
  },
  trimBudget: {
    prompt:
      'Update bounds.ts so the exported keepBudget(nums: number[], budget: number) returns the longest prefix whose sum is at most budget. Use nonnegative integers. Leave the argument array intact.',
    files: {
      'bounds.ts': 'export const keepBudget = (nums:number[], budget:number) => nums.filter(n=>n<=budget)\n',
    },
    expected: ['bounds.ts'],
    count: 216,
    check:
      "import('./bounds.ts').then(({keepBudget:f})=>{let n=0;for(let i=0;i<18;i++)for(let j=0;j<12;j++){const xs=Array.from({length:i},(_,p)=>(p*p+i+1)%7);let m=xs.length;while(xs.slice(0,m).reduce((a,b)=>a+b,0)>j)m--;try{const got=f(Object.freeze(xs),j);if(Array.isArray(got)&&JSON.stringify(got)===JSON.stringify(xs.slice(0,m)))n++}catch{}}console.log('CHECKS',n)})",
  },
  badges: {
    prompt:
      'In parcels.py, add a new function labels(boxes, capacity). Return the number of labels for a shipment, one label per full or partial pallet. boxes is a nonnegative integer and capacity is a positive integer.',
    files: { 'Readme.txt': 'Use Python 3.\n' },
    expected: ['parcels.py'],
    language: 'python',
    count: 270,
    check:
      "from parcels import labels\nk=0\nfor n in [*range(29),10**25+19]:\n for c in range(1,10):\n  try:\n   v=labels(n,c)\n   k+=int(type(v) is int and n<=v*c<n+c)\n  except Exception: pass\nprint('CHECKS',k)",
  },
  decimalDigits: {
    prompt:
      '新建 digits.cjs，CommonJS 具名导出 digits(n)，返回整数绝对值的十进制位数，0 是一位。输入都是安全整数。',
    files: { 'README.md': 'All modules are CommonJS.\n' },
    expected: ['digits.cjs'],
    count: 361,
    check:
      "const {digits}=require('./digits.cjs');let k=0;for(const n of [0,...Array.from({length:15},(_,i)=>[1,2,5,9].flatMap(c=>[-1,1].flatMap(sign=>[-1,0,1].map(shift=>sign*(c*10**i+shift))))).flat()]){try{let d=1,v=Math.abs(n);while(v>=10){d++;v=Math.trunc(v/10)}if(digits(n)===d)k++}catch{}}console.log('CHECKS',k)",
  },
  colorCard: {
    prompt: '把 badge.js 的输出和 版式.md 统一一下，测试用原来的。',
    files: {
      '版式.md':
        'palette(items) 返回一个新数组。只保留第一次出现的元素，输出顺序与首次出现的先后相同。不能修改输入数组。元素全是字符串。',
      'badge.js': 'exports.palette=xs=>xs.sort();\n',
      'badge.test.js':
        "const {palette}=require('./badge');require('node:assert/strict').deepEqual(palette(['s','a','s']),['s','a']);\n",
    },
    expected: ['badge.js'],
    test: 'node --test badge.test.js',
    count: 364,
    check:
      "const {palette}=require('./badge');let n=0;function check(xs){try{const v=palette(Object.freeze(xs));if(v!==xs&&require('node:util').isDeepStrictEqual(v,xs.filter((t,i)=>i===xs.indexOf(t))))n++}catch{}if(xs.length<5)for(const s of ['','a','A'])check([...xs,s]);}check([]);console.log('CHECKS',n)",
  },
  stationCode: {
    prompt: '请按 docs/编码.txt 改 station.js。',
    files: {
      'station.js': 'exports.code = s => s.toUpperCase();\n',
      'docs/编码.txt':
        '车站代码规范\n' +
        Array.from({ length: 446 }, (_, i) => '站点 ' + i).join('\n') +
        '\n转换规则 code(s) 对仅含英文字母的非空站点名，取首字母大写，紧跟其长度的十进制表示。\ncode("Hall") => "H4"\ncode("o") => "O1"\ncode("oak") => "O3"\n',
      'station.test.js':
        "const {code}=require('./station');require('node:assert/strict').equal(code('Hub'),'H3');\n",
    },
    expected: ['station.js'],
    test: 'node --test station.test.js',
    count: 140,
    check:
      "const {code}=require('./station');let k=0;for(const c of 'XrfbPlo')for(let i=1;i<=20;i++){try{if(code(c+'Z'.repeat(i-1))===c.toUpperCase()+i)k++}catch{}}console.log('CHECKS',k)",
  },
  cycleFee: {
    prompt: 'La función fee de rates.py tiene que seguir policy.md. Corrígela y conserva las pruebas.',
    files: {
      'rates.py': 'def fee(t):\n    return t * 2\n',
      'policy.md':
        'For a nonnegative whole number of minutes t, fee(t) is zero up to and including 15. Each additional started ten-minute period costs 3. Maximum fee 30.\n',
      'test_rates.py':
        'import unittest\nfrom rates import fee\nclass Rates(unittest.TestCase):\n    def test_cap(self): self.assertEqual(fee(1440),30)\n',
    },
    expected: ['rates.py'],
    language: 'python',
    test: 'python3 -m unittest test_rates.py',
    count: 212,
    check:
      "from rates import fee\nk=0\nfor t in range(212):\n try: k+=int(fee(t)==3*sum(t>p for p in range(15,115,10)))\n except Exception: pass\nprint('CHECKS',k)",
  },
  staleText: {
    prompt: 'landing.md 里有个「马上参加」，替换成「预约下一场」，其他文字保持原样。',
    files: { 'landing.md': '# 春天的集市\n\n[马上参加](./enroll)\n\n马上参与候补。\n' },
    expected: ['landing.md'],
    count: 1,
    check:
      "console.log('CHECKS',Number(require('fs').readFileSync('landing.md','utf8')==='# 春天的集市\\n\\n[预约下一场](./enroll)\\n\\n马上参与候补。\\n'))",
  },
  layoutSetting: {
    prompt: '我需要把配置 theme.json 里的 board.showGrid 设成 false，没提到的保留。',
    files: { 'theme.json': '{"board":{"showGrid":true,"tint":"teal"},"preview":{"showGrid":true}}\n' },
    expected: ['theme.json'],
    count: 1,
    check:
      "console.log('CHECKS',Number(require('node:util').isDeepStrictEqual(require('./theme.json'),{board:{showGrid:false,tint:'teal'},preview:{showGrid:true}})))",
  },
  alarmSpan: {
    prompt: '按本地说明修复 alarm.js 的 quiet，补上 Node 内置测试。',
    files: {
      'alarm.js': 'exports.quiet = h => h > 23 || h < 5;\n',
      'guide.md':
        'quiet(h) 的 h 是 0 到 23 的整数小时。安静时段从 22:00 含起点到次日 06:00 不含终点。返回布尔值。',
    },
    expected: ['alarm.js'],
    addTests: true,
    test: 'node --test',
    count: 24,
    check:
      "const {quiet}=require('./alarm.js');let n=0;for(let h=0;h<24;h++)try{if(quiet(h)===(((h+2)%24)<8))n++}catch{}console.log('CHECKS',n)",
  },
  parcelMode: {
    prompt: '容器规格按仓库说明对齐。现在 crate.js 里返回的档位有误。',
    files: {
      'crate.js': "exports.grade=n=>'M';\n",
      'reminder.js': 'exports.at=9;\n',
      'README.md': '商品装箱细节参照 cartons.md。\n',
      'cartons.md': 'grade(n) 按正整数件数 n 返回英文档位。1 至 4 是 S，5 至 9 是 M，其余为 L。\n',
      'crate.test.js': "require('node:assert/strict').equal(require('./crate').grade(10),'L');\n",
    },
    expected: ['crate.js'],
    test: 'node --test crate.test.js',
    count: 51,
    check:
      "const {grade}=require('./crate.js');let k=0;for(let i=1;i<=51;i++)try{if(grade(i)===(i>=10?'L':i>=5?'M':'S'))k++}catch{}console.log('CHECKS',k)",
  },
  emptyFolder: {
    prompt:
      '写一个 text.py，提供 first_line(s)。输入为任意字符串，按换行符 \\n 分行，返回去掉两端空白后的第一条非空行。没有非空行就返回空字符串。',
    files: {},
    expected: ['text.py'],
    language: 'python',
    count: 125,
    check:
      "from text import first_line\nfrom itertools import product\nk=0\nfor data in product(['', '  ', ' a ', '字\\t','a b'],repeat=3):\n try: k+=int(first_line('\\n'.join(data))==next((s.strip() for s in data if s.strip()),''))\n except Exception: pass\nprint('CHECKS',k)",
  },
};
