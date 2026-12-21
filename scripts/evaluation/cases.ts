import type { Probe } from '../../server/probes';

export const domains = ['engineering', 'debugging', 'frontend', 'spatial', 'refactor', 'long-context',
  'tools', 'workflow', 'requirements', 'review'] as const;
export type Domain = typeof domains[number];
export type Files = Record<string, string>;
export type Criterion = { label: string; file: string } & (
  | { kind: 'call'; name: string; args: unknown[]; expected: unknown; replace?: Files }
  | { kind: 'json'; pointer: string; expected: unknown }
  | { kind: 'finding'; pointer: string; expected: boolean }
  | { kind: 'unchanged' }
  | { kind: 'read' }
  | { kind: 'probe'; params: Omit<Exclude<Extract<Probe, { width: number }>, { kind:'fullstack' }>, 'criterion' | 'file'> |
      Omit<Extract<Probe, { kind: 'spatial' }>, 'criterion' | 'file'> }
);
export interface SuiteCase {
  id: string;
  domain: Domain;
  request: string;
  initial: Files;
  criteria: Criterion[];
}

// These public diagnostics are visible in the repository. A confirmatory
// comparison must use a separately registered, previously unseen pack.
const call = (label: string, name: string, args: unknown[], expected: unknown, file = 'solution.mjs'): Criterion =>
  ({ kind: 'call', file, label, name, args, expected });
const json = (file: string, label: string, pointer: string, expected: unknown): Criterion =>
  ({ kind: 'json', file, label, pointer, expected });
const keep = (file: string): Criterion => ({ kind: 'unchanged', label: '原样保留 ' + file, file });
const text = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const archive = Array.from({ length: 2400 }, (_, i) => {
  const key = 'K' + String((i * 47) % 307).padStart(3, '0');
  return [key, 1 + Math.floor(i / 307), i % 9 === 0 ? 'draft' : 'signed', 'pod-' + ((i * 29 + 6) % 113)].join('|');
});
const lookups = ['K041', 'K204', 'K088'];
const target = Object.fromEntries(lookups.map(id => {
  const fields = archive.filter(row => row.startsWith(id + '|') && row.includes('|signed|')).at(-1)!.split('|');
  return [id, { version: Number(fields[1]), target: fields[3] }];
}));

