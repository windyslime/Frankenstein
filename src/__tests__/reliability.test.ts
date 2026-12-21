// @vitest-environment node
// Regression coverage for the state-machine and recovery audit findings:
// 1. a failed verification in one competition lane must not strand the next
//    lane in Verifying (illegal Verifying -> Executing);
// 2. recovery replays checkpoints without duplicating already-recorded
//    lifecycle events or checkpoints, while genuinely new waves are kept;
// 3. a recovery budget extension and TaskRecovered commit atomically, so a
//    transient failure followed by a retry adds the money exactly once.
import { fileReading, meteredPrices } from './reading';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createFrankensteinServer } from '../../server/index';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';
import { createEmptyRig } from '../data/anatomicalSlots';
import type { TaskDecision, TaskRecord } from '../types/domain';

let root: string,
  workspace: string,
  server: ReturnType<typeof createFrankensteinServer>,
  upstream: http.Server;
const url = (s: http.Server) => 'http://127.0.0.1:' + (s.address() as AddressInfo).port;
const listen = (s: http.Server) => new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
const requests: { sys: string; prompt: string; model: string; tools: string[] }[] = [];
let mode: string, attempts: number, reviews: number;
let reply: (sys: string, prompt: string, afterTool: boolean) => unknown;

beforeEach(async () => {
  vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'reliability-'));
  workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace);
  server = createFrankensteinServer({ dataDir: path.join(root, 'data'), defaultWorkspace: workspace });
  requests.length = attempts = reviews = 0;
  mode = 'standard';
  reply = (sys, _, afterTool) => {
    if (sys.includes('需求助手')) return { ...fileReading('app.js', '入口', '兼容'), what: '创建文件' };
    if (sys.includes('工作台的主控'))
      return {
        message: '分配',
        continueTask: true,
        adjustmentRequested: false,
        assignments: [],
        executionMode: mode,
        acceptanceCriteria: ['不能覆盖清单'],
        verificationCommands: ['node --check app.js'],
      };
    if (sys.includes('执行工程师')) {
      if (afterTool) return 'PRIVATE_THOUGHT';
      attempts++;
      return {
        tool_calls: [
          {
            index: 0,
            id: 'write',
            function: {
              name: 'write_file',
              arguments: JSON.stringify({ path: 'app.js', content: 'const n = ' + attempts }),
            },
          },
        ],
      };
    }
    if (sys.includes('旧缺陷')) return { resolved: true, blockers: [] };
    if (sys.includes('独立盲审')) {
      reviews++;
      return {
        passed: true,
        score: reviews === 2 ? 95 : 50,
        blockers: [],
        checks: ['C1', 'C2'].map((id) => ({ id, status: 'passed', evidence: ['E1'] })),
      };
    }
    return '完成';
  };
  upstream = http.createServer((req, res) => {
    let body = '';
    req.on('data', (b) => (body += b));
    req.on('end', () => {
      const { messages, model, tools = [] } = JSON.parse(body);
      const sys = messages[0].content,
        prompt = messages[1].content;
      requests.push({ sys, prompt, model, tools: tools.map((t: { function: { name: string } }) => t.function.name) });
      const out = reply(sys, prompt, messages.length > 2);
      if (out && typeof out==='object' && 'rejectWithStatus' in out) {
        res.writeHead(Number(out.rejectWithStatus),{'content-type':'application/json'});
        res.end(JSON.stringify({error:{message:'Please contact your provider'}}));
        return;
      }
      const delta =
        out && typeof out === 'object' && 'tool_calls' in out
          ? out
          : { content: typeof out === 'string' ? out : JSON.stringify(out) };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: ' +
          JSON.stringify({ model, choices: [{ delta }], usage: { prompt_tokens: 120, completion_tokens: 60 } }) +
          '\n\ndata: [DONE]\n\n',
      );
    });
  });
  await Promise.all([listen(upstream), listen(server.server)]);
  const db = server.db;
  db.saveProviders([
    {
      ...db.getProviders()[0],
      id: 'mock',
      protocol: 'openai-compatible',
      baseUrl: url(upstream) + '/v1',
      apiKeyRef: 'MOCK',
      status: 'connected',
    },
  ]);
  server.vault.setSecret('MOCK', 'test');
  const models = INITIAL_MODELS.slice(0, 4).map((m) => ({ ...m, providerId: 'mock' }));
  db.saveModels(models);
  const slots = createEmptyRig();
  slots.head.modelId = models[0].id;
  slots.right_arm.modelId = models[1].id;
  slots.left_arm.modelId = models[2].id;
  slots.torso.modelId = models[3].id;
  db.saveRigSlots(slots);
  await fetch(url(server.server) + '/api/tasks', {
    method: 'POST',
    body: JSON.stringify({
      task: {
        ...INITIAL_TASKS[0],
        id: 'task',
        stream: [],
        ledger: [],
        workspacePath: workspace,
        turnCount: 0,
        coordinatorModelId: models[0].id,
      },
    }),
  });
});

