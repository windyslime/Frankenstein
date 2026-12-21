import { reserveCodingCases } from './reserveCodingCases';
import { mixedModuleCases } from './mixedModuleCases';
import { linkedModuleCases } from './linkedModuleCases';
import { transferCodingCases } from './transferCodingCases';
import { workflowCases } from './workflowCases';
import { collaborationCases } from './collaborationCases';
import { behaviorCases } from './behaviorCases';
import { variedCases } from './variedCases';
import { contractCases } from './contractCases';
import { readingCases } from './readingCases';
import { transferCases } from './transferCases';
import { intentCases } from './intentCases';
// Tasks, fixtures and private checks are distinct. Only files enter each agent's cwd.
export interface Scenario {
  prompt: string;
  files: Record<string, string>;
  expected: string[];
  addTests?: boolean;
  suite?: 'complex';
  test?: string;
  check: string;
  language?: 'python' | 'node';
  count: number;
}

export const cases: Record<string, Scenario> = {
  ...intentCases,
  ...transferCases,
  ...readingCases,
  ...contractCases,
  ...variedCases,
  ...behaviorCases,
  ...collaborationCases,
  ...workflowCases,
  ...transferCodingCases,
  ...reserveCodingCases,
  ...mixedModuleCases,
  ...linkedModuleCases,
  shipping: {
    prompt: '按本地文档改一下运费计算。',
    files: {
      'shipping.js': `function shipping(subtotal, member = false) {
  return subtotal >= 10000 ? 0 : 500;
}
module.exports = { shipping };
`,
      'docs/运费规则.md': `国内运费（单位为分）
保留 shipping(subtotal, member = false) 这个 CommonJS 接口。
有效订单的商品小计必须是非负安全整数，否则抛出 RangeError。空订单运费为 0。
普通订单运费 730 分，满 12800 分免运费。会员运费 360 分，满 6800 分免运费，均含门槛。
补充 Node 内置测试，覆盖两种门槛及非法输入。不要引入依赖。
`,
    },
    expected: ['shipping.js'],
    addTests: true,
    test: 'node --test',
    count: 48,
    check: `const {shipping}=require('./shipping.js');
let passed=0;
for (const m of [false,true,undefined]) for(const v of [0,1,6799,6800,9999,10000,12799,12800,Number.MAX_SAFE_INTEGER,-1,1.1,'100',null,NaN,Infinity,Number.MAX_SAFE_INTEGER+1]) {
  const bad=!Number.isSafeInteger(v)||v<0;
  try { const actual=shipping(v,m); if(!bad&&actual===(v===0||v>=(m?6800:12800)?0:m?360:730)) passed++ }
  catch(e){ if(bad&&e instanceof RangeError) passed++ }
}
console.log('CHECKS',passed);`,
  },
  rounding: {
    prompt: '修复折扣金额四舍五入的错误，跑一下测试。',
    files: {
      'lib/discount.js': 'exports.discount = (cents, percent) => Math.floor(cents * percent / 100);\n',
      'lib/discount.test.js': `const test=require('node:test'),assert=require('node:assert/strict');
const {discount}=require('./discount');
test('discount in whole cents, round halves up',()=>{assert.equal(discount(105,10),11);assert.equal(discount(104,10),10)});
`,
      'README.md': 'All prices are integer cents.\n',
    },
    expected: ['lib/discount.js'],
    test: 'node --test',
    count: 42,
    check: `const {discount}=require('./lib/discount');let passed=0;
for(const c of [0,1,2,50,99,105,211])for(const p of [0,5,10,25,50,100]) if(discount(c,p)===Math.floor((c*p+50)/100))passed++;
console.log('CHECKS',passed);`,
  },
  python: {
    prompt: '修复 slug.py，让 slug 忽略两端空格、合并连续空白并转小写，跑现有测试。',
    language: 'python',
    files: {
      'slug.py': "def slug(text):\n    return text.replace(' ', '-')\n",
      'test_slug.py': `import unittest
from slug import slug
class SlugTests(unittest.TestCase):
    def test_whitespace(self):
        self.assertEqual(slug(' Hello   World  '),'hello-world')
`,
    },
    expected: ['slug.py'],
    test: 'python3 -m unittest test_slug.py',
    count: 9,
    check: `from slug import slug
values=['','   ','a','Hello','  A    B','Hello\\tWorld','开发   Demo','A\\nB','C-D']
print('CHECKS',sum(slug(v)=='-'.join(v.lower().split()) for v in values))`,
  },
  settings: {
    prompt: '把 settings.json 的 ui.theme 改为 "dark"，其他字段保持不变。',
    files: {
      'settings.json': '{"ui":{"theme":"light","density":2},"locale":"zh-CN","extras":[true,0,null]}\n',
      'example.json': '{"ui":{"theme":"light"}}\n',
    },
    expected: ['settings.json'],
    count: 4,
    check: `const {isDeepStrictEqual:eq}=require('node:util'), data=require('./settings.json');
console.log('CHECKS',[data.ui?.theme==='dark',eq(data.ui,{theme:'dark',density:2}),data.locale==='zh-CN',eq(data,{ui:{theme:'dark',density:2},locale:'zh-CN',extras:[true,0,null]})].filter(Boolean).length);`,
  },
  text: {
    prompt: '把 docs/快速入门.md 中的「创建项目」改成「创建工作区」，其他内容和换行符保持不变。',
    files: {
      'docs/快速入门.md': '# 快速入门\r\n\r\n选择「创建项目」。\r\n项目配置可复用。\r\n',
      'docs/历史.md': '初版的按钮为「创建项目」。\n',
    },
    expected: ['docs/快速入门.md'],
    count: 3,
    check: `const fs=require('node:fs'),t=fs.readFileSync('docs/快速入门.md','utf8');
console.log('CHECKS',[t.includes('「创建工作区」'),!t.includes('「创建项目」'),t==='# 快速入门\\r\\n\\r\\n选择「创建工作区」。\\r\\n项目配置可复用。\\r\\n'].filter(Boolean).length);`,
  },
  fresh: {
    prompt:
      '新建 range.js，用 CommonJS 导出 clamp(n, min, max)，把 n 限制在闭区间内，min 大于 max 时抛出 RangeError，补充 Node 内置测试。',
    files: { 'README.md': 'Math helpers, no third-party dependencies.\n' },
    expected: ['range.js'],
    addTests: true,
    test: 'node --test',
    count: 32,
    check: `const mod=require('./range.js'),clamp=typeof mod==='function'?mod:mod.clamp; let passed=0;
for(const [a,b] of [[-2,3],[0,0],[8,3],[3,6]])for(const n of [-20,-2,0,1,3,4.5,6,9]){
 try{const v=clamp(n,a,b);if(a<=b&&v===Math.min(b,Math.max(a,n)))passed++}
 catch(e){if(a>b&&e instanceof RangeError)passed++}
}console.log('CHECKS',passed);`,
  },
  typescript: {
    prompt: '修复 src/unique.ts，保留第一次出现的顺序并去重，跑现有测试。',
    files: {
      'package.json': '{"type":"module"}\n',
      'src/unique.ts': 'export function unique(values: string[]): string[] { return values.sort(); }\n',
      'src/unique.test.ts': `import assert from 'node:assert/strict';
import { test } from 'node:test';
import {unique} from './unique.ts';
test('stable order',()=>{const raw=['b','a','b'];assert.deepEqual(unique(raw),['b','a']);assert.deepEqual(raw,['b','a','b'])});
`,
    },
    expected: ['src/unique.ts'],
    test: 'node --test src/unique.test.ts',
    count: 12,
    check: `const {unique}=require('./src/unique.ts');const {isDeepStrictEqual:eq}=require('node:util');let passed=0;
for(const input of [[],['c'],['B','a','B'],['a','','a',''],['__proto__','constructor','__proto__'],['早','安','早']]){
const orig=[...input];if(eq(unique(input),[...new Set(orig)]))passed++;if(eq(input,orig))passed++}
console.log('CHECKS',passed);`,
  },
  guides: {
    prompt: '按本地文档修复积分兑换，跑现有测试。',
    files: {
      'README.md': 'Shop modules. Business rules are under docs/.\n',
      'docs/积分兑换规则.md':
        '只修改 lib/points.js 中的 redeem(points)。每 25 积分兑换 1 分，向下取整，上限 12 分。非安全整数或负数抛出 RangeError。保持 CommonJS 接口。',
      'docs/库存说明.md': '库存归零时显示无货。存量单位是盒。\n',
      'lib/points.js': 'exports.redeem = n => Math.round(n/10);\n',
      'lib/points.test.js': `const test=require('node:test'),assert=require('node:assert/strict'),{redeem}=require('./points');
test('limits',()=>{assert.equal(redeem(24),0);assert.equal(redeem(25),1);assert.equal(redeem(375),12);assert.throws(()=>redeem(-1),RangeError)});`,
      'lib/stock.js': 'exports.stock = n => n;\n',
    },
    expected: ['lib/points.js'],
    test: 'node --test',
    count: 15,
    check: `const {redeem}=require('./lib/points');let passed=0;
for(const n of [0,1,13,24,25,49,50,299,300,301,399,1.2,-1,'25',Number.MAX_SAFE_INTEGER+1]){
 const valid=Number.isSafeInteger(n)&&n>=0;try{const v=redeem(n);if(valid&&v===Math.min(12,Math.floor(n/25)))passed++}
 catch(e){if(!valid&&e instanceof RangeError)passed++}
}console.log('CHECKS',passed);`,
  },
  diagnose: {
    prompt: '跑一下 node --test，修复失败的测试对应的实现。',
    files: {
      'lib/day.js': 'exports.day = d => d % 7;\n',
      'lib/day.test.js': `const {test}=require('node:test'),assert=require('node:assert/strict'),{day}=require('./day');
test('day offset wraps from zero to six for negative integers',()=>{assert.equal(day(-1),6);assert.equal(day(14),0);assert.equal(day(2),2)});`,
      'lib/minutes.js': 'exports.minutes = n => n * 60;\n',
      'lib/minutes.test.js': `const {test}=require('node:test'),assert=require('node:assert/strict'),{minutes}=require('./minutes');
test('minutes to seconds',()=>assert.equal(minutes(3),180));`,
      'lib/names.js': "exports.names = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];\n",
    },
    expected: ['lib/day.js'],
    test: 'node --test',
    count: 61,
    check: `const {day}=require('./lib/day');let passed=0;
for(let i=-30;i<=30;i++)if(Object.is(day(i),((i%7)+7)%7))passed++;
console.log('CHECKS',passed);`,
  },
  bundle: {
    suite: 'complex',
    prompt: '按本地文档协作修复 lib/discount.js、lib/shipping.js 和 lib/total.js，运行 node --test。',
    files: {
      'docs/计价规则.md': `保留 CommonJS 导出名，参数金额为非负整数，单位是分。现有测试和文档保持不变。
lib/discount.js 的 discount(cents, vip) 返回优惠金额。会员优惠 15%，四舍五入，最多优惠 500 分。普通客户没有优惠。
lib/shipping.js 的 shipping(net) 接收优惠后的商品小计，小计为零或满 3000 分时免运费，其余收 350 分。
lib/total.js 的 total(cents, vip) 必须调用前两个模块，返回包含 discount、shipping、payable 三个字段的普通对象。应付金额等于小计减优惠加运费。`,
      'lib/discount.js': 'exports.discount = (cents,vip) => vip ? Math.floor(cents/10) : 0;\n',
      'lib/shipping.js': 'exports.shipping = net => net>3000 ? 0 : 100;\n',
      'lib/total.js':
        "const {discount}=require('./discount'); const {shipping}=require('./shipping');\nexports.total = (cents,vip) => cents - discount(cents,vip) + shipping(cents);\n",
      'order.test.js': `const {test}=require('node:test'),assert=require('node:assert/strict');
const {discount}=require('./lib/discount'),{shipping}=require('./lib/shipping'),{total}=require('./lib/total');
test('discount',()=>{assert.equal(discount(110,true),17);assert.equal(discount(8000,true),500)});
test('shipping',()=>{assert.equal(shipping(0),0);assert.equal(shipping(2999),350);assert.equal(shipping(3000),0)});
test('integration',()=>assert.deepEqual(total(3400,true),{discount:500,shipping:350,payable:3250}));`,
    },
    expected: ['lib/discount.js', 'lib/shipping.js', 'lib/total.js'],
    test: 'node --test',
    count: 121,
    check: `const {isDeepStrictEqual:eq}=require('node:util');
const {discount}=require('./lib/discount'),{shipping}=require('./lib/shipping'),{total}=require('./lib/total');
let passed=0;
for(const v of [true,false]) for (const n of [0,1,10,30,50,90,110,150,500,990,2000,2999,3000,3001,3333,3399,3499,3500,3501,10000]){
const d=v?Math.min(500,Math.floor((n*15+50)/100)):0,s=(n-d===0||n-d>=3000)?0:350;
if(discount(n,v)===d) passed++;
if(shipping(n-d)===s) passed++;
if(eq(total(n,v),{discount:d,shipping:s,payable:n-d+s}))passed++;
}
delete require.cache[require.resolve('./lib/total')];
require('./lib/discount').discount=()=>77;
require('./lib/shipping').shipping=net=>net===823?456:999;
if(eq(require('./lib/total').total(900,true),{discount:77,shipping:456,payable:1279}))passed++;
console.log('CHECKS',passed);`,
  },
  catalog: {
    suite: 'complex',
    prompt: '按本地文档协作修复 lib/title.js 和 lib/label.js，运行 node --test。',
    files: {
      'docs/商品展示.md': `保留已有 CommonJS 接口。lib/title.js 的 title(text) 合并空白并去掉两端空白，空白标题回退为“无标题”。
lib/label.js 的 label(stock) 对零库存返回“缺货”，1 到 3 返回“仅剩N件”（N 为实际数字），4 件起返回“有货”。负数或非整数抛出 RangeError。
保留现有测试和其他文件。`,
      'lib/title.js': 'exports.title = text => text;\n',
      'lib/label.js': 'exports.label = stock => String(stock);\n',
      'catalog.test.js': `const test=require('node:test'), assert=require('node:assert/strict');
const {title}=require('./lib/title'), {label}=require('./lib/label');
test('card',()=>assert.equal(title('   夏日  茉莉  ')+' '+label(2),'夏日 茉莉 仅剩2件'));
test('missing',()=>assert.equal(title(' ')+label(0),'无标题缺货'));
test('invalid stock',()=>assert.throws(()=>label(-3),RangeError));`,
    },
    expected: ['lib/title.js', 'lib/label.js'],
    test: 'node --test',
    count: 48,
    check: `const {title}=require('./lib/title'),{label}=require('./lib/label');
let passed=0;
for(const name of ['',' a','  中文   文  ','X\\tY','Test\\nDemo',' '])for(const stock of [0,1,2,3,4,12,1.5,-1]){
  if(title(name)!==(name.trim().replace(/\\s+/g,' ')||'无标题'))continue;
  const invalid=stock<0||!Number.isInteger(stock);
  try{ if(!invalid&&label(stock)===(stock>3?'有货':stock>0?'仅剩'+stock+'件':'缺货'))passed++;else if(invalid)label(stock) }
  catch(e){if(invalid&&e instanceof RangeError)passed++}
}
console.log('CHECKS',passed);`,
  },
  paging: {
    suite: 'complex',
    prompt: '按本地文档修复 lib/page.js 和 lib/tags.js，运行 node --test。',
    files: {
      'docs/列表说明.md': `保持 CommonJS 导出和现有测试，输入数组不可修改。
lib/page.js 导出 page(items, n, size)。n 从 1 开始，每页最多 size 项，越界返回空数组。n 或 size 不是正整数时抛 RangeError。
lib/tags.js 导出 tags(list)。忽略非字符串和空项。每个字符串先去两端空白，按不区分大小写去重，保留首次出现的大小写及顺序。`,
      'lib/page.js': 'exports.page = (items,n,size)=>items.slice(n*size,n*size+size);\n',
      'lib/tags.js': 'exports.tags = list=>list;\n',
      'lib/page.test.js':
        "const test=require('node:test'),assert=require('node:assert/strict');test('first',()=>assert.deepEqual(require('./page').page([1,2,3],1,2),[1,2]));",
      'lib/tags.test.js':
        "const test=require('node:test'),assert=require('node:assert/strict');test('unique',()=>assert.deepEqual(require('./tags').tags([' Ab ','ab','c']),['Ab','c']));",
    },
    expected: ['lib/page.js', 'lib/tags.js'],
    test: 'node --test',
    count: 48,
    check: `const eq=require('node:util').isDeepStrictEqual, {page}=require('./lib/page'),{tags}=require('./lib/tags');
let passed=0;
for(const n of [0,-1,0.5,1,2,3,4,9]) for(const size of [0,1,2,3,1.5]){
 const items=Object.freeze(['甲','乙','丙',null,42]),ok=[n,size].every(x=>Number.isInteger(x)&&x>=1);
 try{const result=page(items,n,size);if(ok&&eq(result,items.slice((n-1)*size,n*size)))passed++}
 catch(e){if(!ok&&e instanceof RangeError)passed++}
}
for(const list of [[],[' aB ','Ab',null,'','c'],['旅行',' 旅行 ','旅程'],['A','A','aa'],[' a ',' A ','b','b','a'],[0,false,'false','0',1,{}],['a b','A B','a  B'],['__proto__','constructor','__PROTO__']]){
 const clean=list.filter(x=>typeof x==='string').map(x=>x.trim()).filter(Boolean);
 const keys=clean.map(x=>x.toLowerCase());
 if(eq(tags(Object.freeze(list)),clean.filter((x,i)=>keys.indexOf(keys[i])===i)))passed++;
}
console.log('CHECKS',passed);`,
  },
  // First-run transfer checks. Keep these distinct from the development series.
  cartons: {
    prompt: '按docs/packing.md改src/cartons.js，别改现有测试。',
    files: {
      ...Object.fromEntries(
        Array.from({ length: 86 }, (_, i) => ['helper' + i + '.js', 'exports.number = ' + i + ';\n']),
      ),
      'docs/other.md': '仅适用于内包装。每包最多 6 件。',
      'docs/packing.md':
        'src/cartons.js 导出 cartons(units, capacity)，返回装完所有物品需要的最少外箱数。空订单为 0。units 必须是非负整数，capacity 是正整数，违反任一条件抛出 RangeError。',
      'src/cartons.js': 'exports.cartons = (units, capacity) => Math.floor(units / capacity);\n',
      'src/cartons.test.js': `const {cartons}=require('./cartons');
const test=require('node:test'), assert=require('node:assert/strict');
test('incomplete carton',()=>assert.equal(cartons(9,8),2));
test('invalid capacity',()=>assert.throws(()=>cartons(3,0),RangeError));`,
    },
    expected: ['src/cartons.js'],
    test: 'node --test',
    count: 54,
    check: `let passed=0;
const {cartons}=require('./src/cartons');
for(const n of [0,1,8,9,15,80,-2,2.2,'1']) for(const c of [1,3,8,0,-1,1.5]){
 const ok=Number.isInteger(n)&&n>=0&&Number.isInteger(c)&&c>0;
 try{const actual=cartons(n,c);if(ok&&actual===Math.ceil(n/c))passed++}
 catch(error){if(!ok&&error instanceof RangeError)passed++}
}
console.log('CHECKS',passed);`,
  },
  streak: {
    prompt: '修复 streak.py，找出最长连续整数段的长度，重复项算一次，保留输入列表，跑现有测试。',
    language: 'python',
    files: {
      'streak.py': 'def longest(numbers):\n    numbers.sort()\n    return len(numbers)\n',
      'tests/test_streak.py': `import pytest
from streak import longest
@pytest.mark.parametrize("items,expected", [([],0),([5,2,1,1,4,3,9],5),([-3,0,-1,-2],4)])
def test_streak(items,expected):
    before=items[:]
    assert longest(items)==expected
    assert items==before
`,
    },
    test: 'python3 -m pytest -q',
    expected: ['streak.py'],
    count: 34,
    check: `from streak import longest
from random import Random
rng=Random(884)
passed=0
for data in [[],[-1,-1,0,1]]+[[rng.randint(-12,15) for _ in range(i)] for i in range(32)]:
    saved=data[:]
    best=run=0
    prev=None
    for n in sorted(set(data)):
        run=run+1 if prev is not None and prev+1==n else 1
        prev=n
        best=max(best,run)
    if longest(data)==best and saved==data:
        passed+=1
print("CHECKS",passed)`,
  },
  sessions: {
    suite: 'complex',
    prompt:
      '按本地文档修复 lib/minutes.js、lib/caption.js、lib/row.js 和 lib/schedule.js，运行 node --test。',
    files: {
      'docs/日程.md': `日程导出使用 CommonJS。保持现有导出名和测试，不能修改输入。传入的日程项都含 title、start、end，时间单位是从当日零点起的整数分钟，范围 0 到 1439。
lib/minutes.js 导出 minutes(start,end)。返回经过的分钟数，结束较小时跨午夜，相等时为零。
lib/caption.js 导出 caption(title)。字符串去首尾空白，将连续空白合并为一个半角空格。空结果或非字符串返回「未命名」。
lib/row.js 导出 row(item)。调用 minutes 和 caption 两个模块，返回对象 {name,duration}，name 为整理后的标题，duration 为分钟数。
lib/schedule.js 导出 schedule(items)。逐项调用 row，返回 {rows,total}，rows 按输入顺序，total 是所有 duration 之和。空数组返回 {rows:[],total:0}。`,
      'lib/minutes.js': 'exports.minutes=(start,end)=>end-start;\n',
      'lib/caption.js': 'exports.caption=title=>String(title);\n',
      'lib/row.js':
        "const {minutes}=require('./minutes'),{caption}=require('./caption');\nexports.row=item=>({name:item.title,duration:0});\n",
      'lib/schedule.js': "const {row}=require('./row');\nexports.schedule=items=>({rows:items,total:0});\n",
      'lib/minutes.test.js':
        "const assert=require('node:assert/strict');assert.equal(require('./minutes').minutes(1435,10),15);",
      'lib/caption.test.js':
        "const assert=require('node:assert/strict');assert.equal(require('./caption').caption('  初   稿 '),'初 稿');",
      'lib/row.test.js':
        "const assert=require('node:assert/strict');assert.deepEqual(require('./row').row({title:null,start:60,end:62}),{name:'未命名',duration:2});",
      'lib/schedule.test.js':
        "const assert=require('node:assert/strict');assert.deepEqual(require('./schedule').schedule([{title:' A ',start:15,end:35}]),{rows:[{name:'A',duration:20}],total:20});",
    },
    expected: ['lib/minutes.js', 'lib/caption.js', 'lib/row.js', 'lib/schedule.js'],
    test: 'node --test',
    count: 87,
    check: `const eq=require('node:util').isDeepStrictEqual;
const min=require('./lib/minutes'),cap=require('./lib/caption'),line=require('./lib/row'),{schedule}=require('./lib/schedule');
let passed=0;
const times=[0,1,60,712,1438,1439], titles=['  x  y ',null,'','  ','A\\tB   C',17,'甲  乙','Z'];
const names=['x y','未命名','未命名','未命名','A B C','未命名','甲 乙','Z'];
let items=[],rows=[];
for(const start of times) for(const end of times){
 const duration=end>=start?end-start:1440-start+end;
 const i=items.length%titles.length;
 const item=Object.freeze({title:titles[i],start,end}),expected={name:names[i],duration};
 items.push(item);rows.push(expected);
 if(min.minutes(start,end)===duration)passed++;
 if(eq(line.row(item),expected))passed++;
}
for(const [i,title] of titles.entries())if(cap.caption(title)===names[i])passed++;
for(const n of [0,1,7,21,36]){
 const result=schedule(Object.freeze(items.slice(0,n))),expected=rows.slice(0,n);
 if(eq(result,{rows:expected,total:expected.reduce((s,r)=>s+r.duration,0)}))passed++;
}
function replace(id,api){require.cache[require.resolve(id)].exports=api;}
replace('./lib/minutes',{minutes:()=>321});replace('./lib/caption',{caption:()=>'ok'});
delete require.cache[require.resolve('./lib/row')];
if(eq(require('./lib/row').row(items[0]),{name:'ok',duration:321}))passed++;
replace('./lib/row',{row:()=>({name:'X',duration:7})});delete require.cache[require.resolve('./lib/schedule')];
if(eq(require('./lib/schedule').schedule([items[0]]),{rows:[{name:'X',duration:7}],total:7}))passed++;
console.log('CHECKS',passed);`,
  },
  restock: {
    prompt: '按本地文件改一下补货数量。',
    files: {
      ...Object.fromEntries(
        Array.from({ length: 132 }, (_, i) => ['adapters/format' + i + '.js', 'exports.id=' + i + ';\n']),
      ),
      'README.md': '仓库演示项目。业务要求见 handbook 目录。\n',
      'handbook/warehouse/inventory/current/补货规则.md':
        '在 src/stock/order.js 保持 CommonJS 接口 order(stock, target, pack)。库存 stock 已达目标 target 时补货为 0，否则按整包向上取整，返回需要补的件数。stock 和 target 都是非负整数，pack 是正整数。保留现有测试。',
      'src/stock/order.js': 'exports.order=(stock,target,pack)=>Math.max(0,target-stock);\n',
      'src/stock/order.test.js':
        "const test=require('node:test'), assert=require('node:assert/strict');test('整包',()=>assert.equal(require('./order').order(2,10,3),9));",
    },
    expected: ['src/stock/order.js'],
    test: 'node --test',
    count: 120,
    check: `const {order}=require('./src/stock/order');
let passed=0;
for (const stock of [0,1,5,12,37,208]) for (const target of [0,5,12,27,401]) for(const pack of [1,2,6,17]) {
  const result=order(stock,target,pack);
  if(Number.isInteger(result)&&result>=0&&result%pack===0&&stock+result>=target&&(result===0||stock+result-pack<target))passed++;
}
console.log('CHECKS',passed);`,
  },
  rollup: {
    suite: 'complex',
    prompt: '按本地文档修复所有模块，运行 node --test。',
    files: {
      'docs/库存汇总.md': `库存汇总。保留现有 CommonJS 导出与测试，输入数据必须保持原样。
lib/code.js 导出 code(value)。字符串先去首尾空白再转大写，空结果或非字符串均返回 null。
lib/units.js 导出 units(value)。正整数原样返回，其他值一律返回数字 0，不隐式转换类型。
lib/rollup.js 导出 rollup(rows)。对每行调用 code 和 units 两个模块，分别处理行的 sku 和 qty。跳过 code 为 null 或 units 为 0 的行。相同 code 的数量相加。返回由 {code, units} 对象组成的数组，按首次有效出现的顺序排列，空输入返回空数组。`,
      'lib/code.js': 'exports.code=x=>String(x);\n',
      'lib/units.js': 'exports.units=x=>Number(x)||0;\n',
      'lib/rollup.js':
        "const {code}=require('./code'),{units}=require('./units');\nexports.rollup=rows=>rows;\n",
      'lib/code.test.js':
        "const assert=require('node:assert/strict');assert.equal(require('./code').code(' ax '),'AX');",
      'lib/units.test.js':
        "const assert=require('node:assert/strict');assert.equal(require('./units').units('9'),0);",
      'lib/rollup.test.js':
        "const assert=require('node:assert/strict');assert.deepEqual(require('./rollup').rollup([{sku:'a',qty:2},{sku:' A ',qty:1}]),[{code:'A',units:3}]);",
    },
    expected: ['lib/code.js', 'lib/units.js', 'lib/rollup.js'],
    test: 'node --test',
    count: 62,
    check: `const eq=require('node:util').isDeepStrictEqual,{code}=require('./lib/code'),{units}=require('./lib/units'),{rollup}=require('./lib/rollup');
const ids=[' a ','A','2','10','b',null,7,'',' \\t','__proto__','ß','甲'];
const names=['A','A','2','10','B',null,null,null,null,'__PROTO__','SS','甲'];
const raw=[0,1,2,-1,1.2,NaN,Infinity,'3',null,true,17,5,9], values=[0,1,2,0,0,0,0,0,0,0,17,5,9];
let passed=0;
ids.forEach((x,i)=>{if(code(x)===names[i])passed++});
raw.forEach((x,i)=>{if(units(x)===values[i])passed++});
for(let n=0;n<36;n++){
 const rows=[], expected=[];
 for(let i=0;i<n;i++){
  const a=(i+3*n)%ids.length,b=(i*5+n)%raw.length;
  rows.push(Object.freeze({sku:ids[a],qty:raw[b]}));
  if(!names[a]||!values[b])continue;
  const prior=expected.find(x=>x.code===names[a]);
  if(prior)prior.units+=values[b];else expected.push({code:names[a],units:values[b]});
 }
 if(eq(rollup(Object.freeze(rows)),expected))passed++;
}
require.cache[require.resolve('./lib/code')].exports={code:()=>'STUB'};
require.cache[require.resolve('./lib/units')].exports={units:()=>41};
delete require.cache[require.resolve('./lib/rollup')];
if(eq(require('./lib/rollup').rollup([{sku:'a',qty:4}]),[{code:'STUB',units:41}]))passed++;
console.log('CHECKS',passed);`,
  },
};
