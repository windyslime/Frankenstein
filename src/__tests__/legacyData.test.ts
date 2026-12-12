import { expect, it } from 'vitest';
import { INITIAL_MODELS } from './models';
import { INITIAL_TASKS } from './initialTasks';
import { createEmptyRig } from '../data/anatomicalSlots';
import { cleanCatalog, cleanTask } from '../data/legacyData';

it('keeps synced and custom models with the same names, including live assignments', () => {
  const synced = { ...INITIAL_MODELS[0], id: 'gateway:claude-opus-4-6', providerId: 'gateway' };
  const custom = { ...INITIAL_MODELS[1], id: 'model-123' };
  const rigSlots = createEmptyRig();
  Object.assign(rigSlots.head, { modelId: synced.id, backupModelId: INITIAL_MODELS[0].id, locked: true });
  Object.assign(rigSlots.eyes, { modelId: INITIAL_MODELS[1].id, backupModelId: custom.id, locked: true });
  const result = cleanCatalog({ providers: [], models: [...INITIAL_MODELS, synced, custom], rigSlots });
  expect(result.models).toEqual([synced, custom]);
  expect(result.rigSlots.head).toMatchObject({ modelId: synced.id, backupModelId: null, locked: true });
  expect(result.rigSlots.eyes).toMatchObject({ modelId: null, backupModelId: custom.id, locked: false });
});

it('removes only seed history, keeping subsequent user messages, real tool evidence and costs', () => {
  for (const demo of INITIAL_TASKS) expect(cleanTask(demo)).toBeNull();
  const mixed = structuredClone(INITIAL_TASKS[0]);
  const user = { id: 'user-real', kind: 'user' as const, timestamp: '15:30:00', seq: 9, content: '我的真实任务' };
  mixed.stream.push(user);
  mixed.turnCount++;
  mixed.ledger.push({ ...mixed.ledger[0], seq: 8, detail: '实际执行', costCny: 0.12 });
  mixed.spentCny += 0.12;
  mixed.terminalOutput.command = 'echo real';
  const task = cleanTask(mixed)!;
  expect(task.stream).toEqual([{ ...user, seq: 1 }]);
  expect(task.ledger).toEqual([expect.objectContaining({ detail: '实际执行', seq: 1 })]);
  expect(task).toMatchObject({ title: user.content, turnCount: 1, spentCny: 0.12, terminalOutput: { command: 'echo real' } });
  expect(cleanTask(task)).toEqual(task);
  const sameTitle = { ...mixed, id: 'unrelated' };
  expect(cleanTask(sameTitle)).toEqual(sameTitle);
});

it('keeps planning edits even without another message, including reused criterion IDs', () => {
  const edited = structuredClone(INITIAL_TASKS[0]);
  edited.brief.goal = '保留目标';
  edited.brief.scope = '保留范围';
  edited.brief.acceptanceCriteria[0].text = '用户新写的验收条件';
  expect(cleanTask(edited)?.brief).toMatchObject({
    goal: edited.brief.goal, scope: edited.brief.scope,
    acceptanceCriteria: [edited.brief.acceptanceCriteria[0]],
  });
  edited.stream[0].content = '用户改写过的内容';
  expect(cleanTask(edited)?.stream[0].content).toBe(edited.stream[0].content);
});

it('strips scripted local replies in ordinary conversations without matching user or model quotes', () => {
  const task = structuredClone(INITIAL_TASKS[0]);
  task.id = 'my-own-task';
  const reply = {
    id: 'local', seq: 2, timestamp: '11:20:31', kind: 'agent' as const,
    slotId: 'head' as const, executionSource: 'local-engine' as const, tokens: 240,
    content: '已读取本地工作区 **demo**。\n\n本轮分工安排：',
  };
  task.stream = [{ ...reply, id: 'one', kind: 'user' }, reply, { ...reply, id: 'two', executionSource: undefined }];
  task.ledger = [];
  expect(cleanTask(task)?.stream.map(i => i.id)).toEqual(['one', 'two']);
});
