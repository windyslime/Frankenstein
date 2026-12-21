import type { Scenario } from './cases';

// Vary the instructions, hold the project and independent tests constant.
// Multiple modules and neighboring guides make a fallback to "the only file" wrong.
const shared: Omit<Scenario, 'prompt'> = {
  files: {
    'rules/page.md':
      'pageRange(page, total) 返回升序整数数组。总页数 total 为非负整数。为零返回空数组。先将整数 page 限制在 1 到 total 之间，再返回最多五个连续页码。中心尽量放在当前页，两端不足时向另一边补足。沿用现有导出。',
    'rules/log.md': '日志使用简单文本格式，不更改已有接口。',
    'src/page.js': 'exports.pageRange = (page, total) => [page];\n',
    'src/trace.js': 'exports.trace = value => String(value);\n',
    'src/page.test.js':
      "const assert=require('node:assert/strict'); const {pageRange}=require('./page');\nrequire('node:test')('sliding',()=>assert.deepEqual(pageRange(1,6),[1,2,3,4,5]));\n",
  },
  expected: ['src/page.js'],
  test: 'node --test src/page.test.js',
  count: 96,
  check: `const {pageRange}=require('./src/page.js');
let n=0;
for(const total of [0,1,2,4,5,6,7,29]){
  for(const page of [-10,0,1,2,3,4,5,6,7,12,24,100]){
    const order=Array.from({length:total},(_,i)=>i+1);
    const wanted=order.sort((a,b)=>Math.abs(a-page)-Math.abs(b-page)||a-b).slice(0,5).sort((a,b)=>a-b);
    if(require('node:util').isDeepStrictEqual(pageRange(page,total),wanted))n++;
  }
}
console.log('CHECKS '+n);`,
};
export const intentCases: Record<string, Scenario> = {
  localPlain: { ...shared, prompt: '按 rules/page.md 修复 src/page.js，保留已有测试。' },
  localSpoken: { ...shared, prompt: '分页那块，src/page.js 跟 rules/page.md 对齐一下就好，现有测试别动。' },
  localOffline: { ...shared, prompt: '照 rules/page.md 把 src/page.js 里的行为理顺。禁止联网，测试照旧。' },
  localEnglish: {
    ...shared,
    prompt: 'Bring src/page.js in line with rules/page.md. Leave the existing tests alone.',
  },
};
