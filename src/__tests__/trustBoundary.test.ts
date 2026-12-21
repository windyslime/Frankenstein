// @vitest-environment node
import { fileReading } from './reading';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentRuntime } from '../../server/agentRuntime';
import { TaskRun } from '../../server/taskRun';
import { FrankensteinDatabase } from '../../server/db';
import { createFrankensteinServer } from '../../server/index';
import type { SecretVault } from '../../server/keychain';
import { evaluateCommandPolicy, evaluateFilePolicy } from '../../server/policy';
import { modelIdentity, recordUsage } from '../../server/modelCalls';
import { streamModelCompletion } from '../../server/adapters';
import { assess, supportsCheck } from '../../server/delivery';
import { bindEvidence, qualifies } from '../../server/evidence';
import { digest } from '../../server/runStore';
import { newBoard } from '../../server/lifecycle';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { createEmptyRig } from '../data/anatomicalSlots';
import { INITIAL_MODELS } from './models';
import { INITIAL_TASKS } from './initialTasks';
import type {
  AcceptanceCheck,
  CandidateReport,
  Evidence,
  ModelConfig,
  ProviderConfig,
  TaskRecord,
} from '../types/domain';

const tempDirs: string[] = [];
const databases: FrankensteinDatabase[] = [];

function tempDir(prefix = 'trust-boundary-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function openDb(root: string) {
  const db = new FrankensteinDatabase(path.join(root, 'data'), root);
  databases.push(db);
  return db;
}

const fakeVault = {
  getSecret: () => 'fixture-key',
  redact: (text: string) => text,
} as unknown as SecretVault;

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function permissionTask(root: string, commandOrResource: string): TaskRecord {
  return {
    ...structuredClone(INITIAL_TASKS[0]),
    id: 'trust-task',
    workspacePath: root,
    stream: [{
      id: 'm-perm-1', seq: 1, kind: 'permission', timestamp: '12:00:00',
      permission: {
        id: 'perm-1', roleTitle: '执行工程师', modelName: 'Mock', commandOrResource,
        matchedRule: '需要确认', expectedSideEffect: '读写文件', scope: 'once', decision: 'pending',
      },
    }],
    ledger: [], spentCny: 0, budgetCny: 10, turnCount: 0,
  };
}

function permissionHarness(root: string, commandOrResource: string, approvalKey = commandOrResource) {
  const db = openDb(root);
  const runtime = new AgentRuntime(db, fakeVault);
  const task = permissionTask(root, commandOrResource);
  db.saveTask(task);
  const run = new TaskRun(task, () => {});
  // Orchestrator snapshots the rules at run start. The whitelist bug used to
  // edit the DB copy, which this snapshot never saw.
  run.rules = structuredClone(db.getPolicyRules());
  runtime.activeRuns.set(task.id, run);
  const item = task.stream[0];
  runtime.pendingPermissions.set(item.id, { resolve: () => {}, approvalKey });
  return { db, runtime, task, run, item };
}