afterEach(async () => {
  await server.close();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function send(input: string | TaskDecision): Promise<TaskRecord> {
  const res = await fetch(url(server.server) + '/api/tasks/task/messages', {
    method: 'POST',
    body: JSON.stringify({
      ...(typeof input === 'string' ? { content: input } : { decision: input }),
      wait: true,
    }),
  });
  return (await res.json()).task;
}

async function start() {
  const draft = await send('创建 app.js 文件');
  expect(draft.state).toBe('问清需求');
  return send({ itemId: draft.alignment!.itemId, optionId: 'confirm' });
}

async function preferences(preferences: unknown) {
  return fetch(url(server.server) + '/api/tasks/task/preferences', {
    method: 'PUT',
    body: JSON.stringify({ turnCount: 0, preferences }),
  });
}

async function recover(task: TaskRecord, additionalCny?: number) {
  const result = await fetch(url(server.server) + '/api/tasks/task/recover', {
    method: 'POST',
    body: JSON.stringify({
      runId: task.runtime?.runId,
      turnCount: task.turnCount,
      seq: task.runtime?.seq,
      additionalCny,
      wait: true,
    }),
  });
  return { status: result.status, ...(await result.json()) } as { status: number; task?: TaskRecord; error?: string };
}

// Kill the real engine in a child process right after the named event commits,
// then let a fresh instance observe the interrupted run exactly as a restart.
async function killAfter(eventName: string, occurrence = 1) {
  const draft = await send('创建 app.js 文件');
  const script = [
    "import { createFrankensteinServer } from './server/index.ts'",
    'const engine = createFrankensteinServer(' + JSON.stringify({ dataDir: server.db.dataDir, defaultWorkspace: workspace }) + ')',
    'let hit = 0; engine.db.runs.subscribe(event => { if(event.type === ' + JSON.stringify(eventName) +
      ' && ++hit === ' + occurrence + ") process.kill(process.pid, 'SIGKILL'); })",
    "const result = await engine.orchestrator.runTaskTurn('task', " +
      JSON.stringify({ itemId: draft.alignment!.itemId, optionId: 'confirm' }) + ')',
    'console.error(JSON.stringify(result?.runtime?.errors))',
    'process.exit(1)',
  ].join('\n');
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    timeout: 15000,
    env: { PATH: process.env.PATH, TMPDIR: root, HOME: root, FRANKENSTEIN_DISABLE_KEYCHAIN: '1' },
  });
  let log = '';
  child.stderr.on('data', (data) => { log += data; });
  const [, signal] = await once(child, 'close');
  expect(signal, log).toBe('SIGKILL');
  server.db.runs.interruptAbandoned();
  return server.db.getTask('task')!;
}

// Two events are "equivalent" when they describe the same event for the same
// candidate. Recovery must not append a second copy of any of them.
function duplicateEvents(events: ReturnType<typeof server.db.runs.events>) {
  const counts = new Map<string, number>();
  for (const e of events) {
    const key = [e.type, e.detail, e.candidateId ?? ''].join('|');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()].filter(([, n]) => n > 1);
}

function countByType(events: ReturnType<typeof server.db.runs.events>) {
  const counts: Record<string, number> = {};
  for (const e of events) counts[e.type] = (counts[e.type] ?? 0) + 1;
  return counts;
}

