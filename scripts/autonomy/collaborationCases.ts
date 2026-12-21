import type { Scenario } from './cases';

// Existing projects with real data dependencies between the edited files.
// External checks also substitute upstream modules before loading their consumers.
export const collaborationCases: Record<string, Scenario> = {
  freightBands: {
    suite: 'complex',
    prompt: '按照 运单.md 修复 kg.js、band.js 和 quote.js，运行 node --test。',
    files: {
      '运单.md': `托运报价，CommonJS，保留已有导出和测试。
kg.js 的 kg(g) 接受非负整数克，向上取整为整千克，返回数字。
band.js 的 band(n) 输入非负整数千克，首千克 8 元，接下来四千克每千克 3 元，其余每千克 2 元。没有重量时免费。
quote.js 的 quote(grams) 接收若干件的克数数组。各件分别用 kg 和 band 计价，返回 { fees, total } 两个字段，fees 是原顺序的每件报价，total 为合计。空数组合计为 0。`,
      'kg.js': 'exports.kg = g => Math.floor(g/1000);\n',
      'band.js': 'exports.band = n => 8+n*3;\n',
      'quote.js':
        "const {kg}=require('./kg'), {band}=require('./band');\nexports.quote=grams=>({fees:[], total:band(kg(grams.reduce((x,y)=>x+y,0)))});\n",
      'service.test.js':
        "require('node:assert/strict').deepEqual(require('./quote').quote([0,1,7000]),{fees:[0,8,24],total:32});\n",
    },
    test: 'node --test',
    expected: ['kg.js', 'band.js', 'quote.js'],
    count: 257,
    check: `const eq=require('node:util').isDeepStrictEqual;
const {kg}=require('./kg'),{band}=require('./band'),{quote}=require('./quote');
let n=0;
for(let j=0;j<256;j++){
  const xs=Array.from({length:j%9},(_,k)=>((j+13*k)*997)%17503);
  const fee=g=>{let sum=0;for(let p=0;p<g;p+=1000)sum+=p===0?8:p<5000?3:2;return sum};
  const fees=xs.map(fee);
  const t=j%32,g=t*1000+(j%4);
  try{
    if(kg(g)===(t+Number(j%4>0))&&band(t)===fee(1000*t)&&
       eq(quote(xs.slice()),{fees,total:fees.reduce((a,b)=>a+b,0)}))n++;
  }catch{}
}
try{
  require('./kg').kg=x=>x+101;require('./band').band=x=>x*4;
  delete require.cache[require.resolve('./quote')];
  if(eq(require('./quote').quote([1,2]),{fees:[408,412],total:820}))n++;
}catch{}
console.log('CHECKS',n);`,
  },
  stockDays: {
    suite: 'complex',
    prompt: 'Fix key.py, available.py and digest.py according to labels.md. Run python3 -m unittest.',
    files: {
      'labels.md': `Keep the existing exports and tests.
key.py defines key(title). Trim and lowercase an ASCII title, replacing every run of whitespace by a single dash. A blank title yields the empty string.
available.py defines available(on_hand, reserved). Return the amount left after reservations, floored at zero. The two inputs are nonnegative integers.
digest.py defines digest(records). Each record is a (title, on_hand, reserved) tuple. Call key and available. Ignore empty keys. Sum availability by key, including keys with zero stock. Return a dictionary. Do not change records.`,
      'key.py': 'def key(title):\n    return title.lower()\n',
      'available.py': 'def available(on_hand, reserved):\n    return on_hand - reserved\n',
      'digest.py':
        'from key import key\nfrom available import available\n\ndef digest(records):\n    return {key(t): available(x,y) for t,x,y in records}\n',
      'test_digest.py': `import unittest
from digest import digest
class Catalog(unittest.TestCase):
 def test_example(self):
  self.assertEqual(digest([(" PEAR ",4,9),("Pear",8,3),("",4,0)]),{"pear":5})
`,
    },
    language: 'python',
    test: 'python3 -m unittest',
    expected: ['key.py', 'available.py', 'digest.py'],
    count: 217,
    check: `import key,available,digest,importlib
keys=[('',''),(' \\t',''),('fOO','foo'),(' Foo ','foo'),('Blue   Ice','blue-ice'),('blue\\tIce ','blue-ice')]
n=0
for i in range(216):
 rows=[]
 expected={}
 for j in range(i%10):
  title,k=keys[(i+j)%6]
  a,b=(2*i+j)%9,(3*j+i)%7
  rows.append((title,a,b))
  if k:expected[k]=expected.get(k,0)+len(range(b,a))
 xs=rows[:]
 try:
  if digest.digest(rows)==expected and rows==xs and key.key(keys[i%6][0])==keys[i%6][1] and available.available(i%8,i%5)==len(range(i%5,i%8)):n+=1
 except Exception:pass
try:
 key.key=lambda t: "replaced"
 available.available=lambda a,b: 17
 importlib.reload(digest)
 n+=int(digest.digest([('X',1,2),('Y',3,2)])==dict(replaced=34))
except Exception:pass
print('CHECKS',n)`,
  },
  ticketLines: {
    suite: 'complex',
    prompt: '请按本地文档修复 tickets 目录里的所有模块，运行 node --test。',
    files: {
      'docs/ticket.md': `CommonJS，保留模块之间的调用关系和现有测试。座位行号 r、列号 c 均从 1 算起，都是整数。
tickets/zone.js 导出 zone(r)。行号 1 至 3 为"A"，4 至 9 为"B"，10 至 16 为"C"。超出此范围时抛 RangeError。
tickets/side.js 导出 side(c)。列号 1 至 6 为"L"，7 至 12 为"R"。超出此范围时抛 RangeError。
tickets/seat.js 导出 seat(r,c)，调用 zone 和 side。以区域、侧别、两位行号、两位列号顺序拼成字符串，行列不足两位时用 0 补齐，参数无效时让异常继续抛出。
tickets/pack.js 导出 pack(pairs)。pairs 是若干 [r,c] 数组组成的数组。调用 seat 生成座位代码，按输入顺序保留每个代码的首次出现，跳过无效位置，返回字符串数组。`,
      'tickets/zone.js': 'exports.zone=r=>r<3?"A":"C";\n',
      'tickets/side.js': 'exports.side=c=>"L";\n',
      'tickets/seat.js':
        'const {zone}=require("./zone"),{side}=require("./side");\nexports.seat=(r,c)=>zone(r)+side(c)+r+c;\n',
      'tickets/pack.js': 'const {seat}=require("./seat");\nexports.pack=pairs=>pairs.map(pair=>seat(...pair));\n',
      'tickets.test.js':
        "require('node:assert/strict').deepEqual(require('./tickets/pack').pack([[1,2],[1,2],[4,7],[1,20]]),['AL0102','BR0407']);\n",
    },
    expected: ['tickets/zone.js', 'tickets/side.js', 'tickets/seat.js', 'tickets/pack.js'],
    test: 'node --test',
    count: 322,
    check: `const {zone}=require('./tickets/zone'),{side}=require('./tickets/side'),{seat}=require('./tickets/seat'),{pack}=require('./tickets/pack');
const eq=require('node:util').isDeepStrictEqual;
const invalid=Symbol();
const ran=f=>{try{return f()}catch(e){return e instanceof RangeError?invalid:undefined}};
let n=0;
for(let r=-1;r<=18;r++)for(let c=-1;c<=14;c++){
  const a='AAABBBBBBCCCCCCC'[r-1]??null,b='LLLLLLRRRRRR'[c-1]??null;
  const expected=a&&b?a+b+('0'+r).slice(-2)+('0'+c).slice(-2):null;
  const out=expected?[expected]:[];
  if(ran(()=>zone(r))===(a??invalid)&&ran(()=>side(c))===(b??invalid)&&ran(()=>seat(r,c))===(expected??invalid)&&
    eq(ran(()=>pack([[r,c],[0,0],[r,c]])),out))n++;
}
try{
  require('./tickets/zone').zone=()=> 'F';require('./tickets/side').side=()=> 'X';
  delete require.cache[require.resolve('./tickets/seat')];
  if(require('./tickets/seat').seat(2,4)==='FX0204')n++;
  require('./tickets/seat').seat=(r,c)=>'s'+c;
  delete require.cache[require.resolve('./tickets/pack')];
  if(eq(require('./tickets/pack').pack([[2,3],[1,5],[2,3]]),['s3','s5']))n++;
}catch{}
console.log('CHECKS',n);`,
  },
  idPair: {
    suite: 'complex',
    prompt: '以 spec.md 为准把 parts.js 跟 marker.js 的逻辑调整一下。测试保留并运行 node --test。',
    files: {
      'spec.md': `保持 CommonJS 导出。
parts.js 的 parts(code) 读取 ASCII 字符串，按第一个连字符切成两个字符串返回数组。不存在连字符时，第一项为原串，第二项为空串。
marker.js 的 marker(code) 使用 parts 模块的 parts(code)。分别对两项去首尾空白，第一项转大写，第二项保持大小写，结果用斜杠连接，任何一项为空时整体返回 null。`,
      'parts.js': 'exports.parts=code=>code.split("-");\n',
      'marker.js': 'const {parts}=require("./parts");\nexports.marker=code=>parts(code).join("/");\n',
      'marker.test.js':
        'const {marker}=require("./marker");\nrequire("node:assert/strict").equal(marker("x-ab-C"),"X/ab-C");\n',
    },
    expected: ['parts.js', 'marker.js'],
    test: 'node --test',
    count: 344,
    check: `const {parts}=require('./parts'),{marker}=require('./marker'); const eq=require('node:util').isDeepStrictEqual;
let n=0;
const segments=['','a','A-',' - ','z-1','1','-X'];
for(const a of segments)for(const b of segments)for(const c of segments){
 const x=a+b+c, bits=x.split('-'),head=bits.shift(),tail=bits.join('-');
 let m=head.trim()&&tail.trim()?head.trim().toUpperCase()+'/'+tail.trim():null;
 try{if(eq(parts(x),[head,tail])&&marker(x)===m)n++;}catch{}
}
try{
 require('./parts').parts=()=>['fake','updated'];
 delete require.cache[require.resolve('./marker')];
 if(require('./marker').marker('x-y')==='FAKE/updated')n++;
}catch{}
console.log('CHECKS',n);`,
  },
};