describe('permission whitelist scope', () => {
  it('uses the approved resource key even if the display label names a different file', () => {
    const root = tempDir();
    const { runtime, task, item } = permissionHarness(root, 'write_file label.txt', 'read:allowed.txt');
    runtime.resolvePendingPermission(task.id, item.id, 'approved', 'task');
    expect([...runtime.taskApprovedCommands.get(task.id)!]).toEqual(['read:allowed.txt']);
  });

  it('keeps a whitelisted command in the current run and never rewrites shared policy rules', () => {
    const root = tempDir();
    const { db, runtime, task, run, item } = permissionHarness(root, 'node scripts/generate.js');
    const command = 'node scripts/generate.js';
    expect(evaluateCommandPolicy(command, 'sandbox', run.rules!, new Set()).verdict).toBe('ask');
    const before = JSON.stringify(db.getPolicyRules());

    let resolved: unknown;
    runtime.pendingPermissions.set(item.id, { approvalKey: command, resolve: result => { resolved = result; } });
    expect(runtime.resolvePendingPermission(task.id, item.id, 'approved', 'whitelist')).toBeTruthy();

    expect(resolved).toEqual({ decision: 'approved', scope: 'whitelist' });
    // No global allow rule was created or mutated: another project with the
    // same DB rules still has to ask.
    expect(JSON.stringify(db.getPolicyRules())).toBe(before);
    expect(db.getPolicyRules().flatMap(rule => rule.patterns)).not.toContain(command);
    expect(evaluateCommandPolicy(command, 'sandbox', db.getPolicyRules(), new Set()).verdict).toBe('ask');
    // The current run sees the grant through the approval set execution passes
    // alongside its frozen rules snapshot.
    const grants = runtime.taskApprovedCommands.get(task.id)!;
    expect(grants.has(command)).toBe(true);
    expect(evaluateCommandPolicy(command, 'sandbox', run.rules!, grants).verdict).toBe('allow');
    expect(task.ledger.at(-1)?.detail).toContain('不写入跨项目白名单');
    expect(task.ledger.at(-1)?.type).toBe('policy');
    expect(runtime.taskApprovedCommands.has('another-task')).toBe(false);
  });

  it('turns a whitelisted file prompt into a run-scoped resource grant', () => {
    const root = tempDir();
    const { db, runtime, task, run, item } = permissionHarness(root, 'write_file guarded.txt', 'write:guarded.txt');
    const before = JSON.stringify(db.getPolicyRules());
    expect(evaluateFilePolicy('guarded.txt', 'write', root, 'review', run.rules!, new Set()).verdict).toBe('ask');

    runtime.resolvePendingPermission(task.id, item.id, 'approved', 'whitelist');

    const grants = runtime.taskApprovedCommands.get(task.id)!;
    expect(grants.has('write_file guarded.txt')).toBe(false);
    expect(grants.has('write:guarded.txt')).toBe(true);
    expect(evaluateFilePolicy('guarded.txt', 'write', root, 'review', run.rules!, grants).verdict).toBe('allow');
    // Only the approved path, only in this run.
    expect(evaluateFilePolicy('other.txt', 'write', root, 'review', run.rules!, grants).verdict).toBe('ask');
    expect(evaluateFilePolicy('guarded.txt', 'write', root, 'review', run.rules!, new Set()).verdict).toBe('ask');
    expect(JSON.stringify(db.getPolicyRules())).toBe(before);
    expect(db.getPolicyRules().flatMap(rule => rule.patterns)).not.toContain('write_file guarded.txt');
    expect(db.getPolicyRules().flatMap(rule => rule.patterns)).not.toContain('write:guarded.txt');
  });

  it('does not reuse a once approval for a later prompt in the same run', () => {
    const root = tempDir();
    const { runtime, task, item } = permissionHarness(root, 'node scripts/generate.js');
    runtime.resolvePendingPermission(task.id, item.id, 'approved', 'once');
    expect(runtime.taskApprovedCommands.get(task.id)).toBeUndefined();
    expect(task.ledger.at(-1)?.detail).toContain('仅这一次');
    expect(task.ledger.at(-1)?.detail).not.toContain('白名单');
  });

  it('normalizes a whitelisted file path so a later prompt for the same file is covered', () => {
    const root = tempDir();
    const { runtime, task, run, item } = permissionHarness(root, '修改文件（界面翻译）', 'write:./guarded.txt');
    runtime.resolvePendingPermission(task.id, item.id, 'approved', 'whitelist');
    const grants = runtime.taskApprovedCommands.get(task.id)!;
    expect(grants.has('write:guarded.txt')).toBe(true);
    expect(evaluateFilePolicy('guarded.txt', 'write', root, 'review', run.rules!, grants).verdict).toBe('allow');
  });

  it('rejects an unknown scope without granting or changing policy', () => {
    const root = tempDir();
    const { db, runtime, task, item } = permissionHarness(root, 'node scripts/generate.js');
    const before = JSON.stringify(db.getPolicyRules());
    expect(runtime.resolvePendingPermission(task.id, item.id, 'approved', 'global' as never)).toBeNull();
    expect(runtime.taskApprovedCommands.get(task.id)).toBeUndefined();
    expect(item.permission?.decision).toBe('pending');
    expect(JSON.stringify(db.getPolicyRules())).toBe(before);
  });
});

function usageTask(): TaskRecord {
  return {
    ...structuredClone(INITIAL_TASKS[0]),
    id: 'usage-task', workspacePath: tempDir(), ledger: [], spentCny: 0, turnCount: 1,
  };
}

function usageEvent(model: ModelConfig, responseModels: string[] | undefined, requireModelIdentity = false) {
  const task = usageTask();
  const host = {
    requireModelIdentity,
    db: { appendAuditEvent: () => {} },
  } as unknown as AgentRuntime;
  const res = {
    usedRealApi: true, source: 'cloud-api' as const, text: 'ok', reasoning: '', toolCalls: [],
    tokens: 150, inputTokens: 100, outputTokens: 50, latencyMs: 1, responseModels,
  };
  const cost = recordUsage.call(host, task, 'right_arm', model, res, 'test', 100);
  return { task, event: task.ledger.at(-1)!, cost };
}

