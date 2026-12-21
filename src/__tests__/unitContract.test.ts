// @vitest-environment node
import { expect, it } from 'vitest';
import { bindExamples, examplesTool, reviewedResults, resultConflict } from '../../server/unitContract';
import { exampleCommand, validBaseline, type ExampleBaseline, type ModuleCase } from '../../server/moduleChecks';
import { soloGuard } from '../../server/soloProof';

const cases = [
  { args: '[2]', equals: '"open"' },
  { args: '[0]', equals: '"closed"' },
  { args: '[-1]', throws: 'RangeError' },
];
const build = (patch: Record<string, unknown> = {}, file = 'lib/schedule.js') =>
  bindExamples(
    [{ id: 'check', name: 'plan_examples', arguments: { scope: 'standalone', fn: 'status', cases, ...patch } }],
    process.cwd(),
    file,
  );

it('binds one module, typed expected results and host-owned commands before producing code', () => {
  const js = build()!;
  expect(js[0]).toEqual({ file: 'lib/schedule.js', fn: 'status', args: [2], equals: 'open' });
  expect(exampleCommand(js)).toMatch(/^node --test frank-examples-[0-9a-f]+\.test\.cjs$/);
  const py = build({ cases: [...cases.slice(0, 2), { ...cases[2], throws: 'ValueError' }] }, 'schedule.py')!;
  const command = exampleCommand(py);
  expect(command).toMatch(/^python3 -m unittest test_frank_examples_[0-9a-f]+\.py$/);
  const guard = (rows: ModuleCase[]) =>
    soloGuard(
      [
        { id: 'K1', kind: 'diff', target: 'schedule.py' },
        { id: 'K2', kind: 'command', command },
      ],
      'user',
      rows,
      undefined,
      true,
    );
  expect(guard(py)).toMatchObject({ command, cases: py, kind: 'examples', derived: true });
  expect(() => guard(js)).toThrow();
  expect(() => guard(py.slice().reverse())).toThrow();
});

it('rejects invalid or ambiguous test data rather than granting additional permissions', () => {
  for (const fields of [
    { scope: 'not_authorized' },
    { scope: 'needs_project' },
    { fn: 'constructor' },
    { fn: 'x()' },
    { files: ['another.js'] },
    { command: 'node --test' },
    { cases: [] },
    { cases: cases.slice(1) },
    { cases: [...cases, cases[0]] },
    { cases: cases.map((v) => ({ ...v, throws: 'Error' })) },
  ]) {
    expect(build(fields)).toBeUndefined();
  }
  for (const extra of [
    { args: '[1]', equals: 'true', throws: 'Error' },
    { args: '[1]' },
    { args: '[]', throws: 'anything' },
    { args: '[1]', equals: '1e900' },
    { args: '[1]', equals: 'undefined' },
    { args: '1', equals: '"data"' },
    { args: '[9007199254740993]', equals: '1' },
    { args: '[1]', equals: '0', file: 'other.js' },
  ])
    expect(build({ cases: [...cases, extra] })).toBeUndefined();
  expect(build({}, '../lib/schedule.js')).toBeUndefined();
  expect(build({}, 'schedule.py')).toBeUndefined();
  expect(build({}, 'menu.md')).toBeUndefined();
});

it('binds example generation to named interfaces when the user specifies a function', () => {
  const fn = (text: string, creating: boolean, guided: boolean) =>
    (examplesTool(text, creating, guided).parameters.properties as Record<string, { enum?: string[] }>).fn;
  expect(fn('Provide run(a,b) in core.js', true, false).enum).toEqual(['run']);
  expect(fn('Repair merge(x) in lib.py', false, false).enum).toEqual(['merge']);
  expect(fn('Follow the guide', false, true).enum).toBeUndefined();
});

it('admits runnable TypeScript modules but never declarations, JSX or packages as standalone implementations', () => {
  for (const ext of ['ts', 'mts', 'cts']) {
    expect(build({}, 'lib/answer.' + ext)).toHaveLength(3);
    expect(build({}, 'lib/answer.d.' + ext)).toBeUndefined();
  }
  expect(build({}, 'lib/answer.tsx')).toBeUndefined();
  expect(build({}, 'node_modules/dep/a.ts')).toBeUndefined();
});

it('uses available model capacity rather than a fixed character cutoff for a full-scope edit', async () => {
  const { fitsLocalEdit } = await import('../../server/context');
  const model = (n: number) =>
    ({ providerId: 'mock', modelId: 'mock', maxContextTokens: n }) as import('../types/domain').ModelConfig;
  const inputs = [{ path: 'ranges.js', text: '// documented field\n'.repeat(1000) }];
  expect(fitsLocalEdit(model(128000), 'edit', inputs)).toBe(true);
  expect(fitsLocalEdit(model(8192), 'edit', inputs)).toBe(false);
  expect(fitsLocalEdit(model(128000), 'edit', inputs, '异常'.repeat(20000))).toBe(false);
});