function failFirstReview() {
  const base = reply;
  reply = (sys, prompt, afterTool) => {
    if (sys.includes('独立盲审')) {
      reviews++;
      const ok = reviews > 1;
      return {
        passed: ok, score: ok ? 95 : 40, blockers: ok ? [] : ['首次验收未通过'],
        checks: ['C1', 'C2'].map((id) => ({ id, status: ok ? 'passed' : 'failed', evidence: ['E1'] })),
      };
    }
    return base(sys, prompt, afterTool);
  };
}

function useGraph() {
  const base = reply;
  const nodes = ['one', 'two', 'join'].map((id, index) => ({
    id, owner: index === 1 ? 'left_arm' : 'right_arm', input: 'shared', output: id + '.js', files: [id + '.js'],
    contract: 'export values', acceptance: ['C1', 'C2'], dependencies: index === 2 ? ['one', 'two'] : [],
    timeoutMs: 10000, retries: 1, budgetCny: 0.5,
  }));
  reply = (sys, prompt, after) => {
    if (sys.includes('需求助手')) return fileReading('join.js', '入口', '兼容');
    if (sys.includes('工作台的主控')) return {
      message: 'graph', continueTask: true, adjustmentRequested: false,
      assignments: [], executionMode: 'cooperate', nodes, verificationCommands: ['node --check join.js'],
    };
    if (sys.includes('独立决策审查员')) return { approved: true, issues: [] };
    if (sys.includes('执行工程师') && !after) {
      const id = nodes.find((n) => sys.includes('"id":"' + n.id + '"'))!.id;
      return { tool_calls: [{ index: 0, id: 'write-' + id, function: { name: 'write_file', arguments: JSON.stringify({
        path: id + '.js', content: 'const ' + id + '=true',
      }) } }] };
    }
    return base(sys, prompt, after);
  };
}

it.each(['sequential', 'parallel'] as const)(
  'lets the second competition lane run and be judged when the first verification throws (%s)',
  async (strategy) => {
    expect((await preferences({ mode: 'compete', strategy })).status).toBe(200);
    const realBegin = server.db.runs.begin.bind(server.db.runs);
    let thrown = false;
    vi.spyOn(server.db.runs, 'begin').mockImplementation((runId: string, key: string, input: unknown) => {
      if (!thrown && key.startsWith('verify/')) {
        thrown = true;
        throw new Error('模拟第一路验证瞬时失败');
      }
      return realBegin(runId, key, input);
    });
    const done = await start();
    expect(thrown).toBe(true);
    expect(attempts).toBe(2);
    expect(done.runtime?.state, JSON.stringify(done.runtime?.errors)).toBe('Completed');
    expect(done.runtime?.errors ?? []).toHaveLength(0);
    expect(done.delivery?.candidates).toHaveLength(2);
    expect(done.delivery?.candidates[0].passed).toBe(false);
    expect(done.delivery?.candidates[0].blockers.join(' ')).toContain('模拟第一路验证瞬时失败');
    const [failed, passed] = done.delivery!.candidates;
    for (const candidate of [failed, passed]) {
      const calls = done.ledger.filter(e => e.candidateId === candidate.id);
      const work = calls.filter(e => e.type === 'usage' && e.operation?.startsWith('execute/'));
      expect(calls.filter(e => e.type === 'tool')).toHaveLength(1);
      expect(work).toHaveLength(2);
      expect(candidate.tokens).toBe(360);
      expect(candidate.authorIds).toEqual([work[0].modelId]);
      expect(candidate.costCny).toBe(work.some(e=>e.excluded?.length) ? null : work.reduce((n,e)=>n+e.costCny!,0));
      expect(server.db.runs.get(done.runtime!.runId,'candidate/1/'+candidate.lane)).toBe(candidate.id);
    }
    expect(failed.reviewTokens).toBeUndefined();
    expect(passed.reviewTokens).toBe(180);
    expect(done.delivery?.candidates[1].passed).toBe(true);
    expect(done.delivery?.selected).toBe(done.delivery?.candidates[1].id);
    expect(reviews).toBe(1);
    expect(fs.readFileSync(path.join(workspace, 'app.js'), 'utf8')).toContain('const n = ');
  },
);