describe('model identity outside evaluation', () => {
  const model = { ...INITIAL_MODELS[0], modelId: 'requested-model' };

  it('recognises matching, missing and substituted response models', () => {
    expect(modelIdentity(model, ['requested-model']).unconfirmed).toBe(false);
    expect(modelIdentity(model, undefined)).toMatchObject({ unconfirmed: true, missing: true, mismatch: false });
    expect(modelIdentity(model, ['other-model'])).toMatchObject({ unconfirmed: true, missing: false, mismatch: true });
    expect(modelIdentity(model, ['requested-model', 'other-model']).mismatch).toBe(true);
  });

  it('marks missing model gateways but keeps their priced usage; excludes a substituted model', () => {
    const matched = usageEvent(model, ['requested-model']);
    expect(matched.event.identityUnconfirmed).toBeFalsy();
    expect(matched.event.costCny).toBeCloseTo(100 * 108 / 1e6 + 50 * 540 / 1e6, 9);

    // Many local gateways and the existing fixtures omit the model field. The
    // response is still usable and priced, but it is no longer silently
    // attributed to the requested model.
    const missing = usageEvent(model, undefined);
    expect(missing.event.identityUnconfirmed).toBe(true);
    expect(missing.event.excluded).toEqual([]);
    expect(missing.event.costCny).toBeCloseTo(matched.event.costCny as number, 9);
    expect(missing.event.detail).toContain('响应未标识模型');
    expect(missing.task.spentCny).toBeCloseTo(matched.task.spentCny, 9);

    const substituted = usageEvent(model, ['substituted-model']);
    expect(substituted.event.identityUnconfirmed).toBe(true);
    expect(substituted.event.excluded?.join(' ')).toContain('响应模型与请求不符');
    expect(substituted.event.detail).toContain('substituted-model');
    expect(substituted.cost).toBeNull();
  });

  it('keeps evaluation strict for a missing model identity', () => {
    const evaluation = usageEvent(model, undefined, true);
    expect(evaluation.event.identityUnconfirmed).toBe(true);
    expect(evaluation.event.excluded?.join(' ')).toContain('响应模型未确认');
    expect(evaluation.cost).toBeNull();
  });
});

function providerFixture(): ProviderConfig {
  return {
    ...INITIAL_PROVIDERS.find(provider => provider.id === 'deepseek')!,
    id: 'mock', name: 'Mock', protocol: 'openai-compatible',
    baseUrl: 'https://mock.invalid/v1', apiKeyRef: 'MOCK_KEY', status: 'connected',
  };
}

function modelFixture(modelId = 'requested-model'): ModelConfig {
  return { ...INITIAL_MODELS[0], id: 'mock-model', providerId: 'mock', providerName: 'Mock', name: 'Mock', modelId };
}

function slotHarness() {
  const root = tempDir('trust-slot-');
  const db = openDb(root);
  const runtime = new AgentRuntime(db, fakeVault);
  const model = modelFixture();
  const provider = providerFixture();
  const task: TaskRecord = {
    ...structuredClone(INITIAL_TASKS[0]),
    id: 'slot-task', workspacePath: root,
    stream: [{ id: 'm-call', seq: 1, kind: 'agent', timestamp: '12:00:00' }],
    ledger: [], spentCny: 0, budgetCny: 10, turnCount: 1,
  };
  task.runtime = newBoard(task, '信任边界测试', root, digest('revision'));
  db.saveTask(task);
  const run = new TaskRun(task, () => {});
  runtime.activeRuns.set(task.id, run);
  return { root, db, runtime, model, provider, task, run };
}

function openAiFrame(options: {
  content?: string;
  toolCalls?: unknown[];
  finish?: string;
  model?: string;
  done?: boolean;
  usage?: Record<string, number>;
}) {
  const delta: Record<string, unknown> = {};
  if (options.content !== undefined) delta.content = options.content;
  if (options.toolCalls) delta.tool_calls = options.toolCalls;
  const frame = JSON.stringify({
    ...(options.model ? { model: options.model } : {}),
    choices: [{ delta, ...(options.finish ? { finish_reason: options.finish } : {}) }],
    ...(options.usage ? { usage: options.usage } : {}),
  });
  return `data: ${frame}\n\n` + (options.done === false ? '' : 'data: [DONE]\n\n');
}

function stubFetch(body: string | (() => string)) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(typeof body === 'function' ? body() : body, {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    });
  });
  return calls;
}

async function completeSlot(
  harness: ReturnType<typeof slotHarness>,
  slotId: 'right_arm' | 'torso' | 'head',
  operation = 'test',
) {
  return harness.runtime.completeForSlot(harness.task, slotId, {
    model: harness.model, provider: harness.provider,
  }, {
    itemId: 'm-call', operation, systemPrompt: 'system prompt', userPrompt: 'user prompt',
    signal: harness.run.controller.signal, onDelta: () => {}, requireResponse: true,
  }, false);
}

