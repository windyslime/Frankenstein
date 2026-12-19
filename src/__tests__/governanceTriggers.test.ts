// @vitest-environment node
import { expect, it } from 'vitest';
import { needsMeta } from '../../server/governance';
import type { CoordinatorPlan } from '../../server/routing';
import type { TaskRecord } from '../types/domain';
import type { RunBoard } from '../types/runtime';
import { INITIAL_TASKS } from './initialTasks';

const board: RunBoard = {
  state: 'Planning', originalRequest: '完成一个小任务', runId: 'run', seq: 1, requirementVersion: 1,
  workspace: '/repo', workspaceRevision: 'rev', startedAt: '', updatedAt: '',
  errors: [], nodes: [], checkpoints: [], warnings: [], assignments: {}, usedMemories: [], sources: [],
};
const plan: CoordinatorPlan = {
  message: '计划', adjustmentRequested: false, continueTask: true, assignments: [], verificationCommands: [],
};
const base: TaskRecord = {
  ...structuredClone(INITIAL_TASKS[0]), id: 'trigger', runtime: structuredClone(board),
  spentCny: 0, budgetCny: 10,
};

it('triggers independent decision review on budget pressure and coordinator switch', () => {
  expect(needsMeta(base, plan)).toBe(false);
  expect(needsMeta({ ...base, spentCny: 6.99 }, plan)).toBe(false);
  expect(needsMeta({ ...base, spentCny: 7 }, plan)).toBe(true);
  expect(needsMeta({ ...base, spentCny: 2, budgetCny: 3 }, plan)).toBe(false);
  expect(needsMeta({ ...base, spentCny: 2.1, budgetCny: 3 }, plan)).toBe(true);
  expect(needsMeta({ ...base, spentCny: 1, budgetCny: 0 }, plan)).toBe(false);
  expect(needsMeta({
    ...base, runtime: { ...structuredClone(board), coordinatorSwitched: true },
  }, plan)).toBe(true);
});
