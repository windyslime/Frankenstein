// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHistoricalReplayServer } from '../../scripts/replay/server';
import { INITIAL_MODELS } from './models';
import { INITIAL_TASKS } from './initialTasks';

let dir: string;
let app: ReturnType<typeof createHistoricalReplayServer>;
const task = {
  ...INITIAL_TASKS[0], id: 'summary-test', stream: INITIAL_TASKS[0].stream.slice(0, 2),
  ledger: INITIAL_TASKS[0].ledger.slice(0, 2),
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'frankenstein-summary-'));
  app = createHistoricalReplayServer({ dataDir: dir, defaultWorkspace: dir });
  await new Promise<void>(resolve => app.server.listen(0, '127.0.0.1', resolve));
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

function summarize(action = 'summary') {
  const { port } = app.server.address() as AddressInfo;
  return fetch(`http://127.0.0.1:${port}/api/tasks/${task.id}/${action}`, { method: 'POST' });
}

it('saves just a local task brief snapshot with no model, metering or expense', async () => {
  app.db.saveTask(task);
  const response = await summarize();
  expect(response.ok).toBe(true);
  const result = await response.json();
  expect(result.ok).toBe(true);
  const saved = app.db.getTask(task.id)!;
  expect(saved).toEqual({ ...task, stream: [...task.stream, {
    id: expect.any(String), timestamp: expect.any(String), seq: 3, kind: 'task_summary',
    summary: {
      preservedRequirements: [task.brief.goal],
      preservedDecisions: task.brief.confirmedDecisions.map(d => d.text),
      pendingItems: task.brief.openQuestions,
    },
  }] });
  expect(result.task).toEqual(saved);
});

it('corrects only the old fixed charge and keeps the summary and real expense across saves', () => {
  const old = { ...INITIAL_TASKS[0].stream[3], id: 'm-cmp-1730000000000' };
  const synthetic = {
    ...task.ledger[1], seq: 3, time: old.timestamp, actor: '上下文整理', model: old.compression!.compressionModel,
    detail: '已压缩早期对话（68.4K → 19.2K）', tokens: 420, costCny: 0.01,
  };
  const genuine = { ...synthetic, seq: 4, detail: '调用模型整理任务说明' };
  app.db.saveTask({
    ...task, stream: [...task.stream, old], ledger: [...task.ledger, synthetic, genuine], spentCny: 0.032719,
  });
  const saved = app.db.getTask(task.id)!;
  expect(saved.spentCny).toBe(0.022719);
  expect(saved.ledger[2]).toMatchObject({ tokens: 0, costCny: 0, model: '-' });
  expect(saved.ledger[3]).toEqual(genuine);
  expect(saved.stream.at(-1)?.summary?.pendingItems).toEqual(old.compression!.pendingItems);
  expect(saved.stream.at(-1)?.compression).toBeUndefined();
  expect(app.db.getTasks()).toEqual([saved]);
  app.db.saveTask(saved);
  expect(app.db.getTasks()).toEqual([saved]);
});

it('does not create a result for a missing, empty or running session, including the older endpoint', async () => {
  expect((await summarize()).status).toBe(404);
  for (const unavailable of [{ ...task, stream: [] }, { ...task, running: true }]) {
    app.db.saveTask(unavailable);
    const rejected = await summarize('compress');
    expect(rejected.status).toBe(409);
    expect((await rejected.json()).ok).toBe(false);
    expect(app.db.getTask(task.id)).toEqual(unavailable);
  }
});

it('keeps real dialogue in the next prompt and never bills a snapshot when raw history grows', async () => {
  vi.stubEnv('SUMMARY_TEST_PROVIDER', 'test-only');
  const model = { ...INITIAL_MODELS[0], providerId: 'test-provider', effectiveContextTokens: 8000 };
  app.db.saveModels([model]);
  app.db.saveProviders([{
    ...app.db.getProviders()[0], id: model.providerId, protocol: 'openai-compatible',
    baseUrl: 'http://example.invalid/v1', apiKeyRef: 'ENV://SUMMARY_TEST_PROVIDER', status: 'connected',
  }]);
  const prior = Array.from({ length: 13 }, (_, index) => ({
    id: `prior-${index}`, kind: 'agent' as const, seq: index + 2, timestamp: '13:00:00',
    slotId: 'head' as const, content: `历史记录第${index}项`, reasoningText: '推理'.repeat(900),
  }));
  app.db.saveTask({ ...task, stream: [task.stream[0], ...prior] });
  expect((await summarize()).ok).toBe(true);
  const saved = app.db.getTask(task.id)!;
  saved.brief.goal = '更新后的简报目标';
  app.db.saveTask(saved);

  const prompts: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    prompts.push(JSON.parse(String(init.body)).messages[1].content);
    const content = JSON.stringify({ message: '已查看分工', adjustmentRequested: false, continueTask: false, assignments: [] });
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`);
  });
  const updated = await app.orchestrator.runTaskTurn(task.id, '查看分工');
  expect(prompts[0]).toContain('历史记录第0项');
  expect(prompts[0]).toContain(saved.brief.goal);
  expect(prompts[0]).not.toContain(task.brief.goal);
  expect(updated?.stream.filter(i => i.kind === 'task_summary' || i.kind === 'compression')).toEqual([saved.stream.at(-1)]);
  expect(updated?.ledger.some(event => event.actor === '上下文整理')).toBe(false);
});