describe('model identity and truncated completions through completeForSlot', () => {
  it('uses native Flash output across roles, preserves prior receipts, and respects an explicit token budget', async () => {
    const h = slotHarness();
    const provider = { ...h.provider, id: 'deepseek', baseUrl: 'https://api.deepseek.com/v1' };
    const model = { ...h.model, id: 'deepseek:deepseek-flash', providerId: provider.id,
      modelId: 'deepseek-flash', maxContextTokens: 128_000, effectiveContextTokens: 1_000_000,
      inputPricePer1M: null, outputPricePer1M: null, capabilities: { ...h.model.capabilities, toolCalls: true } };
    const bodies: Array<{max_tokens: number}> = [];
    vi.stubGlobal('fetch', async (_input: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(openAiFrame({ model: model.modelId, finish: 'stop', content: 'ok',
        usage: { prompt_tokens: 100, completion_tokens: 50 } }), { status: 200 });
    });
    const generate = (role: 'right_arm' | 'left_arm' | 'torso' | 'throat', op: string) =>
      h.runtime.completeForSlot(h.task, role, { model, provider }, {
        itemId: 'm-call', operation: op, systemPrompt: 'system', userPrompt: 'code',
        tools: [{ name: 'write_file', description: 'write', parameters: { type: 'object', properties: {} } }],
        signal: h.run.controller.signal, onDelta: () => {},
      }, false);
    await generate('right_arm', 'execute/1/main/5');
    await generate('right_arm', 'execute/1/main/5');
    await generate('left_arm', 'execute/1/secondary/5');
    await generate('torso', 'blind/one');
    await generate('throat', 'alignment/extract');
    expect(bodies.map(b => b.max_tokens)).toEqual(Array(4).fill(384_000));
    expect(h.task.ledger.filter(row => row.type === 'usage')).toHaveLength(4);
    h.task.preferences = { tokenLimit: 2000 };
    await generate('right_arm', 'execute/1/main/6');
    expect(bodies[4].max_tokens).toBeGreaterThan(0);
    expect(bodies[4].max_tokens).toBeLessThan(1400);
  });

  it('marks a normal-run model substitution and warns without attributing it silently', async () => {
    const harness = slotHarness();
    const calls = stubFetch(openAiFrame({
      content: 'done', model: 'substituted-model', finish: 'stop',
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    }));
    const result = await completeSlot(harness, 'right_arm');
    expect(calls).toHaveLength(1);
    expect(result.res.error).toBeUndefined();
    expect(result.usedModel.modelId).toBe('requested-model');
    const usage = harness.task.ledger.find(event => event.type === 'usage')!;
    expect(usage.identityUnconfirmed).toBe(true);
    expect(usage.excluded?.join(' ')).toContain('响应模型与请求不符');
    expect(harness.task.stream[0].requestIssues?.join(' ')).toContain('substituted-model');
    expect(harness.task.runtime?.warnings.join(' ')).toContain('模型身份未确认');
    expect(result.costCny).toBeNull();
  });

  it('still completes and prices a normal-run gateway that omits the model, but marks it unconfirmed', async () => {
    const harness = slotHarness();
    stubFetch(openAiFrame({
      content: 'done', finish: 'stop', usage: { prompt_tokens: 100, completion_tokens: 50 },
    }));
    const result = await completeSlot(harness, 'right_arm');
    expect(result.res.error).toBeUndefined();
    const usage = harness.task.ledger.find(event => event.type === 'usage')!;
    expect(usage.identityUnconfirmed).toBe(true);
    expect(usage.costCny).not.toBeNull();
    expect(harness.task.stream[0].requestIssues).toBeUndefined();
    expect(harness.task.runtime?.warnings.join(' ')).toContain('未标识模型');
    expect(harness.task.spentCny).toBeGreaterThan(0);
  });

  it('keeps evaluation rejection for a missing response model', async () => {
    const harness = slotHarness();
    harness.runtime.requireModelIdentity = true;
    stubFetch(openAiFrame({ content: 'done', finish: 'stop' }));
    const result = await completeSlot(harness, 'right_arm');
    expect(result.res.error).toContain('评测响应模型');
    const usage = harness.task.ledger.find(event => event.type === 'usage')!;
    expect(usage.identityUnconfirmed).toBe(true);
    expect(usage.excluded?.join(' ')).toContain('响应模型未确认');
    expect(result.costCny).toBeNull();
  });

  it('treats a length-truncated executor response as incomplete and possibly billed', async () => {
    const harness = slotHarness();
    const calls = stubFetch(openAiFrame({
      content: 'partial executor answer', model: 'requested-model', finish: 'length',
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    }));
    // Produced output may already be billed: record the unknown outcome, mark
    // the model operation unresolved and do not retry it automatically.
    await expect(completeSlot(harness, 'right_arm')).rejects.toThrow('网络中断待核对');
    expect(calls).toHaveLength(1);
    const usage = harness.task.ledger.find(event => event.type === 'usage')!;
    expect(usage.outcomeUnknown).toBe(true);
    expect(usage.excluded?.join(' ')).toContain('待核对');
    expect(harness.db.runs.unknown(harness.task.runtime!.runId)).toEqual(['model/test/mock-model']);
  });

  it('treats a content_filter-truncated reviewer response as incomplete and possibly billed', async () => {
    const harness = slotHarness();
    const calls = stubFetch(openAiFrame({
      content: '{"passed":true,"blockers":[],"checks":[{"id":"C1","status":"passed","evidence":["E1"]}]}',
      model: 'requested-model', finish: 'content_filter',
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    }));
    await expect(completeSlot(harness, 'torso', 'blind/candidate-1')).rejects.toThrow('网络中断待核对');
    expect(calls).toHaveLength(1);
    const usage = harness.task.ledger.find(event => event.type === 'usage')!;
    expect(usage.outcomeUnknown).toBe(true);
    expect(usage.excluded?.join(' ')).toContain('待核对');
    expect(harness.db.runs.unknown(harness.task.runtime!.runId)).toEqual(['model/blind/candidate-1/mock-model']);
  });

  it('preserves the missing-terminal-frame handling', async () => {
    const harness = slotHarness();
    stubFetch(openAiFrame({ content: 'partial without end frame', model: 'requested-model' , done: false }));
    await expect(completeSlot(harness, 'torso', 'blind/candidate-1')).rejects.toThrow('网络中断待核对');
    const usage = harness.task.ledger.find(event => event.type === 'usage')!;
    expect(usage.outcomeUnknown).toBe(true);
    expect(usage.excluded?.join(' ')).toContain('待核对');
    expect(harness.db.runs.unknown(harness.task.runtime!.runId)).toEqual([
      'model/blind/candidate-1/mock-model',
    ]);
  });
});

