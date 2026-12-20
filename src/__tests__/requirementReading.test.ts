// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  inspectReading, propose, readingExamples, readingProtocol, readingRepairNote,
} from '../../server/alignment';
import { newBoard } from '../../server/lifecycle';
import { INITIAL_TASKS } from './initialTasks';
import type { TaskRecord } from '../types/domain';

let task: TaskRecord;
let root: string;
const request = '修改 page.html 并补充说明。';

function file(name: string) {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), '');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'frank-reading-'));
  task = structuredClone(INITIAL_TASKS[0]);
  task.workspacePath = root;
  task.stream = [];
  task.runtime = newBoard(task, request, root, 'rev');
  task.runtime.state = 'AwaitingConfirmation';
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const constraints = { browser: 'permitted', commands: 'permitted', network: 'forbidden' };
function draft(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2, what: '修改页面', constraints,
    acceptance: [{ text: '修改 page.html', checks: [{ kind: 'diff', target: 'page.html', operation: 'modify' }] }],
    ...overrides,
  };
}
function align(first: unknown, second: unknown = first) {
  propose(task, request, [JSON.stringify(first), JSON.stringify(second)], '12:00');
}
const last = () => task.stream.at(-1)!;

it('ships minimal legal examples for document, interaction, performance and routing', () => {
  for (const phrase of ['"kind":"document"', '"kind":"interaction"', '"kind":"performance"', '"mode":"standard"']) {
    expect(readingProtocol).toContain(phrase);
  }
  file('shop.html'); file('bench.js'); file('page.html');
  for (const check of [readingExamples.document, readingExamples.interaction, readingExamples.performance]) {
    const text = JSON.stringify({
      schemaVersion: 2, constraints, acceptance: [{ text: '示例', checks: [check] }], question: '',
    });
    expect(inspectReading(text, root)).toMatchObject({ ok: true });
  }
  const routed = draft({
    acceptance: [{ text: '改页面', checks: [{ kind: 'diff', target: 'page.html' }] }],
    routing: readingExamples.routing,
  });
  expect(inspectReading(JSON.stringify(routed), root)).toMatchObject({ ok: true });
});

it('reports specific field paths, keeps a valid sibling, and formats a repair note from that draft only', () => {
  const invalid = draft({ constraints: { ...constraints, browser: 'sometimes' } });
  const valid = { ...draft(), note: '样式保持不变。', acceptance: [
    { text: '修改 page.html', checks: [{ kind: 'diff', target: 'page.html', operation: 'modify' }] },
  ] };
  align(invalid, valid);
  expect(task.brief.openQuestions).toEqual([]);
  expect(last().interview?.options.map(o => o.id)).toContain('confirm');
  expect(task.brief.acceptanceCriteria).toHaveLength(1);

  const checked = inspectReading(JSON.stringify(invalid), root);
  expect(checked.ok).toBe(false);
  if (checked.ok) throw Error('expected invalid');
  expect(checked.issues.map(i => i.path)).toContain('constraints.browser');
  const note = readingRepairNote(JSON.stringify(invalid), checked.issues);
  expect(note).toContain('constraints.browser');
  expect(note).toContain('sometimes');

  // Both invalid: the requirement failure keeps the field-level explanation.
  expect(() => align(invalid, invalid)).toThrow(/constraints\.browser/);
  expect(() => align(invalid, invalid)).toThrow(expect.objectContaining({ cause: 'requirement' }));
});

it('keeps conservative capability limits and only asks when a real check needs the capability', () => {
  const first = draft({ constraints: { browser: 'permitted', commands: 'forbidden', network: 'forbidden' } });
  const second = draft({ constraints: { browser: 'forbidden', commands: 'forbidden', network: 'forbidden' } });
  align(first, second);
  expect(task.brief.openQuestions).toEqual([]);
  expect(task.alignment!.constraints!.browser).toBe('forbidden');
  expect(last().interview?.options.map(o => o.id)).toContain('confirm');

  file('page.html');
  const needsBrowser = draft({
    constraints: { browser: 'permitted', commands: 'forbidden', network: 'forbidden' },
    acceptance: [{ text: '截图', checks: [{ kind: 'browser', entry: 'page.html' }] }],
  });
  const forbids = draft({
    constraints: { browser: 'forbidden', commands: 'forbidden', network: 'forbidden' },
    acceptance: [{ text: '截图', checks: [{ kind: 'browser', entry: 'page.html' }] }],
  });
  align(needsBrowser, forbids);
  expect(task.brief.openQuestions.join('')).toContain('浏览器');
  expect(last().interview?.options).toEqual([]);
});

