import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentRuntime } from '../../server/agentRuntime';
import { DeliveryDetails } from '../features/workbench/DeliveryDetails';
import { RunHistory, RuntimeSummary } from '../features/workbench/RunInspector';
import { RightInspectorPane } from '../features/workbench/RightInspectorPane';
import { useAppStore } from '../store/useAppStore';
import type { LedgerEvent, TaskRecord } from '../types/domain';
import type { RoleRequestAudit, RunBoard } from '../types/runtime';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';

const board = (overrides: Partial<RunBoard> = {}): RunBoard => ({
  state: 'Executing', originalRequest: '创建 app.js', runId: 'run-observability', seq: 0,
  requirementVersion: 1, workspace: '/tmp/observability', workspaceRevision: 'rev-1', startedAt: '',
  updatedAt: '', errors: [], nodes: [], checkpoints: [], warnings: [],
  assignments: {}, usedMemories: [], sources: [],
  ...overrides,
});

const taskWith = (overrides: Partial<TaskRecord> = {}): TaskRecord => ({
  ...structuredClone(INITIAL_TASKS[0]), id: 'obs-task', workspacePath: '/tmp/observability',
  stream: [], ledger: [], preferences: undefined, runtime: board(),
  ...overrides,
});

const ledgerEvent = (seq: number, overrides: Partial<LedgerEvent> = {}): LedgerEvent => ({
  seq, time: '12:00:00', actor: '主执行', model: INITIAL_MODELS[0].name, type: 'usage',
  detail: '第 1 轮 · 输入 100 · 输出 50 token', tokens: 100, costCny: 0.01, ...overrides,
});

afterEach(() => {
  vi.useRealTimers();
});

it('shows used tokens against the configured limit and time against the run timeout', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-19T12:00:30.000Z'));
  const task = taskWith({
    preferences: { tokenLimit: 50000, timeoutMs: 120000 },
    runtime: board({ startedAt: '2026-12-19T12:00:00.000Z', updatedAt: '2026-12-19T12:00:20.000Z' }),
    ledger: [
      ledgerEvent(1, { tokens: 1200 }),
      ledgerEvent(2, { tokens: 300 }),
      ledgerEvent(3, { type: 'context', tokens: 999 }),
      ledgerEvent(4, { type: 'tool', tokens: 0, costCny: 0, detail: 'write_file · 写入文件：app.js · 完成 · 3 ms' }),
    ],
    stream: [{
      id: 'agent-1', seq: 1, kind: 'agent', timestamp: '12:00:00', roleTitle: '主执行',
      content: '完成', reasoningText: 'PRIVATE_REASONING_SENTINEL',
    }],
  });
  render(<RuntimeSummary task={task} />);
  const usage = screen.getByRole('group', { name: '资源用量' });
  expect(usage).toHaveTextContent('Token 1,500 / 50,000');
  expect(usage).toHaveTextContent('已用时 30 秒');
  expect(usage).toHaveTextContent('单次时限 120 秒');
  expect(screen.queryByText(/PRIVATE_REASONING_SENTINEL/)).toBeNull();
});

it('states unset limits and unknown elapsed time explicitly', () => {
  const task = taskWith({
    runtime: board({ state: 'Paused', startedAt: '', updatedAt: '' }),
    ledger: [ledgerEvent(1, { tokens: 42 })],
  });
  render(<RuntimeSummary task={task} />);
  const usage = screen.getByRole('group', { name: '资源用量' });
  expect(usage).toHaveTextContent('Token 已用 42 · 未设上限');
  expect(usage).toHaveTextContent('已用时未知');
  expect(usage).toHaveTextContent('未设时限');
});

it('uses the saved end time for finished runs instead of the wall clock', () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));
  const task = taskWith({
    runtime: board({
      state: 'Completed', startedAt: '2026-12-19T12:00:00.000Z', updatedAt: '2026-12-19T12:00:45.000Z',
    }),
  });
  render(<RuntimeSummary task={task} />);
  const usage = screen.getByRole('group', { name: '资源用量' });
  expect(usage).toHaveTextContent('耗时 45 秒');
  expect(usage).not.toHaveTextContent('耗时 0 秒');
});