describe('adapter terminal-frame classification', () => {
  function adapterCall() {
    return streamModelCompletion({
      provider: providerFixture(), model: modelFixture(), vault: fakeVault,
      signal: new AbortController().signal, systemPrompt: 'system', userPrompt: 'user',
      onDelta: () => {},
    });
  }

  it('only accepts stop and tool_calls as normal OpenAI terminal states', async () => {
    stubFetch(openAiFrame({ content: 'ok', model: 'requested-model', finish: 'stop' }));
    const stopped = await adapterCall();
    expect(stopped.error).toBeUndefined();
    expect(stopped.incompleteStream).toBe(false);

    stubFetch(openAiFrame({
      content: '', model: 'requested-model', finish: 'tool_calls',
      toolCalls: [{ index: 0, id: 'call-1', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }],
    }));
    const tools = await adapterCall();
    expect(tools.error).toBeUndefined();
    expect(tools.incompleteStream).toBe(false);
    expect(tools.toolCalls).toHaveLength(1);
    expect(tools.toolCalls[0]).toMatchObject({ name: 'read_file', arguments: { path: 'a.txt' } });
  });

  it.each(['length', 'content_filter'])('rejects finish_reason %s even when [DONE] follows', async (reason) => {
    stubFetch(openAiFrame({ content: 'partial', model: 'requested-model', finish: reason }) +
      'data: [DONE]\n\n');
    const result = await adapterCall();
    expect(result.error).toContain(`finish_reason=${reason}`);
    expect(result.incompleteStream).toBe(true);
    expect(result.outcomeUnknown).toBe(true);
    expect(result.retryable).toBeFalsy();
  });

  it('offers a retryable error when a truncated response produced no output', async () => {
    stubFetch(openAiFrame({ model: 'requested-model', finish: 'length' }));
    const result = await adapterCall();
    expect(result.error).toContain('finish_reason=length');
    expect(result.outcomeUnknown).toBeFalsy();
    expect(result.retryable).toBe(true);
  });

  it('keeps a missing terminal frame incomplete without inventing an error', async () => {
    stubFetch(openAiFrame({ content: 'partial', model: 'requested-model', done: false }));
    const result = await adapterCall();
    expect(result.incompleteStream).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.outcomeUnknown).toBeFalsy();
  });

  it('classifies Anthropic max_tokens as incomplete even though message_stop arrives', async () => {
    const anthropicProvider = {
      ...INITIAL_PROVIDERS.find(provider => provider.id === 'anthropic')!,
      id: 'mock-anthropic', baseUrl: 'https://mock.invalid/v1', apiKeyRef: 'MOCK_KEY', status: 'connected' as const,
    };
    const anthropicModel = { ...modelFixture(), providerId: 'mock-anthropic' };
    const frames = [
      'event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message: { model: 'requested-model', usage: { input_tokens: 10 } } }) + '\n\n',
      'event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }) + '\n\n',
      'event: message_delta\ndata: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 5 } }) + '\n\n',
      'event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n',
    ].join('');
    stubFetch(frames);
    const result = await streamModelCompletion({
      provider: anthropicProvider, model: anthropicModel, vault: fakeVault,
      signal: new AbortController().signal, systemPrompt: 'system', userPrompt: 'user',
      onDelta: () => {},
    });
    expect(result.error).toContain('stop_reason=max_tokens');
    expect(result.incompleteStream).toBe(true);
    expect(result.outcomeUnknown).toBe(true);

    stubFetch(frames.replace('"stop_reason":"max_tokens"', '"stop_reason":"end_turn"'));
    const completed = await streamModelCompletion({
      provider: anthropicProvider, model: anthropicModel, vault: fakeVault,
      signal: new AbortController().signal, systemPrompt: 'system', userPrompt: 'user',
      onDelta: () => {},
    });
    expect(completed.error).toBeUndefined();
    expect(completed.incompleteStream).toBe(false);
  });
});