it('keeps a single diagnostic bound to the exact original revision, inputs, result shape and mutation contract', () => {
  const rows = build({ unchangedInputs: true })!;
  expect(rows.every((r) => r.unchangedInputs === true)).toBe(true);
  expect(build({ unchangedInputs: 'true' })).toBeUndefined();
  const revision = 'original';
  const baseline: ExampleBaseline = {
    revision,
    command: exampleCommand(rows),
    kinds: ['boolean', 'boolean', 'other'],
    differs: true,
    durationMs: 13,
  };
  expect(validBaseline(baseline, rows, revision)).toBe(true);
  expect(validBaseline(baseline, rows, 'edited')).toBe(false);
  expect(validBaseline(baseline, rows.slice().reverse(), revision)).toBe(false);
  expect(validBaseline(baseline, build()!, revision)).toBe(false);
  expect(validBaseline({ ...baseline, kinds: ['boolean'] }, rows, revision)).toBe(false);
  expect(resultConflict(rows, baseline)).toBe(true);
  const approve = (patch: Record<string, unknown> = {}) =>
    reviewedResults(
      [
        {
          id: 'a',
          name: 'verify_returns',
          arguments: { policy: 'preserve', basis: '', results: ['true', 'false'], ...patch },
        },
      ],
      process.cwd(),
      rows,
      baseline,
      ['函数返回 open 或 closed 两个字符串。'],
    );
  const withLines = (sourceLines: unknown) =>
    reviewedResults(
      [
        {
          id: 'by-line',
          name: 'verify_returns',
          arguments: { policy: 'change', sourceLines, results: ['"open"', '"closed"'] },
        },
      ],
      process.cwd(),
      rows,
      baseline,
      ['根据文档修改。\n', '接口\n返回 “open” 或 “closed”。'],
    );
  expect(withLines([4])).toEqual(rows);
  expect(withLines([1, 4])).toEqual(rows);
  for (const lines of [[], [2], [4, 0], [4, 5], ['4'], [3.1], [4, 4]]) expect(withLines(lines)).toBeUndefined();
  const corrected = approve()!;
  expect(resultConflict(corrected, baseline)).toBe(false);
  expect(corrected).toEqual([{ ...rows[0], equals: true }, { ...rows[1], equals: false }, rows[2]]);
  expect(
    approve({ policy: 'change', basis: '返回 open 或 closed 两个字符串', results: ['"open"', '"closed"'] }),
  ).toEqual(rows);
  for (const patch of [
    { policy: 'unclear' },
    { policy: 'change' },
    { policy: 'change', basis: 'made up' },
    { policy: 'change', basis: '两个字符串' },
    { results: ['"open"', 'false'] },
    { results: ['true'] },
    { results: ['true', 'false', 'false'] },
    { results: ['1e999', 'false'] },
    { command: 'unapproved' },
  ])
    expect(approve(patch)).toBeUndefined();
});

it('binds a protected value to a parameter in the requested interface, never to a workspace path', async () => {
  const { immutableArgument } = await import('../../server/unitContract');
  const request = 'Update queue.js so sorted(xs, count) returns a new list. ';
  expect(immutableArgument(request + 'Do not modify xs.')).toEqual({ fn: 'sorted', position: 0 });
  expect(immutableArgument('修改 queue.js 的 sorted(xs, count)，不要修改 count。')).toEqual({
    fn: 'sorted',
    position: 1,
  });
  for (const restriction of [
    'Do not modify xs or queue.js.',
    'Do not edit anything.',
    'Do not modify xs. Do not change files.',
    'Do not modify xs.txt.',
    'Do not modify XS.',
    'Do not modify xs. Before editing, ask me.',
    'Do not modify xs. Do not run tests.',
    'Do not modify xs?',
    'Read-only. Do not modify xs.',
    '不要修改文件再修改 xs。',
    '不得修改 queue.js。',
    '不要改动 xs，先只看。',
    'Do not modify extra.',
    'Do not modify xs. Also update values(ys).',
  ])
    expect(immutableArgument(request + restriction), restriction).toBeUndefined();
});

it('keeps native JSON arguments and expected values without a second round of parsing', () => {
  const data = [
    { args: [''], equals: '' },
    { args: [false], equals: 'true' },
    { args: [[3, { a: 0 }]], equals: { result: [null, '[]', false, 0] } },
    { args: ['1'], equals: null },
    { args: [1], equals: '1' },
  ];
  expect(build({ cases: data })).toEqual(data.map((row) => ({ ...row, file: 'lib/schedule.js', fn: 'status' })));
  for (const row of [
    { args: [], equals: Number.NaN },
    { args: [{ a: Number.MAX_SAFE_INTEGER + 1 }], equals: '' },
    { args: [1, 2, 3], equals: { a: () => 2 } },
    { args: [], equals: ['z'.repeat(4001)] },
    { args: '["x"]', equals: '"legacy"' },
    { args: [], equals: 0, command: 'no' },
  ])
    expect(build({ cases: [...data, row] })).toBeUndefined();
});

it('binds a native return array to trusted numbered requirements only', () => {
  const rows = build()!;
  const sample = {
    revision: 'a',
    command: exampleCommand(rows),
    differs: true,
    durationMs: 2,
    kinds: ['boolean', 'boolean', 'other'],
  } as ExampleBaseline;
  const verify = (values: unknown[]) =>
    reviewedResults(
      [{ id: 'a', name: 'verify_returns', arguments: { policy: 'change', sourceLines: [1], values } }],
      process.cwd(),
      rows,
      sample,
      ['返回状态文本'],
    );
  expect(verify(['open', 'closed'])).toEqual(rows);
  expect(verify(['open'])).toBeUndefined();
  expect(verify([true, false])).toBeUndefined();
});

it('accepts the entire set of supported runner inputs without dropping suffix cases',()=>{
  const rows=Array.from({length:16},(_,i)=>({args:[i],equals:i%3===0}));
  const accepted=build({cases:rows});
  expect(accepted?.map(({args,equals})=>({args,equals}))).toEqual(rows);
  expect(build({cases:[...rows,{args:[17],equals:false}]})).toBeUndefined();
  expect(build({cases:[...rows.slice(0,12),rows[0]]})).toBeUndefined();
  expect(build({cases:[...rows.slice(0,15),{args:[16],equals:true,throws:'TypeError'}]})).toBeUndefined();
  expect(build({cases:rows.map((row)=>({...row,equals:'m'.repeat(1000)}))})).toBeUndefined();
});