it('matches anyOf alternatives by their option set, not by group name or criterion wording', () => {
  file('a.js'); file('b.js');
  const options = (name: string, text: string, second = 'node b.js') => draft({
    acceptance: [{ text, checks: [
      { kind: 'command', command: 'node a.js', exitCode: 0, anyOf: name },
      { kind: 'command', command: second, exitCode: 0, anyOf: name },
    ] }],
  });
  align(options('first', '任一检查通过'), options('second', '运行任一检查'));
  expect(task.brief.openQuestions).toEqual([]);
  expect(task.brief.acceptanceCriteria.flatMap(c => c.checks!)).toHaveLength(2);
  expect(last().interview?.options.map(o => o.id)).toContain('confirm');

  const nested = (anyOf: unknown[], extra = {}) => draft({
    acceptance: [{ text: '选一条', checks: [{ anyOf, ...extra }] }],
  });
  const choices = ['node b.js', 'node a.js'].map(command => ({ kind: 'command', command }));
  align(options('first', '任一检查通过'), nested(choices));
  expect(task.brief.openQuestions).toEqual([]);
  expect(task.brief.acceptanceCriteria.flatMap(c => c.checks!)).toHaveLength(2);
  for (const malformed of [nested([]), nested([choices[0]]), nested(choices, { kind: 'document' }),
    nested([...choices, { anyOf: choices }]), nested([...choices, { kind: 'command' }]),
    nested(Array(25).fill(choices[0]))]) {
    expect(inspectReading(JSON.stringify(malformed), root).ok).toBe(false);
  }

  const conflicting = options('alt', '任一检查通过', 'node c.js');
  align(options('alt', '任一检查通过'), conflicting);
  expect(task.brief.openQuestions.join('')).toContain('替代');
});

it('merges strictly stronger equivalent checks but keeps duplicate obligations and distinct targets', () => {
  file('catalog.html'); file('film.html'); file('api.mjs');
  // A plain screenshot is subsumed by a visibility check on the same entry and viewport.
  align(
    draft({ acceptance: [{ text: '截图', checks: [{ kind: 'browser', entry: 'catalog.html', width: 1280, height: 720 }] }] }),
    draft({ acceptance: [{ text: '截图', checks: [{ kind: 'browser', entry: 'catalog.html', width: 1280, height: 720, selector: '#products', assert: 'visible' }] }] }),
  );
  expect(task.brief.acceptanceCriteria.flatMap(c => c.checks!).map(c => c.kind === 'browser' && c.selector))
    .toEqual(['#products']);

  // A replay supersedes a plain screenshot for the same entry in the same criterion.
  const replay = draft({ acceptance: [{ text: '回放', checks: [{ kind: 'replay', entry: 'film.html' }] }] });
  align(replay, { ...replay, acceptance: [{ text: '回放', checks: [
    { kind: 'replay', entry: 'film.html' }, { kind: 'browser', entry: 'film.html' },
  ] }] });
  expect(task.brief.acceptanceCriteria.flatMap(c => c.checks!).map(c => c.kind)).toEqual(['replay']);

  // Two api probes on the same request merge their complementary fields.
  file('catalog.html');
  align(
    draft({ acceptance: [{ text: '状态', checks: [{ kind: 'assertion', probe:
      { kind: 'api', file: 'api.mjs', method: 'GET', url: '/status', status: 200 } }] }] }),
    draft({ acceptance: [{ text: '字段', checks: [{ kind: 'assertion', probe:
      { kind: 'api', file: 'api.mjs', method: 'GET', url: '/status', status: 200, pointer: '/ready', expected: true } }] }] }),
  );
  const api = task.brief.acceptanceCriteria.flatMap(c => c.checks!).find(c => c.kind === 'assertion');
  expect(api).toMatchObject({ probe: { status: 200, pointer: '/ready', expected: true } });
});