describe('proof requirements for interactive criteria', () => {
  const diff: Evidence = { id: 'E1', kind: 'diff', label: 'app.js', log: '+<button>', ok: true };
  const browser: Evidence = { id: 'E2', kind: 'browser', label: '首页截图', log: '{}', ok: true, screenshot: 'shot.png' };

  const probe = { kind: 'interaction' as const, file: 'index.html', width: 360, height: 640,
    target: 'dialog', click: 'button', text: 'Saved' };
  const interactive: AcceptanceCheck = { id:'C1', text:'点击按钮后显示弹窗', met:false, requires:'assertion',
    checks:[{ id:'K1',kind:'assertion',probe }] };
  const assertion: Evidence = {
    id:'E3',kind:'assertion',criterion:'C1',validator:'interaction',probe,checkIds:['K1'],
    label:'点击后显示弹窗',log:'ok',ok:true,screenshot:'shot.png',observation:{changed:true,visible:true,match:true,viewport:{width:360,height:640}},
  };

  it('preserves runtime proof and static requirements across translations and descriptions of the same UI', () => {
    for (const text of ['点击按钮后显示弹窗','clicking the button shows the dialog','取消按钮关闭弹窗',
        '上传图片后显示预览','README 说明点击按钮后显示弹窗的步骤','按钮组件','保存成功']) {
      expect(supportsCheck({ ...interactive, text }, [diff], ['E1']), text).toBe(false);
      expect(supportsCheck({ ...interactive, text }, [assertion], ['E3']), text).toBe(true);
      expect(supportsCheck({ id:'C9', text, met:false, checks:[{kind:'diff',target:'app.js',id:'K9'}] },
        [{...diff, checkIds:['K9'],target:'app.js'}], ['E1']), text).toBe(true);
    }
  });

  it('rejects both static diffs and passive screenshots for a bound interaction', () => {
    for (const evidence of [diff,browser,assertion]) {
      const verdict = assess([interactive], JSON.stringify({
        passed:true,blockers:[],checks:[{id:'C1',status:'passed',evidence:[evidence.id]}],
      }), [evidence]);
      expect(verdict.checks[0].status).toBe(evidence===assertion ? 'passed' : 'unverified');
      expect(verdict.passed).toBe(evidence===assertion);
    }
  });

  it('refuses to qualify a report whose behavioral check cites only a diff', () => {
    const criteria = [interactive];
    const diffOnly = assess(criteria, JSON.stringify({
      passed: true, blockers: [], checks: [{ id: 'C1', status: 'passed', evidence: ['E1'] }],
    }), [diff]);
    const binding = {
      candidateId: 'candidate-1', requirementVersion: 2,
      workspaceRevision: digest('revision'), verifiedAt: new Date().toISOString(),
    };
    const evidence = bindEvidence([diff], binding);
    const report: CandidateReport = {
      ...binding, id: 'candidate-1', wave: 1, passed: true, score: 90,
      evidence, checks: [{ ...diffOnly.checks[0], ...binding }], blockers: [],
    };
    expect(qualifies(report, criteria, 2)).toBe(false);

    // The untouched runtimeKernel shape (criteria 'a' + diff) still qualifies.
    const legacyCriteria: AcceptanceCheck[] = [{ id: 'C1', text: 'a', met: false }];
    const legacy = assess(legacyCriteria, JSON.stringify({
      passed: true, blockers: [], checks: [{ id: 'C1', status: 'passed', evidence: ['E1'] }],
    }), [diff]);
    expect(legacy.checks[0].status).toBe('passed');
    const legacyEvidence = bindEvidence([diff], binding);
    const legacyReport: CandidateReport = {
      ...binding, id: 'candidate-1', wave: 1, passed: true, score: 90,
      evidence: legacyEvidence, checks: [{ ...legacy.checks[0], ...binding }], blockers: [],
    };
    expect(qualifies(legacyReport, legacyCriteria, 2)).toBe(true);
  });
});

