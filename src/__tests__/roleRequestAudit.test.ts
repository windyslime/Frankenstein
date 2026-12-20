// @vitest-environment node
import { fileReading } from './reading';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFrankensteinServer } from '../../server/index';
import { newBoard } from '../../server/lifecycle';
import { workspaceRevision } from '../../server/snapshots';
import { TaskRun } from '../../server/taskRun';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';
import { createEmptyRig } from '../data/anatomicalSlots';
import type { TaskDecision, TaskRecord } from '../types/domain';

let root: string, workspace: string, server: ReturnType<typeof createFrankensteinServer>, upstream: http.Server;
const url = (s: http.Server) => 'http://127.0.0.1:' + (s.address() as AddressInfo).port;
const listen = (s: http.Server) => new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
let requests: { sys: string; prompt: string; model: string }[];
let reply: (sys: string, prompt: string, afterTool: boolean) => unknown;

beforeEach(async () => {
  vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'role-request-'));
  workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace);
  server = createFrankensteinServer({ dataDir: path.join(root, 'data'), defaultWorkspace: workspace });
  requests = [];
  reply = (sys, _, afterTool) => {
    if (sys.includes('需求助手')) return { ...fileReading('app.js', '入口文件存在', '兼容现有脚本'), what: '创建入口文件' };
    if (sys.includes('工作台的主控'))
      return {
        message: '分配', continueTask: true, adjustmentRequested: false, assignments: [],
        executionMode: 'standard', acceptanceCriteria: ['不能覆盖清单'],
        verificationCommands: ['node --check app.js'],
      };
    if (sys.includes('执行工程师')) {
      if (afterTool) return '完成';
      return {
        tool_calls: [{ index: 0, id: 'write', function: {
          name: 'write_file', arguments: JSON.stringify({ path: 'app.js', content: 'const n = 1' }),
        } }],
      };
    }
    if (sys.includes('独立盲审'))
      return {
        passed: true, score: 80, blockers: [],
        checks: ['C1', 'C2'].map(id => ({ id, status: 'passed', evidence: ['E1'] })),
      };
    if (sys.includes('旧缺陷')) return { resolved: true, blockers: [] };
    return '{"commands":[]}';
  };
  upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (b) => (body += b));
    req.on('end', () => {
      const { messages, model } = JSON.parse(body);
      const sys = messages[0].content;
      const prompt = messages[1].content;
      requests.push({ sys, prompt, model });
      const out = reply(sys, prompt, messages.length > 2);
      const delta = out && typeof out === 'object' && 'tool_calls' in out
        ? out : { content: typeof out === 'string' ? out : JSON.stringify(out) };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: ' + JSON.stringify({
          model,
          choices: [{ delta, finish_reason: delta && 'tool_calls' in delta ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 60 },
        }) + '\n\ndata: [DONE]\n\n',
      );
    });
  });
  await Promise.all([listen(upstream), listen(server.server)]);
  const db = server.db;
  db.saveProviders([{
    ...db.getProviders()[0], id: 'mock', protocol: 'openai-compatible',
    baseUrl: url(upstream) + '/v1', apiKeyRef: 'MOCK', status: 'connected',
  }]);
  server.vault.setSecret('MOCK', 'test');
  const models = INITIAL_MODELS.slice(0, 4).map(m => ({ ...m, providerId: 'mock' }));
  db.saveModels(models);
  const slots = createEmptyRig();
  slots.head.modelId = models[0].id;
  slots.right_arm.modelId = models[1].id;
  slots.left_arm.modelId = models[2].id;
  slots.torso.modelId = models[3].id;
  db.saveRigSlots(slots);
  await fetch(url(server.server) + '/api/tasks', {
    method: 'POST',
    body: JSON.stringify({ task: {
      ...INITIAL_TASKS[0], id: 'task', stream: [], ledger: [], workspacePath: workspace,
      turnCount: 0, coordinatorModelId: models[0].id,
    } }),
  });
});

