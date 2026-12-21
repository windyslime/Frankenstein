// @vitest-environment node
import { expect, it } from 'vitest';
import { verifiedReport, submissionDelta } from '../../scripts/evaluation/projectReport';
const goal = { id: 'sample-v2', samples: 64, label: 'rate', direction: 'max' as const };
const valid = { version: 1, id: goal.id, samples: 64, value: 33.25, feedback: '64 complete' };
const result = { command: 'project-check', lines: [JSON.stringify(valid)], durationMs: 3, exitCode: 0 };
it('accepts only a complete report from the registered checker with the matching run and sample count', () => {
  expect(verifiedReport(result, goal)).toMatchObject({
    measurement: { ...goal, feedback: '64 complete', value: 33.25 },
  });
  expect(verifiedReport({ ...result, exitCode: 1 }, goal).measurement).toBeUndefined();
  for (const lines of [
    ['points=45'],
    [...result.lines, ...result.lines],
    ...[
      { ...valid, id: 'oops' },
      { ...valid, value: null },
      { ...valid, samples: 10 },
      { ...valid, version: 2 },
      { ...valid, extra: 'not registered' },
      { ...valid, feedback: 42 },
    ].map((r) => [JSON.stringify(r)]),
  ]) {
    const rejected = verifiedReport({ ...result, lines }, goal);
    expect(rejected.exitCode).not.toBe(0);
    expect(rejected.measurement).toBeUndefined();
  }
});

it('keeps supplied inputs immutable unless the trial pins the full set of editable sources', () => {
  const base = { 'one.py': 'a', 'two.py': 'b', 'brief.md': 'c' };
  const edited = { ...base, 'one.py': 'd' };
  const scope = ['one.py', 'two.py'];
  expect(submissionDelta(base, { ...base, 'index.html': 'd' }).valid).toBe(true);
  expect(submissionDelta(base, edited).valid).toBe(false);
  expect(submissionDelta(base, edited, scope)).toEqual({ valid: true, changed: ['one.py'], altered: ['one.py'] });
  for (const other of [
    base,
    { ...edited, extra: 'd' },
    { ...edited, 'brief.md': 'd' },
    { 'one.py': 'd', 'brief.md': 'c' },
  ]) {
    expect(submissionDelta(base, other, scope).valid).toBe(false);
  }
  for (const bad of [[], ['x'], ['one.py', 'one.py'], ['constructor']])
    expect(() => submissionDelta(base, edited, bad)).toThrow();
});

it('requires exactly the pinned edits and creations in a mixed trial', () => {
  const base = { 'api.py': 'a', 'notes.md': 'b' };
  const final = { ...base, 'api.py': 'c', 'lib/io.py': 'd' };
  const edits = ['api.py'];
  const creates = ['lib/io.py'];
  expect(submissionDelta(base, final, edits, creates)).toEqual({
    valid: true, changed: ['api.py', 'lib/io.py'], altered: ['api.py'],
  });
  for (const other of [
    base, { ...base, 'api.py': 'c' }, { ...final, 'api.py': 'a' }, { ...final, 'notes.md': 'e' },
    { ...final, 'lib/helpers.py': 'f' }, { 'notes.md': 'b', 'lib/io.py': 'd' },
  ]) expect(submissionDelta(base, other, edits, creates).valid).toBe(false);
  for (const invalid of [[], ['api.py'], ['API.py'], ['x', 'x'], ['x', 'X'], ['../x'], ['/x'], ['x//y']])
    expect(() => submissionDelta(base, final, edits, invalid)).toThrow();
  expect(() => submissionDelta(base, final, undefined, creates)).toThrow();
});