describe('truncated executor and reviewer in the v2 workflow', () => {
  let server: ReturnType<typeof createFrankensteinServer>;
  let upstream: http.Server;
  let root: string;
  let workspace: string;
  let base: string;
  let requests: { sys: string; model: string; afterTool: boolean }[] = [];
  let truncate: 'executor' | 'reviewer' | null = null;
  let truncateReason: 'length' | 'content_filter' = 'length';

  beforeEach(async () => {
    vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
    root = tempDir('trust-flow-');
    workspace = path.join(root, 'ws');
    fs.mkdirSync(workspace);
    requests = [];
    truncate = null;
    server = createFrankensteinServer({ dataDir: path.join(root, 'data'), defaultWorkspace: workspace });
    upstream = http.createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        const parsed = JSON.parse(body) as { model?: string; messages?: { role: string; content: string }[] };
        const sys = String(parsed.messages?.[0]?.content ?? '');
        const afterTool = parsed.messages?.some(message => message.role === 'tool') ?? false;
        requests.push({ sys, model: String(parsed.model ?? ''), afterTool });
        const role = sys.includes('执行工程师') ? 'executor' : sys.includes('独立盲审') ? 'reviewer' : 'other';
        const reply = (() => {
          if (sys.includes('需求助手')) return { ...fileReading('app.js', '创建 app.js'), what: '创建文件' };
          if (sys.includes('工作台的主控')) return {
            message: '分配', continueTask: true, adjustmentRequested: false, assignments: [],
            executionMode: 'standard', verificationCommands: ['node --check app.js'],
          };
          if (sys.includes('执行工程师')) {
            if (afterTool) return '完成';
            return { tool_calls: [{ index: 0, id: 'write', function: {
              name: 'write_file', arguments: JSON.stringify({ path: 'app.js', content: 'const n = 1' }),
            } }] };
          }
          if (sys.includes('独立盲审')) return {
            passed: true, blockers: [], checks: [{ id: 'C1', status: 'passed', evidence: ['E1'] }],
          };
          return '完成';
        })();
        let delta: Record<string, unknown>;
        let finish: string;
        if (truncate === role) {
          truncate = null;
          delta = { content: typeof reply === 'string' ? reply : JSON.stringify(reply) };
          finish = truncateReason;
        } else if (reply && typeof reply === 'object' && 'tool_calls' in reply) {
          delta = reply as Record<string, unknown>;
          finish = 'tool_calls';
        } else {
          delta = { content: typeof reply === 'string' ? reply : JSON.stringify(reply) };
          finish = 'stop';
        }
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(
          'data: ' + JSON.stringify({
            model: parsed.model, choices: [{ delta, finish_reason: finish }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }) + '\n\ndata: [DONE]\n\n',
        );
      });
    });
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
    await new Promise<void>(resolve => server.server.listen(0, '127.0.0.1', resolve));
    base = 'http://127.0.0.1:' + (server.server.address() as AddressInfo).port;
    const db = server.db;
    db.saveProviders([{
      ...db.getProviders()[0], id: 'mock', protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port + '/v1',
      apiKeyRef: 'MOCK', status: 'connected',
    }]);
    server.vault.setSecret('MOCK', 'test');
    const models = INITIAL_MODELS.slice(0, 4).map(model => ({ ...model, providerId: 'mock' }));
    db.saveModels(models);
    const slots = createEmptyRig();
    slots.head.modelId = models[0].id;
    slots.right_arm.modelId = models[1].id;
    slots.left_arm.modelId = models[2].id;
    slots.torso.modelId = models[3].id;
    db.saveRigSlots(slots);
    await fetch(base + '/api/tasks', {
      method: 'POST',
      body: JSON.stringify({ task: {
        ...INITIAL_TASKS[0], id: 'task', stream: [], ledger: [], workspacePath: workspace,
        turnCount: 0, coordinatorModelId: models[0].id,
      } }),
    });
  });

  afterEach(async () => {
    await server?.close();
    await new Promise<void>(resolve => { if (upstream) upstream.close(() => resolve()); else resolve(); });
  });

  async function send(input: string | { itemId: string; optionId: string }): Promise<TaskRecord> {
    const response = await fetch(base + '/api/tasks/task/messages', {
      method: 'POST',
      body: JSON.stringify(typeof input === 'string'
        ? { content: input, wait: true } : { decision: input, wait: true }),
    });
    return (await response.json()).task as TaskRecord;
  }

  async function start(): Promise<TaskRecord> {
    const draft = await send('创建 app.js 文件');
    expect(draft.state).toBe('问清需求');
    return send({ itemId: draft.alignment!.itemId, optionId: 'confirm' });
  }

  it('pauses instead of accepting a length-truncated executor completion', async () => {
    truncate = 'executor';
    truncateReason = 'length';
    const task = await start();
    expect(task.state).not.toBe('已完成');
    expect(task.runtime?.state).toBe('Paused');
    expect(task.runtime?.recovery?.unresolved.some(key => key.startsWith('model/execute/'))).toBe(true);
    expect(task.delivery?.selected).toBeUndefined();
    expect(task.delivery?.candidates ?? []).toHaveLength(0);
    expect(fs.existsSync(path.join(workspace, 'app.js'))).toBe(false);
    expect(requests.filter(request => request.sys.includes('执行工程师'))).toHaveLength(1);
    expect(task.ledger.some(event => event.type === 'usage' && event.outcomeUnknown)).toBe(true);
  });

  it('pauses instead of accepting a content_filter-truncated reviewer verdict', async () => {
    truncate = 'reviewer';
    truncateReason = 'content_filter';
    const task = await start();
    expect(task.state).not.toBe('已完成');
    expect(task.runtime?.state).toBe('Paused');
    expect(task.runtime?.recovery?.unresolved.some(key => key.startsWith('model/blind/'))).toBe(true);
    expect(task.delivery?.selected).toBeUndefined();
    expect(task.delivery?.candidates.some(candidate => candidate.passed)).not.toBe(true);
    expect(requests.filter(request => request.sys.includes('独立盲审'))).toHaveLength(1);
    expect(task.ledger.some(event => event.type === 'usage' && event.outcomeUnknown)).toBe(true);
  });
});