it('drops read-only JSON validation commands covered by a structured probe but keeps real commands', () => {
  file('flags.json'); file('spec/run.test.mjs');
  align(
    draft({ acceptance: [{ text: '验证 JSON', checks: [
      { kind: 'assertion', probe: { kind: 'json', file: 'flags.json' } },
      { kind: 'command', command: 'python3 -m json.tool flags.json' },
      { kind: 'command', command: 'jq -e "." flags.json' },
    ] }] }),
  );
  expect(task.brief.acceptanceCriteria.flatMap(c => c.checks!).map(c => c.kind)).toEqual(['assertion']);

  align(draft({ acceptance: [{ text: '验证 JSON', checks: [
    { kind: 'assertion', probe: { kind: 'json', file: 'flags.json' } },
    { kind: 'command', command: 'node --test spec/run.test.mjs' },
  ] }] }));
  expect(task.brief.acceptanceCriteria.flatMap(c => c.checks!).map(c => c.kind).sort()).toEqual(['assertion', 'command']);
});

it('does not merge distinct criteria merely because they touch the same target', () => {
  file('app.js');
  const first = draft({
    acceptance: [
      { text: '只修改入口', checks: [{ kind: 'diff', target: 'app.js' }] },
      { text: '打印 OK', checks: [{ kind: 'diff', target: 'app.js' }] },
    ],
  });
  align(first);
  expect(task.brief.acceptanceCriteria.map(c => c.text)).toEqual(['只修改入口', '打印 OK']);

  const a = draft({ acceptance: [{ text: '修改 app.js', checks: [{ kind: 'diff', target: 'app.js' }] }] });
  const b = draft({ acceptance: [{ text: '修改 app.js 并运行测试', checks: [
    { kind: 'diff', target: 'app.js' }, { kind: 'command', command: 'node test.js' },
  ] }] });
  align(a, b);
  expect(task.brief.acceptanceCriteria.map(c => c.text)).toEqual(['修改 app.js', '修改 app.js 并运行测试']);
});

it('keeps questions blocking and presents optional wording notes separately', () => {
  const clean = draft();
  const wording = { ...clean, note: '两段按两个自然段处理。' };
  align(wording, clean);
  expect(task.brief.openQuestions).toEqual([]);
  expect(last().interview?.options.map(o => o.id)).toContain('confirm');
  expect(last().interview?.question).toContain('备注');

  const sameQuestion = { ...clean, question: '目标格式是 CSV 还是 PDF？' };
  align(sameQuestion, sameQuestion);
  expect(task.brief.openQuestions).toEqual(['目标格式是 CSV 还是 PDF？']);
  expect(last().interview?.options).toEqual([]);

  const protectedQuestion = { ...clean, question: '是否需要把结果写入 README？' };
  align(protectedQuestion, clean);
  expect(task.brief.openQuestions.join('')).toContain('README');
  expect(last().interview?.options).toEqual([]);
});

it('requires two valid readings for alternatives, persistent preferences and global assignments', () => {
  for (const change of [
    { remember: ['补充说明'] },
    { routing: { assignments: [{ slotId: 'left_arm', modelId: 'other', scope: 'global' }] } },
    { acceptance: [{ text: '任选', checks: ['a', 'b'].map(command => ({ kind: 'command', command, anyOf: 'one' })) }] },
    { question: 'May I overwrite the existing config?' },
  ]) {
    align(draft(change), {});
    expect(last().interview?.options).toEqual([]);
  }
});

it('compares complete alternative targets and never lets an optional probe replace a mandatory one', () => {
  const data = (expected: number) => ({ kind: 'assertion', anyOf: 'one', probe: { kind: 'data', file: 'flags.json', pointer: '/v', expected } });
  const make = (value: number) => draft({ acceptance: [{ text: '任选', checks: [
    data(value), { kind: 'document', anyOf: 'one' }, { kind: 'assertion', probe: { kind: 'json', file: 'flags.json' } },
  ] }] });
  align(make(1), make(2));
  expect(last().interview?.options).toEqual([]);
  align(make(1));
  expect(task.brief.acceptanceCriteria.flatMap(c => c.checks!)).toHaveLength(3);
});

it('preserves commands with independent effects or explicit expectations', () => {
  const commands = ['node update.js flags.json', 'jq . flags.json > other.json', 'jq . sub/flags.json', 'jq -e . flags.json'];
  align(draft({ acceptance: [{ text: '检查', checks: [
    { kind: 'assertion', probe: { kind: 'json', file: 'flags.json' } },
    ...commands.map((command, i) => ({ kind: 'command', command, exitCode: i === 3 ? 2 : 0 })),
  ] }] }));
  expect(task.brief.acceptanceCriteria.flatMap(c => c.checks!).filter(c => c.kind === 'command')).toHaveLength(4);
});