it.each([
  ['VerificationFinished', 16],
  ['ReviewFinished', 18],
  ['CandidateSelected', 20],
])('recovers after %s without duplicating recorded lifecycle events', async (eventName, beforeCount) => {
  // A fresh run records 20 events and 7 model requests for this fixture.
  const paused = await killAfter(eventName);
  const before = server.db.runs.events('task');
  expect(before).toHaveLength(beforeCount);
  const result = await recover(paused);
  expect(result.status, result.error).toBe(200);
  const after = server.db.runs.events('task');
  // 20 fresh-run events + TaskInterrupted + TaskRecovered + StateChanged.
  expect(after).toHaveLength(23);
  expect(duplicateEvents(after)).toEqual([]);
  expect(after.map((e) => e.seq)).toEqual(after.map((_, i) => i + 1));
  expect(after.filter((e) => e.type === 'RouteChanged')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'AgentAssigned')).toHaveLength(4);
  expect(after.filter((e) => e.type === 'ExecutionStarted')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'ArtifactChanged')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'VerificationFinished')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'CheckpointCreated').map((e) => e.detail.split(' · ')[0]))
    .toEqual(['executed', 'verified', 'reviewed', 'published']);
  expect(after.filter((e) => e.type === 'CandidateSelected')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'TaskCompleted')).toHaveLength(1);
  // The missing blind review is the only new model request.
  expect(requests).toHaveLength(7);
  expect(result.task?.runtime?.state, JSON.stringify(result.task?.runtime?.errors)).toBe('Completed');
});

it.each([
  ['ReworkRequested', 1],
  ['StateChanged', 1],
  ['ReviewFinished', 2],
  ['CandidateSelected', 1],
])('keeps the genuine second wave when recovering after %s', async (eventName, occurrence) => {
  failFirstReview();
  const paused = await killAfter(eventName, occurrence);
  const result = await recover(paused);
  expect(result.status, result.error).toBe(200);
  const after = server.db.runs.events('task');
  // A clean failing-first-wave run records 29 events and makes 12 requests.
  expect(after).toHaveLength(32);
  // ExecutionStarted is legitimately emitted once per wave; every other
  // (type, detail, candidate) triple appears exactly as often as in a clean run.
  expect(duplicateEvents(after).filter(([key]) => !key.startsWith('ExecutionStarted|'))).toEqual([]);
  expect(countByType(after)).toEqual({
    TaskCreated: 1, StateChanged: 4, RequirementConfirmed: 1, PlanGenerated: 1, RouteChanged: 1,
    AgentAssigned: 4, ExecutionStarted: 2, CheckpointCreated: 7, ArtifactChanged: 2,
    VerificationFinished: 2, ReviewFinished: 2, ReworkRequested: 1, CandidateSelected: 1,
    TaskCompleted: 1, TaskInterrupted: 1, TaskRecovered: 1,
  });
  expect(after.filter((e) => e.type === 'ReworkRequested')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'StateChanged' && e.detail === '从最佳候选继续修复')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'ExecutionStarted')).toHaveLength(2);
  expect(after.filter((e) => e.type === 'CheckpointCreated' && e.detail.startsWith('executed · 2'))).toHaveLength(1);
  expect(attempts).toBe(2);
  expect(reviews).toBe(2);
  expect(requests).toHaveLength(12);
  expect(result.task?.runtime?.state, JSON.stringify(result.task?.runtime?.errors)).toBe('Completed');
  expect(result.task?.runtime?.errors).toHaveLength(1);
  expect(result.task?.delivery?.candidates.map((c) => c.wave)).toEqual([1, 2]);
});