describe('per-model scheduling',()=>{
  it('limits aliases across conversations and serves unrelated models independently in FIFO order',async()=>{
    const {ModelQueue}=await import('../../server/modelQueue');
    const queue=new ModelQueue();
    const signal=new AbortController().signal;
    const held={...modelFixture(),maxConcurrency:1};
    const release=await queue.acquire(held,signal);
    const order:number[]=[];
    const start=(n:number,model:ModelConfig)=>queue.acquire(model,signal).then(leave=>{
      order.push(n);
      return leave;
    });
    const second=start(2,{...held,id:'alias'});
    const third=start(3,held);
    (await start(4,{...held,modelId:'other'}))();
    (await start(5,{...held,providerId:'another'}))();
    expect(order).toEqual([4,5]);
    release();release();
    const exitSecond=await second;
    expect(order).toEqual([4,5,2]);
    exitSecond();
    (await third)();
    expect(order).toEqual([4,5,2,3]);
  });

  it('pauses and cancels a waiting conversation without reserving or opening a paid operation',async()=>{
    const h=slotHarness();
    h.model.maxConcurrency=1;
    const calls=stubFetch(openAiFrame({content:'ok',model:h.model.modelId}));
    const held=await h.runtime.modelQueue.acquire(h.model,h.run.controller.signal);
    const queue=vi.spyOn(h.runtime.modelQueue,'acquire');
    const reserve=vi.spyOn(h.run.budget,'reserve');
    const waiting=completeSlot(h,'right_arm','queued');
    await vi.waitFor(()=>expect(queue).toHaveBeenCalledTimes(1));
    expect(await h.run.requestPause()).toBe(true);
    expect(h.run.resume()).toBe(true);
    await vi.waitFor(()=>expect(queue).toHaveBeenCalledTimes(2));
    h.run.controller.abort();
    await expect(waiting).rejects.toThrow();
    expect(reserve).not.toHaveBeenCalled();
    expect(h.db.runs.unknown(h.task.runtime!.runId)).toEqual([]);
    expect(calls).toHaveLength(0);
    held();
    h.run.finish();
    (await h.runtime.modelQueue.acquire(h.model,new AbortController().signal))();
  });

  it('lets settled calls replay even if the same model is currently full',async()=>{
    const h=slotHarness();
    h.model.maxConcurrency=1;
    const calls=stubFetch(openAiFrame({content:'ok',model:h.model.modelId}));
    await completeSlot(h,'right_arm','once');
    const held=await h.runtime.modelQueue.acquire(h.model,h.run.controller.signal);
    try {
      const replay=await completeSlot(h,'right_arm','once');
      expect(replay.res.text).toBe('ok');
      expect(calls).toHaveLength(1);
    } finally {held();h.run.finish();}
  });
});

it.each([402,503])('suspends queued calls to an unavailable provider on %s and only retries outstanding work after recovery',async status=>{
  const h=slotHarness();
  h.model.maxConcurrency=1;
  let requests=0;
  const ok=()=>new Response(openAiFrame({content:'ok',model:h.model.modelId,finish:'stop',usage:{prompt_tokens:20,completion_tokens:4}}));
  vi.stubGlobal('fetch',async()=>{
    requests++;
    if(requests===2)return new Response(JSON.stringify({error:{type:'no_available_account'}}),{status});
    return ok();
  });
  await completeSlot(h,'right_arm','existing');
  const reserve=vi.spyOn(h.run.budget,'reserve');
  const pending=await Promise.allSettled([completeSlot(h,'right_arm','first'),completeSlot(h,'torso','second')]);
  expect(requests).toBe(2);
  expect(reserve).toHaveBeenCalledTimes(1);
  const declined={cause:'environment',retryable:true,message:expect.stringContaining(status===402?'余额':'账号')};
  for(const result of pending)expect(result).toMatchObject({status:'rejected',reason:declined});
  expect((await completeSlot(h,'right_arm','existing')).res.text).toBe('ok');
  await expect(completeSlot(h,'right_arm','third')).rejects.toMatchObject(declined);
  expect(requests).toBe(2);
  expect(h.db.runs.unknown(h.task.runtime!.runId)).toEqual([]);
  expect(h.db.runs.operation(h.task.runtime!.runId,'model/second/'+h.model.id)).toBeUndefined();
  h.run.finish();
  h.run=new TaskRun(h.task,()=>{});
  h.runtime.activeRuns.set(h.task.id,h.run);
  try{
    for(const action of ['existing','first','second']){
      expect((await completeSlot(h,action==='second'?'torso':'right_arm',action)).res.text).toBe('ok');
    }
    expect(requests).toBe(4);
  }finally{h.run.finish()}
});
