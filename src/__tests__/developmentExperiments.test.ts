// @vitest-environment node
import { it, expect } from 'vitest';
import { measuredDevelopment } from '../../server/developmentExperiments';
import type { Evidence } from '../types/domain';

const receipt = (n: number, source: string): Evidence[] => [
  {
    kind: 'command',
    command: 'project-check',
    id: 'E2',
    label: 'checked',
    ok: true,
    exitCode: 0,
    log: 'ok',
    measurement: {
      id: 'system-v1',
      label: 'work',
      direction: 'min',
      samples: 8,
      value: n,
      feedback: 'fixed inputs ' + n,
    },
  },
  { kind: 'diff', id: 'E1', target: 'a.cpp', label: 'a.cpp', ok: true, log: source },
  { kind: 'diff', id: 'E3', target: 'b.cpp', label: 'b.cpp', ok: true, log: 'unrequested-data' },
];
it('connects successive registered measurements to the real source delta and stable revision', () => {
  const record = measuredDevelopment(['a.cpp']);
  const first = record('initial', receipt(82, 'header\nsearch(1)\nend'), []);
  expect(first?.observations).toHaveLength(1);
  const result = record('revision2', receipt(58, 'header\nsearch(2)\nend'), ['a.cpp', 'b.cpp']);
  expect(result?.observations).toMatchObject([
    { revision: 'initial', value: 82 },
    { revision: 'revision2', value: 58, edits: [{ path: 'a.cpp', before: ['search(1)'], after: ['search(2)'] }] },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/unrequested-data|header/);
  expect(first?.observations).toHaveLength(1);
  expect(record('revision2', receipt(58, 'header\nsearch(2)\nend'), [])?.observations).toHaveLength(2);
});
it('does not compare failed or dissimilar work, mix multiple reports or copy an unverified change', () => {
  const run = measuredDevelopment(['a.cpp']);
  run('a', receipt(1, 'old'), []);
  for (const extra of [
    { ok: false },
    { blocked: true },
    { exitCode: 1 },
    { kind: 'diff' },
    { measurement: undefined },
    { measurement: { ...receipt(5, '')[0].measurement, value: NaN } },
  ]) {
    const e = receipt(2, 'bad');
    expect(run('b', [{ ...e[0], ...extra } as Evidence, e[1]], ['a.cpp'])).toBeUndefined();
  }
  expect(run('b', receipt(3, 'bad'), ['a.cpp'], true)).toBeUndefined();
  expect(run('c', [...receipt(4, 'bad'), ...receipt(0, 'bad')], ['a.cpp'])).toBeUndefined();
  const fresh = run('d', receipt(6, 'good'), ['a.cpp']);
  expect(fresh?.observations.at(-1)?.edits).toBeUndefined();
  for (const changed of [{ id: 'system-v2' }, { label: 'time' }, { samples: 12 }, { direction: 'max' as const }]) {
    const record = measuredDevelopment(['a.cpp']);
    record('a', receipt(1, 'mismatched'), []);
    const e = receipt(9, 'other');
    Object.assign(e[0].measurement!, changed);
    expect(record('b', e, ['a.cpp'])?.observations).toHaveLength(1);
  }
});
it('keeps bounded excerpts and omits unavailable contents, without consulting the current disk', () => {
  const record = measuredDevelopment(['a.cpp']);
  const first = receipt(120, 'sensitive omitted source');
  first[1].truncated = true;
  record('a', first, []);
  const next = record('b', receipt(33, 'replacement'), ['a.cpp']);
  expect(JSON.stringify(next)).not.toMatch(/sensitive|replacement/);
  const larger = record('c', receipt(44, 'verb'.repeat(80000)), ['a.cpp']);
  expect(JSON.stringify(larger).length).toBeLessThan(4000);
  expect(larger?.observations.at(-1)?.edits?.[0].omitted).toBe(true);
});