it('conservatively resolves unknown vs forbidden network without asking for unused access', () => {
  align(draft(), draft({ constraints: { ...constraints, network: 'unknown' } }));
  expect(task.brief.openQuestions).toEqual([]);
  expect(task.alignment?.constraints?.network).toBe('forbidden');
});

it('does not let an unrelated invalid field erase an explicit capability ban', () => {
  const shot = draft({ acceptance: [{ text: '截图', checks: [{ kind: 'browser', entry: 'page.html' }] }] });
  align({ ...shot, constraints: { ...constraints, browser: 'forbidden' }, routing: { mode: 'bad' } }, shot);
  expect(task.alignment?.constraints?.browser).toBe('forbidden');
  expect(last().interview?.options).toEqual([]);
});

it('describes the missing nested field and does not guess a performance target', () => {
  file('app.js');
  const invalid = draft({ acceptance: [{ text: '计时', checks: [
    { kind: 'assertion', probe: { kind: 'performance', command: 'node app.js', maxMs: 500 } },
  ] }] });
  expect(inspectReading(JSON.stringify(invalid), root)).toMatchObject({
    ok: false, issues: [{ path: 'acceptance[0].checks[0].probe.file' }],
  });
});

it('blocks conflicting data expectations, file operations and timed exit codes', () => {
  const check = (item: unknown) => draft({ acceptance: [{ text: '验证', checks: [item] }] });
  const data = (expected: unknown) => ({ kind: 'assertion', probe: { kind: 'data', file: 'flags.json', pointer: '/x', expected } });
  align(check(data('0')), check(data(0)));
  expect(last().interview?.options).toEqual([]);
  align(check({ kind: 'diff', target: 'f', operation: 'modify' }), check({ kind: 'diff', target: 'f', operation: 'create' }));
  expect(last().interview?.options).toEqual([]);
  align(check({ kind: 'command', command: 'node app.js', exitCode: 2 }),
    check({ kind: 'assertion', probe: { kind: 'performance', file: 'app.js', command: 'node app.js', maxMs: 20 } }));
  expect(last().interview?.options).toEqual([]);
});

it('keeps an explicitly requested validator and avoids adding a second JSON implementation', () => {
  const probe = { kind: 'assertion', probe: { kind: 'data', file: 'items.json', pointer: '/items/0/name', expected: 'Bob' } };
  const command = "jq -e '(.items | type) == \"array\" and .items[0].name == \"Bob\"' items.json";
  const make = (cmd: string) => draft({ acceptance: [{ text: '验证', checks: [probe, { kind: 'command', command: cmd }] }] });
  align(make(command));
  expect(task.brief.acceptanceCriteria[0].checks).toHaveLength(1);
  const json = JSON.stringify(make(command));
  propose(task, '执行 ' + command, [json, json], '12:00');
  expect(task.brief.acceptanceCriteria[0].checks).toHaveLength(2);
  align(make(command.replace('name', 'other')));
  expect(task.brief.acceptanceCriteria[0].checks).toHaveLength(2);
});

it('folds visibility only into the matching static viewport observation, preserving separate screenshots', () => {
  const page = { kind: 'browser', entry: 'page.html', width: 390, height: 844, selector: '#sum', assert: 'visible' };
  const probe = { kind: 'viewport', file: 'page.html', width: 390, height: 844, target: '#sum', separateFrom: '#next' };
  const row = (checks: unknown[]) => ({ text: '实测布局', checks });
  const measure = { kind: 'assertion', probe };
  const base = draft({ acceptance: [row([measure])] });
  const count = () => task.brief.acceptanceCriteria.flatMap(c => c.checks!).filter(c => c.kind === 'browser').length;
  align(base, draft({ acceptance: [row([page, measure])] }));
  expect(count()).toBe(0);
  for (const extra of [{ screenshot: true }, { visualReview: true }, { entry: 'page.html?q=1' },
    { selector: '#other' }, { height: 845 }]) {
    align(base, draft({ acceptance: [row([{ ...page, ...extra }, measure])] }));
    expect(count()).toBe(1);
  }
  align(draft({ acceptance: [row([measure]), { text: '单独截图', checks: [page] }] }));
  expect(count()).toBe(1);
  align(draft({ acceptance: [row([page, { kind: 'assertion', probe: { ...probe, click: '#go', text: 'ok' } }])] }));
  expect(count()).toBe(1);
});