it.each([
  ['PlanReviewed', 1],
  ['NodeChanged', 3],
  ['NodeChanged', 5],
])('recovers a dependency-graph run after %s without replaying node or review events', async (eventName, occurrence) => {
  useGraph();
  const paused = await killAfter(eventName, occurrence);
  const result = await recover(paused);
  expect(result.status, result.error).toBe(200);
  const after = server.db.runs.events('task');
  // A clean three-node run records 31 events and makes 12 requests.
  expect(after).toHaveLength(34);
  expect(duplicateEvents(after)).toEqual([]);
  expect(after.filter((e) => e.type === 'PlanReviewed')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'NodeChanged')).toHaveLength(6);
  expect(after.filter((e) => e.type === 'ArtifactChanged')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'VerificationFinished')).toHaveLength(1);
  expect(requests).toHaveLength(12);
  expect(result.task?.runtime?.state, JSON.stringify(result.task?.runtime?.errors)).toBe('Completed');
  expect(result.task?.runtime?.nodes.map((n) => n.status)).toEqual(['done', 'done', 'done']);
  expect(fs.readdirSync(workspace).sort()).toEqual(['join.js', 'one.js', 'two.js']);
});

it('keeps only the genuine deferred-review outcome when a budget resume completes', async () => {
  const { db } = server;
  db.saveModels(db.getModels().map((m) => ({ ...m, ...meteredPrices })));
  db.saveTask({ ...db.getTask('task')!, budgetCny: 0.89 });
  const interrupted = await start();
  expect(interrupted.runtime?.state).toBe('Paused');
  const before = server.db.runs.events('task');
  expect(before).toHaveLength(19);
  expect(interrupted.delivery?.published).toBe(false);
  expect(interrupted.runtime?.publishedRevision).toBeUndefined();
  expect(fs.readdirSync(workspace)).toEqual([]);
  expect(countByType(before)).toMatchObject({
    RouteChanged: 1, AgentAssigned: 4, ExecutionStarted: 1, ArtifactChanged: 1, VerificationFinished: 1,
  });

  const result = await recover(interrupted, 2);
  expect(result.status, result.error).toBe(200);
  const after = server.db.runs.events('task');
  expect(after).toHaveLength(27);
  expect(result.task?.delivery?.published).toBe(true);
  // (a) Unchanged restored work is not recorded again.
  expect(after.filter((e) => e.type === 'RouteChanged')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'AgentAssigned')).toHaveLength(4);
  expect(after.filter((e) => e.type === 'ExecutionStarted')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'ArtifactChanged')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'VerificationFinished')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'BudgetExtended')).toHaveLength(1);
  expect(after.filter((e) => e.type === 'TaskRecovered')).toHaveLength(1);
  // (b) The deferred review that can only finish after the top-up is a new
  // outcome: one reviewed checkpoint, verdict, publication and selection.
  const recoveryEvents = after.slice(before.length);
  expect(countByType(recoveryEvents)).toEqual({
    BudgetExtended: 1, TaskRecovered: 1, StateChanged: 1, CheckpointCreated: 2,
    ReviewFinished: 1, CandidateSelected: 1, TaskCompleted: 1,
  });
  expect(recoveryEvents.filter((e) => e.type === 'CheckpointCreated').map((e) => e.detail.split(' · ')[0]))
    .toEqual(['reviewed', 'published']);
  expect(recoveryEvents.filter((e) => e.type === 'ReviewFinished').map((e) => e.detail)).toEqual(['逐项通过']);
  expect(after.filter((e) => e.type === 'CheckpointCreated').map((e) => e.detail.split(' · ')[0]))
    .toEqual(['executed', 'verified', 'reviewed', 'reviewed', 'published']);
  expect(after.filter((e) => e.type === 'ReviewFinished')).toHaveLength(2);
  // The earlier deferred outcome still exists once in the pre-recovery trail.
  expect(before.filter((e) => e.type === 'CheckpointCreated').map((e) => e.detail.split(' · ')[0]))
    .toEqual(['executed', 'verified', 'reviewed']);
  expect(before.filter((e) => e.type === 'ReviewFinished')).toHaveLength(1);
  expect(before.filter((e) => e.type === 'ReviewFinished')[0].detail).not.toBe('逐项通过');
  // Only the missing blind review is issued.
  expect(requests).toHaveLength(6);
  expect(result.task?.runtime?.state, JSON.stringify(result.task?.runtime?.errors)).toBe('Completed');
});

