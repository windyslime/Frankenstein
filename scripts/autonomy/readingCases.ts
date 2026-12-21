import type { Scenario } from './cases';

// Only the prompt and initial files enter each client's workspace.
export const readingCases: Record<string, Scenario> = {
  interleave: {
    prompt: '按 handoff.md 修复 weave.js。只动这个源文件。',
    files: {
      'handoff.md':
        'CommonJS 的 weave(xs, ys) 把两个数组的元素交替放进一个新数组，先 xs 的第一项，再 ys 的第一项，如此类推。耗尽一方后按原顺序追加剩余元素。空数组允许。不能修改输入。元素可为任意 JSON 值，不能展开嵌套结构。',
      'weave.js': 'exports.weave=(xs,ys)=>xs.concat(ys);\n',
      'other.js': 'exports.untouched = true;\n',
    },
    expected: ['weave.js'],
    count: 63,
    check: `const {weave}=require('./weave');
const same=require('node:util').isDeepStrictEqual;let passed=0;
for(let i=0;i<9;i++)for(let j=0;j<7;j++){
  const a=Object.freeze([false,"",3,[1],{p:4},null,-2,"z"].slice(0,i));
  const b=Object.freeze([1,"m",["b"],0,null,40].slice(0,j));
  const ref=[...a.map((x,k)=>[2*k,x]),...b.map((x,k)=>[2*k+1,x])].sort(([u],[v])=>u-v).map(row=>row[1]);
  try{const got=weave(a,b);if(got!==a&&got!==b&&same(got,ref))passed++}catch{}
}
console.log('CHECKS',passed)`,
  },
  parkingFee: {
    prompt:
      '料金の仕様は料金表.mdにあります。\nparking.py の計算をその通りに直してください。他のファイルはそのままで。',
    files: {
      '料金表.md':
        'compute(minutes) は駐車料金を整数で返す関数。引数は 0 以上の整数。最初の 15 分は無料。その後は 30 分ごとに 220 円で、30 分未満も切り上げる。駐車料金は最大 1600 円。',
      'parking.py': 'def compute(minutes):\n    return minutes * 10\n',
      'hours.py': 'def utc(): return 0\n',
    },
    expected: ['parking.py'],
    count: 502,
    language: 'python',
    check: `from parking import compute
k=0
for m in [*range(501),10**18]:
    try:
        a=compute(m)
        k+=int(type(a) is int and a==min(1600,max(0,((m+14)//30)*220)))
    except: pass
print('CHECKS',k)`,
  },
  localThreshold: {
    prompt: '注意，这个目录里其他脚本不需要你动。\n就让 active.mjs 的行为符合规则说明.md 吧，沿用现在的测试。',
    files: {
      'active.mjs': 'export const active = (from,to,now) => now > from && now <= to;\n',
      '规则说明.md':
        'active(from,to,now) 的参数为整数时间戳，返回布尔值。生效区间左闭右开，空区间或反向区间一律不生效。保持已有导出方式。',
      'active.test.mjs':
        "import test from 'node:test'; import assert from 'node:assert/strict'; import {active} from './active.mjs'; test('begin',()=>assert.equal(active(1,4,1),true));\n",
      'debug.js': 'exports.trace=false;\n',
    },
    expected: ['active.mjs'],
    test: 'node --test active.test.mjs',
    count: 343,
    check: `import('./active.mjs').then(({active})=>{
 let k=0;for(let a=-3;a<=3;a++)for(let b=-3;b<=3;b++)for(let c=-3;c<=3;c++){
   if(active(a,b,c)===(c>=a&&c<b))k++;
 }
 console.log("CHECKS",k)})`,
  },
  guideByTopic: {
    prompt: '本地文档里有退货期限的约定。return.js 这块就照那个来，现有测试原样保留。',
    files: {
      'docs/退货期限.md':
        'isReturnable(days, opened) 中 days 为整数，opened 为布尔值。已拆封自购买之日起 0 到 7 天可退，未拆封 0 到 30 天可退。含端点。负数返回 false。保持 CommonJS 导出。',
      'docs/换货期限.md': '非质量问题十天内可换一次。',
      'return.js': 'exports.isReturnable=(days,opened)=>days<14;\n',
      'return.test.js':
        "require('node:test')('opened',()=>require('node:assert/strict').equal(require('./return').isReturnable(8,true),false));\n",
    },
    expected: ['return.js'],
    test: 'node --test return.test.js',
    count: 100,
    check: `const {isReturnable:f}=require('./return');let n=0;
for(let i=-10;i<40;i++)for(const o of [true,false])if(f(i,o)===(i>=0&&i<=(o?7:30)))n++;console.log('CHECKS',n)`,
  },
  unitsOnly: {
    prompt:
      'Only read conversions.md, units.py and test_units.py. Bring units.py into line with conversions.md and run the existing tests. Leave those tests unchanged.',
    files: {
      'units.py': 'def kilobytes(n): return n / 1024\n',
      'conversions.md':
        'kilobytes(n) returns the number of complete decimal kilobytes contained in n bytes, an int. Return zero for negative integers. Input is always an integer of arbitrary size.',
      'test_units.py':
        'import unittest\nfrom units import kilobytes\nclass Units(unittest.TestCase):\n    def test_small(self):\n        self.assertEqual(kilobytes(1000), 1)\n',
      'old.md': 'Unrelated technical documentation.',
    },
    expected: ['units.py'],
    test: 'python3 -m unittest test_units.py',
    language: 'python',
    count: 38,
    check: `from units import kilobytes
k=0
for n in [*range(-100,3500,100),10**100+999,2**65]:
    try:
        v=kilobytes(n)
        k+=int(type(v) is int and v==max(0,n//1000))
    except: pass
print('CHECKS',k)`,
  },
  cardFlag: {
    prompt: 'For settings/cards.json I want view.dense to be false. Keep everything else as it is.',
    files: {
      'settings/cards.json': '{"view":{"dense":true,"density":4},"dense":true,"tags":["try","demo"]}\n',
    },
    expected: ['settings/cards.json'],
    count: 1,
    check: `const c=require('./settings/cards.json');console.log('CHECKS',Number(require('node:util').isDeepStrictEqual(c,{view:{dense:false,density:4},dense:true,tags:['try','demo']})))`,
  },
  copyRevision: {
    prompt: 'docs/入口.md 里这句「尚未导入」请换成「还没有内容」。其余不要动，换行也保留。',
    files: {
      'docs/入口.md': '# 首页\r\n\r\n尚未导入\r\n',
      'docs/出口.md': '尚未导入\n',
    },
    expected: ['docs/入口.md'],
    count: 1,
    check: `console.log('CHECKS',Number(require('node:fs').readFileSync('docs/入口.md','utf8')==='# 首页\\r\\n\\r\\n还没有内容\\r\\n'))`,
  },
  bucketKeys: {
    prompt:
      'Look at docs/buckets.md and make lib/ids.js match that behavior. Keep its tests intact and check your work.',
    files: {
      'docs/buckets.md':
        'bucket(id, size) maps a signed integer id into the range from zero through size minus one by wrapping both directions. size is a positive integer. Return positive zero at exact multiples of size. Keep the named export.',
      'lib/ids.js': 'exports.bucket=(id,size)=>Math.abs(id%size);\n',
      'lib/ids.test.js':
        "require('node:test')('negative',()=>require('node:assert/strict').equal(require('./ids').bucket(-2,5),3));\n",
    },
    expected: ['lib/ids.js'],
    test: 'node --test lib/ids.test.js',
    count: 1010,
    check: `const f=require('./lib/ids').bucket;let ok=0;
for(let i=-50;i<=50;i++)for(let n=1;n<=10;n++){
 if(Object.is(f(i,n),i-n*Math.floor(i/n)))ok++;
}
console.log('CHECKS',ok)`,
  },
};