it('shows the required proof type beside each acceptance criterion', () => {
  render(<DeliveryDetails delivery={{
    mode: 'standard', tier: 'sandbox', maxWaves: 2, selected: 'c1',
    candidates: [{
      id: 'c1', wave: 1, passed: false, score: 0, evidence: [], blockers: [],
      checks: [
        { id: 'C1', text: '命令退出码为 0', met: true, status: 'passed', requires: 'command' },
        { id: 'C2', text: '页面可见', met: false, status: 'unverified', requires: 'browser' },
      ],
    }],
  }} />);
  expect(screen.getByText('（需命令证据）')).toBeVisible();
  expect(screen.getByText('（需页面证据）')).toBeVisible();
  expect(screen.getByText('通过')).toBeVisible();
  expect(screen.getByText('未验证')).toBeVisible();
});

it('records an auditable ledger tool event for a real tool execution and counts it once after replay', async () => {
  const { runAgentToolLoop } = await import('../../server/execution');
  const { WorkspaceChanges } = await import('../../server/workspace');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frankenstein-observability-'));
  try {
    const model = { ...INITIAL_MODELS[0], id: 'obs-model', providerId: 'obs-provider', providerName: 'Observability Mock' };
    const provider = {
      id: 'obs-provider', name: 'Observability Mock', protocol: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:1/v1', apiKeyRef: 'OBS', accentColor: '#000000', status: 'connected' as const,
      cacheProfile: {
        verifiedDate: '', sessionContinuity: '', responseIdTtl: '',
        cacheType: 'stateless' as const, cacheTtl: '', notes: '',
      },
    };
    const runtimeBoard = board({
      runId: 'run-tools', tier: 'turbo', startedAt: '2026-12-19T12:00:00.000Z',
      updatedAt: '2026-12-19T12:00:05.000Z',
    });
    const task = taskWith({
      id: 'tools-task', workspacePath: dir, runtime: runtimeBoard,
      spentCny: 0, budgetCny: 1, turnCount: 1, mode: 'frankenstein',
    });
    const toolReply = {
      res: {
        usedRealApi: true, source: 'cloud-api', text: '', reasoning: 'PRIVATE_REASONING_SENTINEL',
        toolCalls: [{ id: 'call-1', name: 'write_file', arguments: { path: 'app.js', content: 'const n = 1' } }],
        tokens: 12, latencyMs: 7,
      },
      usedModel: model, usedProvider: provider, costCny: 0.001,
    };
    const doneReply = {
      res: { usedRealApi: true, source: 'cloud-api', text: '完成', reasoning: '', toolCalls: [], tokens: 6, latencyMs: 3 },
      usedModel: model, usedProvider: provider, costCny: 0.001,
    };
    const replies: unknown[] = [toolReply, doneReply];
    const completeForSlot = vi.fn(async () => replies.shift());
    const runtime = {
      db: {
        appendAuditEvent: vi.fn(),
        getPolicyRules: () => [],
        getSettings: () => ({ activePermissionTier: 'turbo' }),
        runs: { begin: vi.fn(), settle: vi.fn(), get: vi.fn() },
      },
      vault: { redact: (text: string) => text },
      activeRuns: new Map([[task.id, { rules: [], checkpoint: async () => undefined }]]),
      taskApprovedCommands: new Map(),
      persistAndPushTask: vi.fn(),
      broadcast: vi.fn(),
      broadcastDeltaThrottled: vi.fn(),
      completeForSlot,
      requestInteractivePermission: vi.fn(async () => true),
      bumpRoleTokens: vi.fn(),
      recordRoleMemory: vi.fn(),
      recallRoleMemoriesForTool: vi.fn(),
    };
    const params = {
      task, slotId: 'right_arm' as const, roleKey: 'right_arm', roleTitle: '主执行', roleKind: 'executor' as const,
      allowRoleSpawn: false, primary: { model, provider }, systemPrompt: '执行工程师', initialUserPrompt: '创建 app.js',
      workspacePath: dir, maxSteps: 6, maxOutputTokens: 4096,
      explicitFallbackCommand: null, operation: 'execute/1/main', candidate: { files: ['app.js'], allowFetch: false },
      changes: new WorkspaceChanges(dir), signal: new AbortController().signal, touchedFiles: new Set<string>(),
    };

    const out = await runAgentToolLoop.call(runtime as unknown as AgentRuntime, params);
    expect(fs.readFileSync(path.join(dir, 'app.js'), 'utf8')).toBe('const n = 1');
    expect(out.toolCallRecords).toEqual([{ name: 'write_file', path: 'app.js', status: 'done' }]);
    expect(out.localTouchedFiles).toEqual(['app.js']);

    const tools = task.ledger.filter((event) => event.type === 'tool');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      seq: 1, actor: '主执行', model: model.name, type: 'tool', tokens: 0, costCny: 0,
      runId: 'run-tools',
    });
    expect(tools[0].operation).toMatch(/^tool\/execute\/1\/main\/step-0-call-0-[0-9a-f]{10}$/);
    expect(tools[0].detail).toContain('write_file');
    expect(tools[0].detail).toContain('写入文件：app.js');
    expect(tools[0].detail).toContain('完成');
    expect(tools[0].detail).toMatch(/\d+ ms/);
    expect(JSON.stringify(task.ledger)).not.toContain('PRIVATE_REASONING_SENTINEL');
    expect(runtime.db.appendAuditEvent).toHaveBeenCalledTimes(1);

    // A restored loop replays the same operation step. The durable entry must
    // stay single-counted instead of growing the audit log on every resume.
    replies.push(toolReply, doneReply);
    await runAgentToolLoop.call(runtime as unknown as AgentRuntime, {
      ...params, changes: new WorkspaceChanges(dir), touchedFiles: new Set<string>(),
    });
    expect(task.ledger.filter((event) => event.type === 'tool')).toHaveLength(1);
    expect(runtime.db.appendAuditEvent).toHaveBeenCalledTimes(1);

    // A reasoning-only response has not performed any work. Its replay
    // lacks private model data and must lead to the same next request.
    const afterEmpty = async (reasoning:string) => {
      const requests:unknown[]=[];
      replies.push({...toolReply,res:{...toolReply.res,toolCalls:[],reasoning,truncatedInReasoning:true}},doneReply);
      await runAgentToolLoop.call({...runtime,
        completeForSlot:async (...args:unknown[])=>{
          requests.push(structuredClone((args[3] as {messages:unknown[]}).messages));
          return replies.shift();
        },
      } as unknown as AgentRuntime,{...params,changes:new WorkspaceChanges(dir),touchedFiles:new Set<string>()});
      expect(requests).toHaveLength(2);
      return requests[1];
    };
    const replayable=await afterEmpty('PRIVATE_REASONING_SENTINEL');
    expect(replayable).toEqual(await afterEmpty(''));
    expect(JSON.stringify(replayable)).not.toMatch(/150 字|PRIVATE_REASONING_SENTINEL|完成内部设计推演/);
    expect(task.ledger.filter((event) => event.type === 'tool')).toHaveLength(1);
    render(<RunHistory task={task} />);
    expect(screen.getByText(/工具 1/)).toBeInTheDocument();
    expect(screen.getByText(/write_file · 写入文件：app.js/)).toBeInTheDocument();
    expect(screen.queryByText(/PRIVATE_REASONING_SENTINEL/)).toBeNull();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('shows actual per-role request sources and tools instead of legacy visibility flags', () => {
  const headRequest: RoleRequestAudit = {
    id: 'model/plan/0/head-model', roleKey: 'slot:head', slotId: 'head', roleTitle: '主控',
    operation: 'plan/0', modelId: 'head-model', modelName: '主控模型',
    sources: ['requirement/2', 'acceptance/2', 'file/src/index.ts'], tools: ['read_file', 'list_files'],
    isolation: 'shared', at: '2026-12-19T12:00:00.000Z', state: 'returned', attempts: 1,
    tokens: 1000, costCny: 0.1,
  };
  const blindRequest: RoleRequestAudit = {
    id: 'model/blind/candidate-1/torso-model', roleKey: 'slot:torso', slotId: 'torso', roleTitle: '代码审查',
    operation: 'blind/candidate-1', modelId: 'torso-model', modelName: '审查模型',
    sources: ['requirement/2', 'acceptance/2', 'evidence/E1'], tools: [], candidateId: 'candidate-1',
    isolation: 'blind', at: '2026-12-19T12:00:03.000Z', state: 'returned', attempts: 1,
    tokens: 400, costCny: 0.04,
  };
  const legacyHead = structuredClone(INITIAL_TASKS[0].roleProfiles[0]);
  const legacyReview = structuredClone(INITIAL_TASKS[0].roleProfiles[2]);
  const task = taskWith({
    id: 'role-requests-task',
    runtime: board({ runId: 'run-roles', roleRequests: [headRequest, blindRequest] }),
    roleProfiles: [
      {
        ...legacyHead, roleKey: 'slot:head', usedTokens: 999999, isolatedReviewView: false,
        visibleFields: { ...legacyHead.visibleFields, peerReasoning: true },
      },
      {
        ...legacyReview, roleKey: 'slot:torso', usedTokens: 999999, isolatedReviewView: false,
        visibleFields: { ...legacyReview.visibleFields, peerReasoning: true },
      },
    ],
    ledger: [
      ledgerEvent(1, { type: 'usage', slotId: 'head', runId: 'run-roles', tokens: 1000 }),
      ledgerEvent(2, { type: 'usage', slotId: 'torso', runId: 'run-roles', tokens: 400 }),
    ],
  });
  useAppStore.setState({ inspectorTab: 'roles', models: INITIAL_MODELS, tasks: [task], activeTaskId: task.id });
  render(<RightInspectorPane task={task} />);

  expect(screen.getAllByText('实际请求记录 · 1 次')).toHaveLength(2);
  expect(screen.getByText('本轮 1,000 Token')).toBeInTheDocument();
  expect(screen.getByText('本轮 400 Token')).toBeInTheDocument();
  expect(screen.queryByText('上下文占用')).toBeNull();
  expect(screen.queryByText('他人分析')).toBeNull();
  expect(screen.queryByText('全部可见')).toBeNull();

  const requests = screen.getAllByTestId('role-request');
  const blind = requests.find((node) => node.textContent?.includes('独立盲审'))!;
  expect(blind).toHaveTextContent('盲审隔离');
  expect(blind).toHaveTextContent('证据 E1');
  expect(blind).toHaveTextContent('未提供');
  expect(within(blind).queryByText(/历史过程|旧缺陷|他人分析/)).toBeNull();

  const head = requests.find((node) => node.textContent?.includes('主控规划'))!;
  expect(head).toHaveTextContent('冻结需求 v2');
  expect(head).toHaveTextContent('验收清单 v2');
  expect(head).toHaveTextContent('文件索引 src/index.ts');
  expect(head).toHaveTextContent('read_file');
  expect(head).toHaveTextContent('list_files');
});

it('keeps the historical role-profile view for old tasks without request records', () => {
  const legacy = structuredClone(INITIAL_TASKS[0]);
  useAppStore.setState({ inspectorTab: 'roles', models: INITIAL_MODELS, tasks: [legacy], activeTaskId: legacy.id });
  render(<RightInspectorPane task={legacy} />);
  expect(screen.getAllByText('上下文占用').length).toBeGreaterThan(0);
  expect(screen.getAllByText('他人分析').length).toBeGreaterThan(0);
  expect(screen.getAllByRole('button', { name: /全部可见|盲审/ }).length).toBeGreaterThan(0);
  expect(screen.queryByText(/实际请求记录/)).toBeNull();
});
