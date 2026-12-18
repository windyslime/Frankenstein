// @vitest-environment node
import { expect, it } from 'vitest';
import { verifyGrade, repeatability } from '../../scripts/swe-pro/audit';

it('reconciles verifier counts with the verdict and rejects a modified or incomplete record', () => {
  const log = (required: number, passed: number, result: string) =>
    'Required tests: ' + required + '\nPassed tests: 14\nRequired tests that passed: ' + passed +
    '\n\nRESULT: ' + result + '\n';
  expect(verifyGrade(log(10, 10, 'PASSED'), 1)).toEqual({ required: 10, passed: 10 });
  expect(verifyGrade(log(10, 9, 'FAILED'), 0)).toEqual({ required: 10, passed: 9 });
  expect(() => verifyGrade(log(10, 8, 'PASSED'), 1)).toThrow();
  expect(() => verifyGrade(log(10, 10, 'PASSED'), 0)).toThrow();
  expect(() => verifyGrade(log(0, 0, 'PASSED'), 1)).toThrow();
  expect(() => verifyGrade(log(10, 10, 'PASSED') + log(10, 7, 'FAILED'), 0)).toThrow();
  expect(() => verifyGrade('RESULT: FAILED\n', 0)).toThrow();
});

it('keeps repeat counts at the task level and withholds sensitivity estimates until all tasks finish', () => {
  const rows = new Map([
    ['instance_one__one-a', [1, 1, 1, 1, 1]],
    ['instance_one__one-b', [1, 0, 1, 1, 0]],
    ['instance_two__two-c', [0, 0, 0, 0]],
  ]);
  const known = new Set(['instance_one__one-a']);
  const partial = repeatability(rows, known);
  expect(partial.passesPerTask).toEqual([0, 0, 0, 1, 0, 1]);
  expect(partial.sensitivity).toBeNull();
  rows.get('instance_two__two-c')!.push(0);
  const complete = repeatability(rows, known);
  expect(complete.passesPerTask).toEqual([1, 0, 0, 1, 0, 1]);
  expect(complete.sensitivity).toEqual({
    excludingKnownTasks: 3 / 10,
    excludingRepository: { one: 0, two: 8 / 10 },
  });
});