it('scopes partial command consent to a common offline API check and rejects broader checks', async () => {
  const { compileVerification } = await import('../../server/verificationPlan');
  const { freezeRequirement } = await import('../../server/alignment');
  const api = { kind: 'api' as const, file: 'handler.js', method: 'GET' as const, url: '/ping', status: 200 };
  const make = (commands: string, probe = api, more: object[] = []) => draft({
    constraints: { ...constraints, commands },
    acceptance: [{ text: '离线验证', checks: [{ kind: 'assertion', probe }, ...more] }],
  });
  align(make('permitted'), make('unknown', api, [{ kind: 'assertion', probe: { ...api, pointer: '/ok', expected: true } }]));
  expect(task.brief.openQuestions).toEqual([]);
  expect(last().interview?.question).toContain('仅允许已列出的本地接口检查');
  const spec = freezeRequirement(task, 'rev');
  expect(spec.constraints).toMatchObject({ commands: 'permitted', network: 'forbidden', apiOnly: true });
  const plan = compileVerification(spec, {
    verificationCommands: ['node unrelated.js'],
    probes: [{ ...api, criterion: 'C1', url: '/other' }],
  });
  expect(plan.commands).toEqual([]);
  expect(plan.probes).toMatchObject([{ url: '/ping', pointer: '/ok', expected: true }]);
  expect(plan.noCommands).toBe(true);
  for (const other of [make('forbidden'), make('unknown', { ...api, url: '/different' }),
    make('unknown', api, [{ kind: 'command', command: 'node unrelated.js' }])]) {
    align(make('permitted'), other);
    expect(last().interview?.options).toEqual([]);
  }
  align(make('unknown'));
  expect(last().interview?.options).toEqual([]);
});

it('keeps writing research notes separate from questions without losing agreement on quoted preferences', async () => {
  const { freezeRequirement } = await import('../../server/alignment');
  const memo = { remember: ['补充说明'] };
  align(draft({ ...memo, note: ['查阅项目资料', '核实版本'] }), draft({ ...memo, note: '核实版本' }));
  const spec = freezeRequirement(task, 'rev');
  expect(spec.intent.notes).toEqual(['查阅项目资料', '核实版本']);
  expect(spec.remember).toEqual(['补充说明']);
  expect(last().interview?.question).toContain('核实版本');
  align(draft({ ...memo, note: ['查阅项目资料'], question: '哪个文件？' }), draft(memo));
  expect(last().interview?.options).toEqual([]);
  expect(inspectReading(JSON.stringify(draft({ question: [] })), root).ok).toBe(true);
  align(draft({ question: ['哪个文件？', '是否允许联网？'] }), draft());
  expect(task.brief.openQuestions.join('')).toContain('是否允许联网？');
  expect(last().interview?.options).toEqual([]);
  expect(inspectReading(JSON.stringify(draft({ question: [false] })), root).ok).toBe(false);
  expect(inspectReading(JSON.stringify(draft({ note: [false] })), root).ok).toBe(false);
});

it('resolves a mistaken modify flag on a new registered submission before confirmation', () => {
  const submit = '完成并提交 solver.cpp，只改 solver.cpp。';
  const first = draft({acceptance:[{text:'提交 solver.cpp',checks:[{kind:'diff',target:'solver.cpp',operation:'modify'}]}]});
  const second = draft({acceptance:[{text:'编写 solver.cpp',checks:[{kind:'diff',target:'solver.cpp'}]}]});
  const raw = [first,second].map(d=>JSON.stringify(d));
  propose(task,submit,raw,'12:00',undefined,['solver.cpp']);
  expect(task.brief.openQuestions).toEqual([]);
  expect(task.brief.acceptanceCriteria.flatMap(c=>c.checks?.map(k=>k.kind==='diff'&&k.operation)))
    .toEqual(['create','create']);
  expect(last().interview?.question).toContain('初始工作区');
  // Neither the model readings nor the ordinary unregistered workflow was changed.
  propose(task,submit,raw,'12:00');
  expect(task.brief.acceptanceCriteria[0].checks![0]).toMatchObject({operation:'modify'});
});

it('does not turn creation of a registered file into permission to overwrite it', () => {
  file('page.html');
  const text = JSON.stringify(draft({acceptance:[{text:'新建页面',checks:[{kind:'diff',target:'page.html',operation:'create'}]}]}));
  propose(task,'新建 page.html',[text,text],'12:00',undefined,['page.html']);
  expect(last().interview?.options).toEqual([]);
  expect(task.brief.openQuestions.join('')).toContain('已存在');
  expect(task.brief.acceptanceCriteria[0].checks![0]).toMatchObject({operation:'create'});
});