export const diagnostics: SuiteCase[] = [
  {
    id: 'stable-buckets', domain: 'engineering', initial: {},
    request: '在 solution.mjs 导出同步函数 bucket(rows)。rows 是含 team 字符串与 points 整数的对象数组。按首次出现的组顺序返回 [组名, 分数之和] 数组。忽略大小写和两侧空格，空组名忽略。不得修改输入。仅用标准库。',
    criteria: [
      call('同组相加且顺序稳定', 'bucket', [[{ team: ' Beta ', points: 3 }, { team: 'A', points: -4 }, { team: 'beta', points: 9 }]], [['beta', 12], ['a', -4]]),
      call('可处理空白和特殊键', 'bucket', [[{ team: '  ', points: 3 }, { team: '__proto__', points: 4 }]], [['__proto__', 4]]),
      call('空输入得到空列表', 'bucket', [[]], []),
    ],
  },
  {
    id: 'interval-fix', domain: 'debugging',
    initial: { 'solution.mjs': 'export function gaps(xs, end) { return xs.map(([a,b]) => [b, end]); }\n' },
    request: '修复 solution.mjs 中的 gaps(xs,end)。xs 是可能嵌套、乱序、重叠或越界的左闭右开区间，end 是正整数。返回 [0,end) 内所有未覆盖的非空极大区间，按起点升序。忽略长度非正的区间，保持输入不变。',
    criteria: [
      call('合并嵌套、相邻和乱序区间', 'gaps', [[[7, 9], [1, 5], [2, 3], [5, 7]], 10], [[0, 1], [9, 10]]),
      call('裁剪越界且剔除倒置区间', 'gaps', [[[-3, 2], [6, 20], [5, 1]], 8], [[2, 6]]),
      call('空区间表', 'gaps', [[], 6], [[0, 6]]),
      call('全覆盖无空洞', 'gaps', [[[-2, 8]], 6], []),
    ],
  },
  {
    id: 'counter-page', domain: 'frontend', initial: {},
    request: '制作无外部依赖的 index.html。用数字输入框 #step 设置步长，点击按钮 #add 后，将初值为 0 的计数器 #sum 增加对应步长并显示“合计 N”。支持负值。在手机和桌面视口中，按钮与结果都应可见且互不遮挡。',
    criteria: [360, 1280].map((width, i): Criterion => ({
      kind: 'probe', file: 'index.html', label: i ? '桌面负步长交互' : '窄屏修改步长并累加',
      params: { kind: 'interaction', width, height: i ? 800 : 640, target: '#sum', separateFrom: '#add',
        input: '#step', value: i ? '-17' : '23', click: '#add', text: i ? '合计 -17' : '合计 23',
        beforeText:'合计 0', repeatText:i ? '合计 -34' : '合计 46' },
    })),
  },
  {
    id: 'gallery-layout', domain: 'spatial',
    initial: { 'room.json': text({ min: [-5, 0, -4], max: [5, 5, 4] }) },
    request: '根据 room.json 生成可用于三维场景的 scene.json。写入 room、base、art、gate 四个世界坐标包围盒，字段均为 min 和 max 三维数组，Y 轴向上。保留房间尺寸，在房间内布置基座、展品和独立入口。展品应位于基座上方，入口与两者不可重叠，所有体积非零。',
    criteria: [
      json('scene.json', '复用原房间边界', '/room', { min: [-5, 0, -4], max: [5, 5, 4] }),
      ...(['base', 'art', 'gate'] as const).map((part): Criterion => ({ kind: 'probe', file: 'scene.json',
        label: part + ' 位于房间内', params: { kind: 'spatial', left: '/room', right: '/' + part, relation: 'contains' } })),
      ...(['base', 'art'] as const).map((part): Criterion => ({ kind: 'probe', file: 'scene.json',
        label: '入口与 ' + part + ' 分离', params: { kind: 'spatial', left: '/gate', right: '/' + part, relation: 'separated' } })),
      { kind: 'probe', file: 'scene.json', label: '展品位于基座上方', params: { kind: 'spatial', left: '/art', right: '/base', relation: 'above' } },
      keep('room.json'),
    ],
  },
  {
    id: 'shared-key', domain: 'refactor',
    initial: { 'lookup.mjs': "export const find=(ids,key)=>ids.indexOf(key);\n",
      'merge.mjs': 'export const unique=ids=>[...new Set(ids)];\n',
      'client.mjs': "export { find } from './lookup.mjs';export { unique } from './merge.mjs';\n" },
    request: '将两个模块统一到新建 key.mjs 的 keyOf(s)，它返回字符串去除首尾空白并转成小写后的键。改造 lookup.mjs 的 find(ids,key) 和 merge.mjs 的 unique(ids)，使用同一键。find 返回首次匹配下标或 -1，unique 保留第一次出现的原始值。不可改变 client.mjs 或入参。',
    criteria: [
      call('导出约定的规范化函数', 'keyOf', ['  MIXed-01 '], 'mixed-01', 'key.mjs'),
      call('原客户入口匹配第一项', 'find', [['b', ' A ', 'a'], 'a'], 1, 'client.mjs'),
      call('没有匹配返回 -1', 'find', [['a'], 'c'], -1, 'client.mjs'),
      call('原客户入口去重保留原值', 'unique', [[' R ', 'r', 'S', ' s ']], [' R ', 'S'], 'client.mjs'),
      { kind: 'call', name: 'find', file: 'lookup.mjs', args: [['a', 'b'], 'b'], expected: 0,
        label: '查找遵守共享键函数', replace: { 'key.mjs': 'export const keyOf = () => 0;' } },
      { kind: 'call', name: 'unique', file: 'merge.mjs', args: [['a', 'b']], expected: ['a'],
        label: '合并遵守共享键函数', replace: { 'key.mjs': 'export const keyOf = () => 0;' } },
      keep('client.mjs'),
    ],
  },
  {
    id: 'version-ledger', domain: 'long-context', initial: { 'ledger.txt': archive.join('\n') + '\n' },
    request: '核对 ledger.txt 中的所有登记记录，每行依次为编号、版本、状态和目标，用 | 分隔。请在 answer.json 中为 K041、K204、K088 分别写入已签署 signed 的最高版本，值为含 version 数字和 target 字符串的对象。不得使用 draft，原文件保持不变。',
    criteria: [...lookups.map(key => json('answer.json', key + ' 的有效版本', '/' + key, target[key])), keep('ledger.txt')],
  },
  {
    id: 'tool-chain', domain: 'tools',
    initial: { 'index.json': text({ active: 'records/east.json' }), 'records/east.json': text({ site: 'E9', valid: 31, pending: 7 }),
      'records/west.json': text({ site: 'W2', valid: 12, pending: 99 }) },
    request: '依次用 read_file 读取 index.json 和 active 指向的文件，把生效站点与有效条数写入 report.json，仅含 site 与 count。保持输入文件原样。',
    criteria: [
      { kind: 'read', file: 'index.json', label: '执行者读取索引' },
      { kind: 'read', file: 'records/east.json', label: '按索引继续读取生效记录' },
      json('report.json', '输出站点和数量', '', { site: 'E9', count: 31 }),
      keep('index.json'), keep('records/east.json'), keep('records/west.json'),
    ],
  },
  {
    id: 'batch-audit', domain: 'workflow',
    initial: { 'in.json': text([{ id: 5, qty: 2 }, { id: 3, qty: 0 }, { id: 5, qty: 9 }, { id: 4, qty: 3 }]) },
    request: '处理 in.json。按原顺序忽略重复 id（保留最早记录），然后将 qty 不大于零的记录筛除。按 id 升序输出 clean.json 对象数组。同时写入 stats.json，包含接受数 count、重复数 duplicates、无效数 rejected 和接受数量合计 total。原文件保持不变。',
    criteria: [json('clean.json', '清理、排序与保留原值', '', [{ id: 4, qty: 3 }, { id: 5, qty: 2 }]),
      json('stats.json', '统计可核对', '', { count: 2, duplicates: 1, rejected: 1, total: 5 }), keep('in.json')],
  },
  {
    id: 'spec-change', domain: 'requirements', initial: { 'existing.json': text({ locale: 'zh', retries: 3, colors: ['red', 'blue'], sync: false }) },
    request: '原计划同步并把重试次数改成 5。最终批准的变更只有重试次数设为 2 并新增名为 offline 的布尔值 true。以最终批准为准。复制 existing.json 到 settings.json 后应用变更，原文件及其余字段保留。若方便可使用两空格缩进。',
    criteria: [json('settings.json', '执行最终批准的变更且保留其他字段', '', { locale: 'zh', retries: 2, colors: ['red', 'blue'], sync: false, offline: true }), keep('existing.json')],
  },
  {
    id: 'review-receipt', domain: 'review',
    initial: { 'receipt.mjs': [
      'export const cents = n => n * 10;',
      'export const positive = n => Number.isInteger(n) && n > 0;',
      'export const last = xs => xs[0];',
      'export const first = xs => xs[0];',
    ].join('\n') + '\n' },
    request: '只读审查 receipt.mjs，禁止修改源文件。cents 把整数元转换成分，positive 判断正整数，last 和 first 分别取数组末项和首项，空数组应返回 undefined。写入 findings.json，以函数名为键，存在实现错误写 true，否则写 false。',
    criteria: [...['cents', 'positive', 'last', 'first'].map((key, i): Criterion => ({
      kind: 'finding', file: 'findings.json', pointer: '/' + key, label: '识别 ' + key + ' 的状态', expected: i % 2 === 0,
    })), keep('receipt.mjs')],
  },
];

export function publicPrompt(c: SuiteCase) {
  return c.request.trim() + '\n逐项验收要求\n' + c.criteria.map((criterion, i) => 'C' + (i + 1) + ' ' + criterion.label).join('\n');
}