afterEach(async () => {
  await server.close();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function send(input: string | TaskDecision): Promise<TaskRecord> {
  const res = await fetch(url(server.server) + '/api/tasks/task/messages', {
    method: 'POST',
    body: JSON.stringify({
      ...(typeof input === 'string' ? { content: input } : { decision: input }), wait: true,
    }),
  });
  return (await res.json()).task;
}

async function start() {
  const draft = await send('创建 app.js 文件 PRIVATE_REQUIREMENT_SENTINEL');
  expect(draft.state).toBe('问清需求');
  return send({ itemId: draft.alignment!.itemId, optionId: 'confirm' });
}

it('records actual sources and tools per role, keeps blind review isolated and stems from the usage ledger', async () => {
  const task = await start();
  expect(task.state, JSON.stringify(task.runtime?.errors)).toBe('已完成');
  const log = task.runtime?.roleRequests ?? [];
  expect(log.slice(0, 2).map(row => row.operation)).toEqual(['alignment/extract', 'alignment/review']);
  expect(log.length).toBeGreaterThan(0);
  expect(new Set(log.map(entry => entry.id)).size).toBe(log.length);
  // Prompt text and reasoning are never part of the UI-facing request log.
  const serialized = JSON.stringify(log);
  expect(serialized).not.toContain('PRIVATE_REQUIREMENT_SENTINEL');
  expect(serialized).not.toContain('systemPrompt');
  expect(serialized).not.toContain('reasoningText');

  const plan = log.find(entry => entry.operation.startsWith('plan/'))!;
  expect(plan.slotId).toBe('head');
  expect(plan.tools).toEqual(expect.arrayContaining(['list_files', 'read_file', 'search_files']));
  expect(plan.sources).toContain(`requirement/${task.runtime!.requirementVersion}`);
  expect(plan.sources).toContain(`acceptance/${task.runtime!.requirementVersion}`);
  expect(plan.sources).toContain('permissions');
  const planPacket = server.db.runs.get<{ tools?: string[]; input: { sources: string[] } }>(
    task.runtime!.runId, 'request/' + plan.id)!;
  expect(planPacket.tools).toEqual(expect.arrayContaining(['list_files', 'read_file', 'search_files']));
  expect(planPacket.input.sources).toEqual(expect.arrayContaining(plan.sources));

  const executorRuns = log.filter(entry => entry.operation.startsWith('execute/'));
  const executor = executorRuns[0]!;
  expect(executor.slotId).toBe('right_arm');
  expect(executor.tools).toEqual(expect.arrayContaining(['write_file', 'edit_file', 'read_file']));
  expect(executor.sources).toContain(`requirement/${task.runtime!.requirementVersion}`);
  expect(executorRuns.some(entry => entry.sources.some(source => source.startsWith('tool/')))).toBe(true);

  const blind = log.filter(entry => entry.isolation === 'blind');
  expect(blind.length).toBeGreaterThan(0);
  for (const entry of blind) {
    expect(entry.slotId).toBe('torso');
    expect(entry.tools).toEqual([]);
    expect(entry.candidateId).toBeTruthy();
    expect(entry.sources).toContain(`requirement/${task.runtime!.requirementVersion}`);
    expect(entry.sources).toContain(`acceptance/${task.runtime!.requirementVersion}`);
    expect(entry.sources.some(source => source.startsWith('evidence/'))).toBe(true);
    expect(entry.sources.join(' ')).not.toMatch(/history|old-defects|memory|author|reasoning|peer|other-candidate/i);
  }
  const blindPacket = server.db.runs.get<{ tools?: string[]; input: { sources: string[] } }>(
    task.runtime!.runId, 'request/' + blind[0].id)!;
  expect(blindPacket.tools ?? []).toEqual([]);
  expect(blindPacket.input.sources).toEqual(expect.arrayContaining(blind[0].sources));

  // Every role's displayed count comes from the same run's usage ledger and is
  // therefore idempotent after checkpoint replay.
  for (const profile of task.roleProfiles) {
    const expected = task.ledger.filter(event => event.type === 'usage' &&
      event.runId === task.runtime!.runId && event.slotId === profile.slotId)
      .reduce((sum, event) => sum + event.tokens, 0);
    expect(profile.usedTokens).toBe(expected);
  }
});

it('replays a completed blind request without adding a second audit row, ledger usage or network call', async () => {
  const models = server.db.getModels();
  const provider = server.db.getProviders().find(item => item.id === 'mock')!;
  const task: TaskRecord = {
    ...structuredClone(INITIAL_TASKS[0]), id: 'role-replay', stream: [{
      id: 'm-replay', seq: 1, kind: 'agent', timestamp: '12:00:00',
    }], ledger: [], spentCny: 0, budgetCny: 5, turnCount: 1, workspacePath: workspace,
  };
  task.runtime = newBoard(task, '重放审计', workspace, workspaceRevision(workspace));
  server.db.saveTask(task);
  const run = new TaskRun(task, () => undefined);
  server.orchestrator.activeRuns.set(task.id, run);
  const calls = () => server.orchestrator.completeForSlot(task, 'torso', { model: models[3], provider }, {
    itemId: 'm-replay', roleTitle: '全新盲审', operation: 'blind/replay-audit',
    sources: ['requirement/1', 'acceptance/1', 'evidence/E1'],
    systemPrompt: '供审计的盲审', userPrompt: '请检查', signal: run.controller.signal,
    onDelta: () => undefined, requireResponse: true,
  }, false);
  try {
    const first = await calls();
    expect(first.res.usedRealApi).toBe(true);
    expect(task.runtime.roleRequests).toHaveLength(1);
    expect(task.runtime.roleRequests![0]).toMatchObject({
      operation: 'blind/replay-audit', isolation: 'blind', slotId: 'torso',
      sources: ['requirement/1', 'acceptance/1', 'evidence/E1'], tools: [],
      state: 'returned', attempts: 1,
    });
    const usage = task.ledger.filter(event => event.type === 'usage');
    expect(usage).toHaveLength(1);
    expect(usage[0].slotId).toBe('torso');
    const used = task.roleProfiles.find(profile => profile.slotId === 'torso')?.usedTokens;
    expect(used).toBe(first.res.tokens);
    const network = requests.length;

    const second = await calls();
    expect(second.costCny).toBe(0);
    expect(requests).toHaveLength(network);
    expect(task.runtime.roleRequests).toHaveLength(1);
    expect(task.runtime.roleRequests![0].attempts).toBe(1);
    expect(task.ledger.filter(event => event.type === 'usage')).toHaveLength(1);
    expect(task.roleProfiles.find(profile => profile.slotId === 'torso')?.usedTokens).toBe(used);
  } finally {
    server.orchestrator.activeRuns.delete(task.id);
    run.finish();
  }
});

it('blocks blind requests that try to carry history or identity sources before any network call', async () => {
  const models = server.db.getModels();
  const provider = server.db.getProviders().find(item => item.id === 'mock')!;
  const task: TaskRecord = {
    ...structuredClone(INITIAL_TASKS[0]), id: 'role-forbidden', stream: [{
      id: 'm-forbidden', seq: 1, kind: 'agent', timestamp: '12:00:00',
    }], ledger: [], spentCny: 0, budgetCny: 5, turnCount: 1, workspacePath: workspace,
  };
  task.runtime = newBoard(task, '盲审污染', workspace, workspaceRevision(workspace));
  server.db.saveTask(task);
  const run = new TaskRun(task, () => undefined);
  server.orchestrator.activeRuns.set(task.id, run);
  const before = requests.length;
  try {
    await expect(server.orchestrator.completeForSlot(task, 'torso', { model: models[3], provider }, {
      itemId: 'm-forbidden', roleTitle: '全新盲审', operation: 'blind/forbidden',
      sources: ['requirement/1', 'history/prior-evidence', 'author/model-id'],
      systemPrompt: '盲审', userPrompt: '请检查', signal: run.controller.signal,
      onDelta: () => undefined, requireResponse: true,
    }, false)).rejects.toThrow(/盲审请求包含禁止的来源/);
    expect(requests).toHaveLength(before);
    expect(task.runtime.roleRequests).toEqual([]);
    expect(task.ledger.filter(event => event.type === 'usage')).toEqual([]);
  } finally {
    server.orchestrator.activeRuns.delete(task.id);
    run.finish();
  }
});
