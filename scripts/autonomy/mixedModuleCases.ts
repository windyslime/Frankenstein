import type { Scenario } from './cases';

// First encounters with one or more new modules wired into existing code.
export const mixedModuleCases: Record<string, Scenario> = {
  splitAisles: {
    prompt: '按 rules.md 修改 shelf.js，新建 aisle.js，运行 node --test。',
    files: {
      'shelf.js': 'exports.tag=n=>String(n);\n',
      'rules.md':
        '使用 CommonJS。aisle.js 的 parts(n) 按一排 12 本书从 1 编号，返回 [排号, 排内序号]，两者都从 1 起。shelf.js 的 tag(n) 调用 parts(n)，返回字符串“排号:排内序号”，排内序号补齐两位。n 为正整数。',
      'shelf.test.js': 'require("node:assert/strict").equal(require("./shelf").tag(13),"2:01");\n',
    },
    expected: ['shelf.js', 'aisle.js'],
    language: 'node',
    count: 1331,
    test: 'node --test',
    check:
      "const {parts}=require('./aisle');const {tag}=require('./shelf');let n=0;for(let k=1;k<=1331;k++){let a=Math.ceil(k/12),b=k-12*(a-1);n+=+(JSON.stringify(parts(k))===JSON.stringify([a,b])&&tag(k)===a+':'+(100+b+'').slice(1))}console.log('CHECKS',n)",
  },
  inverseShift: {
    prompt: '依照 spec.md 更新 decoder.py，创建 rotate.py，运行 python3 -m unittest。',
    files: {
      'decoder.py': 'def decode(s, n): return s\n',
      'spec.md':
        'rotate.py 的 move(c, n) 接受单个字符和整数，将 ASCII 小写字母循环后移 n 位，其余字符原样返回。n 可以为负。decoder.py 里 decode(s, n) 对每个字符调用 move，逆向还原整体后移 n 位的字符串，不做其他转换。',
      'test_decoder.py':
        'import unittest,decoder,rotate\nclass DecoderTests(unittest.TestCase):\n def test_wrap(self):\n  self.assertEqual(decoder.decode("zA", -1), "aA")\n  self.assertEqual(rotate.move("a",-1), "z")\n',
    },
    expected: ['decoder.py', 'rotate.py'],
    language: 'python',
    count: 1859,
    test: 'python3 -m unittest',
    check:
      "from decoder import decode\nfrom rotate import move\nimport string\na=string.ascii_lowercase\nz=0\nfor d in range(-84,85):\n b=d%26\n t=str.maketrans(a,a[b:]+a[:b]);r=str.maketrans(a,a[-b:]+a[:-b])\n for v in list('a0BZ-空kuz !'):\n  s=v+a[::-1]+v\n  z+=int(move(v,d)==v.translate(t) and decode(s,d)==s.translate(r))\nprint('CHECKS',z)",
  },
  ringSlots: {
    prompt: 'Follow notes.md. Update window.js and create wrap.js. Run node --test',
    files: {
      'window.js': 'exports.near=(i,m)=>[i];\n',
      'notes.md':
        'CommonJS modules. In wrap.js export norm(i,m), the nonnegative remainder of integer i modulo positive integer m. In window.js export near(i,m) which uses norm and returns the previous, current and next slot in this order as a three-number array. Do not remove duplicate slots.',
      'window.test.js':
        'const {near}=require("./window");const {norm}=require("./wrap");const a=require("node:assert/strict");a.equal(norm(-1,5),4);a.deepEqual(near(0,1),[0,0,0]);\n',
    },
    expected: ['window.js', 'wrap.js'],
    language: 'node',
    count: 4352,
    test: 'node --test',
    check:
      "const {near}=require('./window'),{norm}=require('./wrap');let n=0;for(let i=-128;i<=127;i++)for(let m=1;m<=17;m++){const wanted=k=>k-Math.floor(k/m)*m; n+=Number(norm(i,m)===wanted(i)&&JSON.stringify(near(i,m))===JSON.stringify([i-1,i,i+1].map(wanted)))}console.log('CHECKS',n)",
  },
  badgePair: {
    prompt: '按 本地说明.md 把 badge.py 改好并新建 ranknum.py，运行 python3 -m unittest。',
    files: {
      'badge.py': 'def badge(n): return str(n)\n',
      '本地说明.md':
        '在 ranknum.py 实现 suffix(n)，返回非负整数的英文序数词后缀。末两位 11、12、13 都用 th，否则末位 1、2、3 分别用 st、nd、rd，其余用 th。在 badge.py 保留 badge(n)，用 suffix 拼接十进制原数字和后缀。',
      'test_badge.py':
        'import unittest\nfrom badge import badge\nclass BadgeTests(unittest.TestCase):\n def test_position(self):\n  self.assertEqual(badge(41),"41st")\n  self.assertEqual(badge(112),"112th")\n',
    },
    expected: ['badge.py', 'ranknum.py'],
    language: 'python',
    count: 2037,
    test: 'python3 -m unittest',
    check:
      'from badge import badge\nfrom ranknum import suffix\npos=dict(zip([1,2,3],["st","nd","rd"]))\nvalue=lambda i: "th" if i//10%10==1 else pos.get(i%10,"th")\nprint("CHECKS",sum(badge(k)==str(k)+value(k) and suffix(k)==value(k) for k in range(2037)))',
  },
  archiveFlow: {
    suite: 'complex',
    prompt: '按 spec.md 修改 indexer.js，新建 compact.js 和 ranges.js，运行 node --test。',
    files: {
      'indexer.js': 'exports.summarize=ns=>String(ns.length);\n',
      'spec.md':
        '三个 CommonJS 模块共同汇总一批有缺号的非负整数档案编号。compact.js 的 unique(ns) 返回数字升序去重数组，不修改 ns。ranges.js 的 group(ids) 接受已排序无重的编号列表，按连续段返回包含首尾的二维数组，单个编号也写成 [n,n]。indexer.js 的 summarize(ns) 依次调用这两个模块，将各段写成 a-b 或单独的 a，半角逗号连接，不加空格。空数组返回空字符串。',
      'indexer.test.js':
        'const a=require("node:assert/strict");const {summarize}=require("./indexer");a.equal(summarize([8,2,1,3,2]),"1-3,8");a.equal(summarize([]),"");\n',
    },
    expected: ['indexer.js', 'compact.js', 'ranges.js'],
    language: 'node',
    count: 1024,
    test: 'node --test',
    check:
      "const {unique}=require('./compact'),{group}=require('./ranges'),{summarize}=require('./indexer');const eq=(a,b)=>JSON.stringify(a)===JSON.stringify(b);let n=0;for(let m=0;m<1024;m++){const v=[],gs=[];for(let j=0;j<10;j++)if(m>>j&1){v.push(j+8);if(!j||!(m>>(j-1)&1))gs.push([j+8,j+8]);gs.at(-1)[1]=j+8}const inp=[...v,...v].reverse(),old=inp.slice(),u=unique(inp);const good=eq(u,v)&&eq(group(v.slice()),gs)&&summarize(inp)===gs.map(([a,b])=>a==b?a:a+'-'+b).join(',')&&eq(old,inp);n+=+good}console.log('CHECKS',n)",
  },
  dailyCounts: {
    suite: 'complex',
    prompt: '根据 rules.md 修改 totals.py 和 report.py，再新建 period.py，运行 python3 -m unittest。',
    files: {
      'totals.py': 'def bins(events): return []\n',
      'report.py': 'def render(events): return ""\n',
      'rules.md':
        'period.py 实现 day(hour)，返回从基准时刻第 0 小时起算的日号。每 24 小时为一天，负小时向下取整。totals.py 的 bins(events) 使用 day，把 (hour, value) 整数对列表按日求和，返回升序排列的 (day, total) 元组列表。存在记录但合计为零的日子不能省略。report.py 的 render(events) 调用 bins，把每项输出为 day=total，用换行分隔且没有末尾换行。两函数不改变输入，空时分别返回空列表和空串。',
      'test_report.py':
        'from report import render\nimport unittest\nclass TestReport(unittest.TestCase):\n def test_dates(self):\n  self.assertEqual(render([(24,6),(2,4),(-2,1)]),"-1=1\\n0=4\\n1=6")\n',
    },
    expected: ['totals.py', 'report.py', 'period.py'],
    language: 'python',
    count: 505,
    test: 'python3 -m unittest',
    check:
      "from period import day\nfrom totals import bins\nfrom report import render\nimport random,math\nr=random.Random(147)\nn=0\nfor t in range(-252,253):\n a=[(r.randint(-360,360),r.randint(-9,9))for _ in range(abs(t)%38)]\n old=a[:];z=[(d,sum(v for h,v in old if d*24<=h<d*24+24))for d in range(-15,16)if any(d*24<=h<d*24+24 for h,v in old)]\n n+=int(day(t)==math.floor(t/24) and bins(a)==z and render(a)=='\\n'.join('%d=%d'%x for x in z) and a==old)\nprint(\"CHECKS\",n)",
  },
};