it('commits budget extension and TaskRecovered atomically and retries without double adding', async () => {
  const { db } = server;
  db.saveModels(db.getModels().map((m) => ({ ...m, ...meteredPrices })));
  db.saveTask({ ...db.getTask('task')!, budgetCny: 0.89 });
  const interrupted = await start();
  expect(interrupted.runtime?.state).toBe('Paused');
  expect(interrupted.runtime?.recovery).toBeDefined();
  const budgetBefore = interrupted.budgetCny;
  const eventsBefore = server.db.runs.events('task');
  const requestsBefore = requests.length;

  // Fail the recovery transaction once after both events were appended and
  // their in-memory effect was applied (SQLite busy / crash stand-in).
  const realSave = server.db.saveTask.bind(server.db);
  let failures = 1;
  vi.spyOn(server.db, 'saveTask').mockImplementation((value) => {
    if (failures > 0 && value.runtime?.recovering) {
      failures--;
      throw new Error('SQLITE_BUSY: database is locked');
    }
    realSave(value);
  });

  const failed = await recover(interrupted, 2);
  expect(failed.status).toBe(409);
  expect(failed.error).toContain('SQLITE_BUSY');
  const afterFailure = server.db.getTask('task')!;
  expect(afterFailure.budgetCny).toBe(budgetBefore);
  expect(afterFailure.runtime?.recovery).toBeDefined();
  expect(afterFailure.runtime?.state).toBe('Paused');
  expect(afterFailure.runtime?.seq).toBe(interrupted.runtime?.seq);
  expect(afterFailure.runtime?.recoveryCount).toBeUndefined();
  expect(server.db.runs.events('task')).toEqual(eventsBefore);

  // The same ticket can be retried; the extension is applied exactly once.
  const result = await recover(interrupted, 2);
  expect(result.status, result.error).toBe(200);
  const events = server.db.runs.events('task');
  expect(events.filter((e) => e.type === 'BudgetExtended')).toHaveLength(1);
  expect(events.filter((e) => e.type === 'TaskRecovered')).toHaveLength(1);
  expect(events.filter((e) => e.type === 'BudgetExtended')[0].seq)
    .toBeLessThan(events.filter((e) => e.type === 'TaskRecovered')[0].seq);
  expect(result.task?.budgetCny).toBeCloseTo(budgetBefore + 2);
  expect(result.task?.runtime?.recovery).toBeUndefined();
  expect(result.task?.runtime?.state, JSON.stringify(result.task?.runtime?.errors)).toBe('Completed');
  // Only the missing blind review is issued after the top-up.
  expect(requests.length - requestsBefore).toBe(1);
  expect(requests.at(-1)?.sys).toContain('独立盲审');
  // Replaying the same authorization again is refused and cannot add funds.
  expect((await recover(interrupted, 2)).status).toBe(409);
  expect(server.db.getTask('task')?.budgetCny).toBeCloseTo(budgetBefore + 2);
});

it.each(['after write','blind review'])('preserves confirmed work on HTTP 402 during %s until explicit recovery', async (stage) => {
  const original=reply;
  let declines=0;
  reply=(sys,prompt,afterTool)=>{
    if(stage==='blind review'?sys.includes('独立盲审'):sys.includes('执行工程师')&&afterTool){
      declines++;
      return {rejectWithStatus:402};
    }
    return original(sys,prompt,afterTool);
  };
  const blocked=await start();
  expect(blocked.runtime?.state).toBe('Paused');
  expect(declines).toBe(1);
  expect(blocked.runtime?.recovery).toBeDefined();
  expect(blocked.runtime?.errors.at(-1)).toMatchObject({cause:'environment',retryable:true,message:expect.stringContaining('余额')});
  expect(fs.readdirSync(workspace)).toEqual([]);
  expect(attempts).toBe(1);
  reply=original;
  const resumed=await recover(blocked);
  expect(resumed.status,resumed.error).toBe(200);
  expect(resumed.task?.runtime?.state).toBe('Completed');
  expect(resumed.task?.delivery?.published).toBe(true);
  expect(fs.readFileSync(path.join(workspace,'app.js'),'utf8')).toBe('const n = 1');
  expect(attempts).toBe(1);
  expect(reviews).toBe(1);
  const types=countByType(server.db.runs.events('task'));
  expect(types.ArtifactChanged).toBe(1);
  expect(types.VerificationFinished).toBe(1);
  expect(types.BudgetExtended).toBeUndefined();
});
