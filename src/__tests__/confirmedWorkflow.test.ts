// @vitest-environment node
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
let denied: string | undefined;
let denyFirstExecutor = false;
let breakStream: ((sys: string, prompt: string) => boolean) | undefined;
let returnedModel: string | undefined;
let reply: (sys: string, prompt: string, afterTool: boolean) => unknown;
beforeEach(async () => {
  vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'confirmed-'));
  workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace);
  server = createFrankensteinServer({ dataDir: path.join(root, 'data'), defaultWorkspace: workspace });
  requests.length = attempts = reviews = 0;
  mode = 'standard';
  denied = undefined;
  denyFirstExecutor = false;
  breakStream = undefined;
  returnedModel = undefined;
  reply = (sys, _, afterTool) => {
    if (sys.includes('需求助手')) return { goal: '创建文件', criteria: ['入口', '兼容'] };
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
      if (denyFirstExecutor && sys.includes('执行工程师')) denied ??= model;
      if (model === denied && (!denyFirstExecutor || sys.includes('执行工程师'))) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'model not allowed' } }));
        return;
      }
      if (breakStream?.(sys, prompt)) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: '未完成响应' } }] }) + '\n\n');
        setTimeout(() => res.destroy(), 40);
        return;
      }
      const out = reply(sys, prompt, messages.length > 2);
      const delta =
        out && typeof out === 'object' && 'tool_calls' in out
          ? out
          : { content: typeof out === 'string' ? out : JSON.stringify(out) };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: ' +
          JSON.stringify({ model: returnedModel, choices: [{ delta }], usage: { prompt_tokens: 120, completion_tokens: 60 } }) +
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
  expect(attempts).toBe(0);
  return send({ itemId: draft.alignment!.itemId, optionId: 'confirm' });
}
it('freezes independently extracted criteria and publishes only the highest qualified candidate', async () => {
  mode = 'compete';
  const task = await start();
  expect(task.state, JSON.stringify(task.stream.slice(-2))).toBe('已完成');
  expect(task.brief.acceptanceCriteria.map((c) => c.text)).toEqual(['入口', '兼容']);
  expect(task.delivery?.candidates).toHaveLength(2);
  expect(fs.readFileSync(path.join(workspace, 'app.js'), 'utf8')).toBe('const n = 2');
  expect(task.delivery?.candidates[0].evidence.some((e) => e.kind === 'command' && e.ok)).toBe(true);
  for (const r of requests.filter((r) => r.sys.includes('独立盲审')))
    expect(r.prompt).not.toContain('PRIVATE_THOUGHT');
  expect(Object.keys(server.db.deliveryMemory(workspace))).toHaveLength(4);
});

it('ignores stale confirmation after a clarification and does not run the executor', async () => {
  const first = await send('更新入口');
  const revised = await send({
    itemId: first.alignment!.itemId,
    optionId: 'custom',
    customAnswer: '还需要兼容旧版',
  });
  expect(revised.alignment!.request).toContain('还需要兼容旧版');
  expect(await send({ itemId: first.alignment!.itemId, optionId: 'confirm' })).toBeUndefined();
  expect(attempts).toBe(0);
});

it('keeps the stronger partial result, rechecks old defects only after fresh judgment and lists missing evidence', async () => {
  const base = reply;
  reply = (sys, prompt, tool) => {
    if (sys.includes('独立盲审')) {
      reviews++;
      return {
        passed: true,
        blockers: ['SENTINEL_BUG'],
        checks: reviews === 1 ? [{ id: 'C1', status: 'passed', evidence: ['E1'] }] : [],
      };
    }
    return base(sys, prompt, tool);
  };
  const task = await start();
  expect(task.state).toBe('等你拍板');
  expect(reviews).toBe(3);
  expect(task.brief.acceptanceCriteria.map((c) => c.status)).toEqual(['passed', 'unverified']);
  expect(task.stream.at(-1)?.verdict?.passedCases).toBe(1);
  expect(fs.readFileSync(path.join(workspace, 'app.js'), 'utf8')).toBe('const n = 1');
  expect(
    requests.filter((r) => r.sys.includes('独立盲审')).every((r) => !r.prompt.includes('SENTINEL_BUG')),
  ).toBe(true);
  expect(requests.some((r) => r.sys.includes('旧缺陷') && r.prompt.includes('SENTINEL_BUG'))).toBe(true);
});

it('merges disjoint work from the same base and validates the integrated output', async () => {
  mode = 'cooperate';
  const base = reply;
  reply = (sys, prompt, tool) => {
    const out = base(sys, prompt, tool);
    if (sys.includes('执行工程师') && prompt.includes('只完成副手范围') && !tool) {
      return {
        tool_calls: [
          {
            index: 0,
            id: 'test',
            function: {
              name: 'write_file',
              arguments: JSON.stringify({ path: 'tests/check.js', content: 'ok' }),
            },
          },
        ],
      };
    }
    return out;
  };
  const task = await start();
  expect(task.state).toBe('已完成');
  expect(task.diffFiles.map((f) => f.path)).toEqual(['app.js', 'tests/check.js']);
  expect(task.delivery?.candidates).toHaveLength(1);
});

it('does not allow a later successful check to hide a failing command', async () => {
  const base = reply;
  reply = (sys, prompt, tool) => {
    if (sys.includes('工作台的主控'))
      return {
        message: '开始',
        continueTask: true,
        adjustmentRequested: false,
        assignments: [],
        executionMode: 'fast',
        verificationCommands: ['node --check missing.js', 'node --check app.js'],
      };
    return base(sys, prompt, tool);
  };
  const task = await start();
  expect(task.state).toBe('等你拍板');
  expect(task.terminalOutput.command).toContain('missing.js');
  expect(task.delivery?.candidates[0].checks.every((c) => c.met)).toBe(false);
});

it('does not call a model with exhausted budget', async () => {
  const task = server.db.getTask('task')!;
  task.budgetCny = task.spentCny;
  server.db.saveTask(task);
  expect((await send('创建 app.js')).state).toBe('等你拍板');
  expect(requests).toHaveLength(0);
  expect(fs.readdirSync(workspace)).toEqual([]);
});

it('stops before another inference when a review consumes the remaining budget', async () => {
  mode = 'compete';
  const db = server.db;
  db.saveModels(db.getModels().map((m) => ({ ...m, inputPricePer1M: 1000, outputPricePer1M: 1000 })));
  const task = db.getTask('task')!;
  task.budgetCny = task.spentCny + 1.25;
  db.saveTask(task);
  const base = reply;
  reply = (sys, prompt, tool) =>
    sys.includes('独立盲审')
      ? { passed: false, blockers: ['边界失败'], checks: [] }
      : base(sys, prompt, tool);
  const result = await start();
  expect(result.delivery?.stop).toContain('费用预算耗尽');
  expect(result.state).toBe('等你拍板');
  expect(requests.length).toBe(7);
  expect(fs.readFileSync(path.join(workspace, 'app.js'), 'utf8')).toBe('const n = 1');
});

it('does not mix another candidate into the working tree if a user edits a target during review', async () => {
  const base = reply;
  reply = (sys, prompt, tool) => {
    if (sys.includes('独立盲审')) fs.writeFileSync(path.join(workspace, 'app.js'), 'user');
    return base(sys, prompt, tool);
  };
  const result = await start();
  expect(result.state).toBe('等你拍板');
  expect(result.stream.at(-1)?.content).toContain('工作区已变更');
  expect(fs.readFileSync(path.join(workspace, 'app.js'), 'utf8')).toBe('user');
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'keeps real overview and replay frames after removing temporary trees',
  async () => {
    const base = reply;
    reply = (sys, prompt, tool) => {
      if (sys.includes('执行工程师') && !tool) {
        const html =
          '<body style="background:linear-gradient(30deg,red,blue)"><script>' +
          'window.videoExport={begin(){return {frames:20}},frame(i){document.body.style.background="linear-gradient("+i+"deg,red,blue)"}}</script>';
        return {
          tool_calls: [
            {
              index: 0,
              id: 'html',
              function: {
                name: 'write_file',
                arguments: JSON.stringify({ path: 'index.html', content: html }),
              },
            },
          ],
        };
      }
      if (sys.includes('工作台的主控'))
        return {
          message: '执行',
          continueTask: true,
          adjustmentRequested: false,
          assignments: [],
          executionMode: 'fast',
        };
      return base(sys, prompt, tool);
    };
    const draft = await send('创建 index.html 和 videoExport');
    const done = await send({ itemId: draft.alignment!.itemId, optionId: 'confirm' });
    const shots = done.delivery!.candidates[0].evidence.filter((e) => e.kind === 'browser');
    expect(shots).toHaveLength(4);
    for (const e of shots) {
      expect(e.ok, e.log).toBe(true);
      const res = await fetch(
        url(server.server) + '/api/evidence/' + e.screenshot!.split('/').slice(-2).join('/'),
      );
      expect(res.headers.get('content-type')).toBe('image/png');
      expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(200);
    }
  },
  90000,
);

it('retains a candidate when the last paid inference returns a write instead of a summary', async () => {
  const db = server.db;
  db.saveModels(db.getModels().map((m) => ({ ...m, inputPricePer1M: 1000, outputPricePer1M: 1000 })));
  const task = db.getTask('task')!;
  task.budgetCny = task.spentCny + 0.89;
  db.saveTask(task);
  const result = await start();
  expect(requests).toHaveLength(5);
  expect(result.delivery?.selected).toBeTruthy();
  expect(result.state).toBe('等你拍板');
  expect(result.brief.acceptanceCriteria.every((c) => c.status === 'unverified')).toBe(true);
  expect(fs.readFileSync(path.join(workspace, 'app.js'), 'utf8')).toBe('const n = 1');
});

it('honors a model exclusion introduced during clarification', async () => {
  const db = server.db;
  const slots = db.getRigSlots();
  const models = db.getModels();
  const glm = { ...models[1], id: 'glm-executor', modelId: 'glm-executor', name: 'GLM' };
  db.saveModels([...models, glm]);
  slots.right_arm.modelId = glm.id;
  db.saveRigSlots(slots);
  await send('创建 app.js');
  const revised = await send('不要用 GLM 当主执行');
  const done = await send({ itemId: revised.alignment!.itemId, optionId: 'confirm' });
  expect(done.state).toBe('已完成');
  expect(requests.find((r) => r.sys.includes('执行工程师'))?.model).not.toBe(glm.modelId);
});

it('keeps a simple task on the planned fast path when the two checklists overlap', async () => {
  mode = 'fast';
  const base = reply;
  reply = (sys, prompt, tool) => {
    if (sys.includes('需求助手')) return {
      goal: '创建入口',
      criteria: sys.includes('重点检查')
        ? ['只建入口文件', '打印 OK', '允许末尾换行']
        : ['新建入口', '仅输出 OK', '可换行'],
    };
    if (sys.includes('独立盲审')) return {
      passed: true, blockers: [],
      checks: Array.from({ length: 6 }, (_, i) => ({ id: 'C' + (i + 1), status: 'passed', evidence: ['E1'] })),
    };
    return base(sys, prompt, tool);
  };
  const task = await start();
  expect(task.delivery?.mode).toBe('fast');
  expect(task.delivery?.candidates).toHaveLength(1);
  expect(task.brief.acceptanceCriteria).toHaveLength(6);
});

it('offers only local file tools to a local coding candidate', async () => {
  await start();
  const executor = requests.find((req) => req.sys.includes('执行工程师'))!;
  expect(executor.tools).toContain('write_file');
  expect(executor.tools).not.toContain('fetch_url');
  expect(executor.tools).not.toContain('run_command');
});

it('enforces a no-command requirement during planning, verification and repair', async () => {
  const base = reply;
  const constraint = '不需要运行任何命令';
  reply = (sys, prompt, tool) => {
    if (sys.includes('需求助手')) return { criteria: ['创建文件', constraint], command: [constraint] };
    if (sys.includes('重排')) return { instruction: '重试', commands: ['node --check app.js'] };
    if (sys.includes('独立盲审')) {
      reviews++;
      return { passed: reviews > 1, blockers: [], checks: [
        { id: 'C1', status: 'passed', evidence: ['E1'] },
        { id: 'C2', status: 'passed', evidence: ['E2'] },
      ] };
    }
    return base(sys, prompt, tool);
  };
  const draft = await send('创建 app.js，' + constraint);
  const task = await send({ itemId: draft.alignment!.itemId, optionId: 'confirm' });
  expect(task.delivery!.candidates.flatMap(c => c.evidence).some(e => e.kind === 'command')).toBe(false);
  expect(task.delivery!.candidates).toHaveLength(2);
  expect(task.state).toBe('已完成');
});

it('reserves an independent reviewer for a two-model collaboration', async () => {
  mode = 'cooperate';
  const db = server.db;
  const models = db.getModels().slice(0, 2);
  db.saveModels(models);
  const slots = db.getRigSlots();
  slots.right_arm.modelId = models[0].id;
  slots.left_arm.modelId = models[1].id;
  slots.torso.modelId = models[1].id;
  db.saveRigSlots(slots);
  const base = reply;
  reply = (sys, prompt, tool) => {
    if (sys.includes('执行工程师') && prompt.includes('只完成副手范围') && !tool)
      return { tool_calls: [{ index: 0, id: 'extra', function: {
        name: 'write_file', arguments: JSON.stringify({ path: 'test.js', content: 'ok' }),
      } }] };
    return base(sys, prompt, tool);
  };
  const task = await start();
  expect(task.delivery?.candidates[0].blockers).toEqual([]);
  expect(task.state).toBe('已完成');
  expect(task.diffFiles.map(f => f.path)).toEqual(['app.js', 'test.js']);
  const judge = requests.find(r => r.sys.includes('独立盲审'))!;
  expect(requests.filter(r => r.sys.includes('执行工程师')).every(r => r.model !== judge.model)).toBe(true);
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'rejects screenshots from a replay with no valid frame count',
  async () => {
    fs.writeFileSync(path.join(workspace, 'index.html'),
      '<body style="background:linear-gradient(red,blue)"><script>' +
      'window.videoExport={begin(){return {}},frame(){}}</script>');
    const base = reply;
    reply = (sys, prompt, tool) => sys.includes('工作台的主控') ?
      { message: '执行', continueTask: true, adjustmentRequested: false, assignments: [], executionMode: 'fast' }
      : base(sys, prompt, tool);
    const draft = await send('创建 index.html 和 videoExport');
    const done = await send({ itemId: draft.alignment!.itemId, optionId: 'confirm' });
    const frames = done.delivery!.candidates[0].evidence.filter(e => e.replay);
    expect(frames).toHaveLength(3);
    expect(frames.every(e => !e.ok)).toBe(true);
    expect(done.state).toBe('等你拍板');
  }, 90000,
);

it('keeps unrelated defects out of the next confirmed task in the same conversation', async () => {
  const base = reply;
  reply = (sys, prompt, tool) => sys.includes('独立盲审')
    ? { passed: false, blockers: ['OLD_APP_BUG'], checks: [] }
    : base(sys, prompt, tool);
  expect((await start()).state).toBe('等你拍板');
  requests.length = 0;
  reply = (sys, prompt, tool) => {
    if (sys.includes('需求助手')) return { goal: '新增说明', criteria: ['写 README', '说明用途'] };
    if (sys.includes('执行工程师') && !tool) return { tool_calls: [
      { index: 0, id: 'readme', function: {
        name: 'write_file', arguments: JSON.stringify({ path: 'README.md', content: '说明' }),
      } },
    ] };
    if (sys.includes('旧缺陷')) return { resolved: false, blockers: ['OLD_APP_BUG'] };
    return base(sys, prompt, tool);
  };
  const draft = await send('独立新任务，只新增 README.md');
  const task = await send({ itemId: draft.alignment!.itemId, optionId: 'confirm' });
  expect(requests.some(r => r.sys.includes('旧缺陷') && r.prompt.includes('OLD_APP_BUG'))).toBe(false);
  expect(task.state).toBe('已完成');
});

it('checks a required repair sequence only after fresh review using logs from the chosen branch', async () => {
  const base = reply;
  reply = (sys, prompt, tool) => {
    if (sys.includes('需求助手')) return {
      criteria: ['语法检查通过', '先尝试初版，再根据报错修正'], history: ['先尝试初版，再根据报错修正'],
    };
    if (sys.includes('执行工程师') && !tool && !attempts) {
      attempts++;
      return { tool_calls: [{ index: 0, id: 'broken', function: {
        name: 'write_file', arguments: JSON.stringify({ path: 'app.js', content: 'const FIRST_TRY =' }),
      } }] };
    }
    if (sys.includes('独立盲审')) return {
      passed: true, blockers: [], checks: [{ id: 'C1', status: 'passed', evidence: ['E2'] }],
    };
    if (sys.includes('过程验收')) return {
      passed: true, blockers: [], checks: [{ id: 'C2', status: 'passed', evidence: ['H1', 'E2'] }],
    };
    return base(sys, prompt, tool);
  };
  const task = await start();
  expect(task.state).toBe('已完成');
  const fresh = requests.filter(r => r.sys.includes('独立盲审'));
  expect(fresh).toHaveLength(2);
  expect(fresh[1].prompt).not.toContain('FIRST_TRY');
  const history = requests.filter(r => r.sys.includes('过程验收'))[1];
  expect(history.prompt).toContain('FIRST_TRY');
  expect(requests.indexOf(history)).toBeGreaterThan(requests.indexOf(fresh[1]));
  expect(history.prompt).not.toContain('PRIVATE_THOUGHT');
  expect(task.brief.acceptanceCriteria[1].evidence).toContain('H1');
});

it('shows the reason when a valid coordinator plan cannot proceed', async () => {
  const base = reply;
  reply = (sys, prompt, tool) => sys.includes('工作台的主控')
    ? { message: '验证要求与限制冲突', continueTask: false, adjustmentRequested: false, assignments: [] }
    : base(sys, prompt, tool);
  const task = await start();
  expect(task.state).toBe('等你拍板');
  expect(task.stream.at(-1)?.content).toContain('验证要求与限制冲突');
  expect(attempts).toBe(0);
});

it('retains process requirements that the extractor placed only in the history array', async () => {
  const base = reply;
  reply = (sys, prompt, tool) => sys.includes('需求助手')
    ? { criteria: [sys.includes('重点检查') ? '创建入口。' : '创建入口'], history: ['先尝试初版'] }
    : base(sys, prompt, tool);
  const draft = await send('创建入口，先尝试初版');
  expect(draft.brief.acceptanceCriteria).toHaveLength(2);
  expect(draft.brief.acceptanceCriteria[1]).toMatchObject({ text: '先尝试初版', requires: 'history' });
});

it('recovers when a catalog model rejects requests without letting an author review', async () => {
  const db = server.db;
  const slots = db.getRigSlots();
  const models = db.getModels();
  denied = models[3].modelId;
  slots.throat.modelId = slots.legs.modelId = slots.torso.modelId = models[3].id;
  db.saveRigSlots(slots);
  const task = await start();
  expect(task.state).toBe('已完成');
  const reviewer = task.stream.find(i => i.roleTitle === '全新盲审')!;
  expect(reviewer.executionSource).toBe('cloud-api');
  expect(reviewer.modelName).not.toBe(models[1].name);
  expect(reviewer.modelName).not.toBe(models[3].name);
  expect(db.getRigSlots().throat.modelId).toBe(models[3].id);
});

it('stops on a denied pinned assistant instead of changing the requested model', async () => {
  const db = server.db;
  const slots = db.getRigSlots();
  denied = db.getModels()[3].modelId;
  slots.throat.modelId = db.getModels()[3].id;
  slots.throat.locked = true;
  db.saveRigSlots(slots);
  expect((await send('创建 app.js')).state).toBe('等你拍板');
  expect(requests.every(r => r.model === denied)).toBe(true);
});

async function recover(task: TaskRecord, additionalCny?: number) {
  const result = await fetch(url(server.server) + '/api/tasks/task/recover', {
    method: 'POST',
    body: JSON.stringify({ runId: task.runtime?.runId, turnCount: task.turnCount, seq: task.runtime?.seq, additionalCny, wait: true }),
  });
  return { status: result.status, ...await result.json() } as { status: number; task?: TaskRecord; error?: string };
}

it('persists a single ordered run through an unversioned request, freeze, publication and completion', async () => {
  const done = await start();
  const board = done.runtime!;
  expect(board.state).toBe('Completed');
  expect(board.requirement?.request).toBe('创建 app.js 文件');
  expect(server.db.runs.requirement(done.id, 1)).toEqual(board.requirement);
  const events = server.db.runs.events(done.id);
  expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1));
  expect(new Set(events.map(e => e.id)).size).toBe(events.length);
  expect(new Set(events.map(e => e.runId))).toEqual(new Set([board.runId]));
  expect(events.map(e => e.type)).toEqual(expect.arrayContaining(['TaskCreated', 'RequirementConfirmed',
    'PlanGenerated', 'AgentAssigned', 'ExecutionStarted', 'ArtifactChanged', 'VerificationFinished',
    'ReviewFinished', 'CandidateSelected', 'CheckpointCreated', 'TaskCompleted']));
  expect(events.at(-1)?.type).toBe('TaskCompleted');
  expect(board.checkpoints.map(cp => cp.stage)).toEqual(['executed','verified','reviewed','published']);
  expect(done.brief.acceptanceCriteria.every(c => c.candidateId === board.bestCandidateId &&
    c.workspaceRevision === board.publishedRevision && c.verifiedAt)).toBe(true);
  const response = await fetch(url(server.server) + '/api/tasks/task/events?after=' + (board.seq - 1));
  expect((await response.json()).events).toEqual(events.slice(-1));
  const second = await send('改为创建另一个文件');
  expect(second.runtime?.requirementVersion).toBe(2);
  expect(second.runtime?.runId).not.toBe(board.runId);
  expect(second.runtime?.bestCandidateId).toBeUndefined();
  expect(second.delivery).toBeUndefined();
  expect(second.brief.acceptanceCriteria.every(c => !c.met && !c.evidence)).toBe(true);
  expect(server.db.runs.requirement(done.id, 1)).toEqual(board.requirement);
});

it('does not accept stale confirmation after external edits or a forged checklist', async () => {
  const first = await send('创建 app.js');
  fs.writeFileSync(path.join(workspace,'other.txt'), 'user');
  expect(await send({ itemId: first.alignment!.itemId, optionId: 'confirm' })).toBeUndefined();
  fs.unlinkSync(path.join(workspace,'other.txt'));
  first.brief.acceptanceCriteria.pop();
  server.db.saveTask(first);
  expect(await send({ itemId: first.alignment!.itemId, optionId: 'confirm' })).toBeUndefined();
  expect(attempts).toBe(0);
});

it('resumes only the missing blind review after an authorized budget extension', async () => {
  const { db } = server;
  db.saveModels(db.getModels().map(m => ({ ...m, inputPricePer1M: 1000, outputPricePer1M: 1000 })));
  db.saveTask({ ...db.getTask('task')!, budgetCny: 0.89 });
  const interrupted = await start();
  expect(interrupted.runtime?.state).toBe('Paused');
  expect(requests).toHaveLength(5);
  expect((await recover(interrupted)).status).toBe(409);
  const result = await recover(interrupted, 2);
  expect(result.status, result.error).toBe(200);
  expect(result.task?.runtime?.state, JSON.stringify(result.task?.stream.slice(-2))).toBe('Completed');
  expect(requests).toHaveLength(6);
  expect(requests.at(-1)?.sys).toContain('独立盲审');
  expect(attempts).toBe(1);
  expect(result.task!.spentCny).toBeCloseTo(1.08);
  expect(result.task?.delivery?.selected).toBe(interrupted.delivery?.selected);
  expect((await recover(interrupted, 2)).status).toBe(409);
});

it('refuses to restore a published candidate over a later user edit', async () => {
  const { db } = server;
  db.saveModels(db.getModels().map(m => ({ ...m, inputPricePer1M: 1000, outputPricePer1M: 1000 })));
  db.saveTask({ ...db.getTask('task')!, budgetCny: 0.89 });
  const interrupted = await start();
  fs.writeFileSync(path.join(workspace,'app.js'), 'user edit');
  expect((await recover(interrupted, 1)).status).toBe(409);
  expect(fs.readFileSync(path.join(workspace,'app.js'), 'utf8')).toBe('user edit');
  expect(requests).toHaveLength(5);
});

it('executes a three-node plan through an independent meta review, restricted workers and integrated verification', async () => {
  const base = reply;
  const nodes = ['one','two','join'].map((id,index) => ({
    id, owner:index===1?'left_arm':'right_arm', input:'shared', output:id + '.js', files:[id+'.js'],
    contract:'export values', acceptance:['C1','C2'], dependencies:index===2?['one','two']:[],
    timeoutMs:10000, retries:1, budgetCny:0.5,
  }));
  reply = (sys,prompt,after) => {
    if (sys.includes('工作台的主控')) return { message:'graph', continueTask:true, adjustmentRequested:false,
      assignments:[], executionMode:'cooperate', nodes, verificationCommands:['node --check join.js'] };
    if (sys.includes('独立决策审查员')) return { approved:true, issues:[] };
    if (sys.includes('执行工程师') && !after) {
      const id=nodes.find(n=>sys.includes('"id":"'+n.id+'"'))!.id;
      return { tool_calls:[{index:0,id:'write-'+id,function:{name:'write_file',arguments:JSON.stringify({
        path:id+'.js',content:'const '+id+'=true',
      })}}] };
    }
    return base(sys,prompt,after);
  };
  const outcome = await start();
  expect(outcome.runtime?.state,JSON.stringify(outcome.stream.slice(-1))).toBe('Completed');
  expect(outcome.runtime?.nodes.map(n=>n.status)).toEqual(['done','done','done']);
  expect(fs.readdirSync(workspace).sort()).toEqual(['join.js','one.js','two.js']);
  const meta=requests.find(r=>r.sys.includes('独立决策审查员'))!;
  expect(meta.model).not.toBe(requests.find(r=>r.sys.includes('工作台的主控'))!.model);
  expect(meta.tools).toEqual([]);
  expect(outcome.delivery?.candidates[0].kind).toBe('integrated');
  expect(server.db.runs.events(outcome.id).some(e=>e.type==='PlanReviewed')).toBe(true);
});

it('rejects a malicious graph before an executor sees the plan',async () => {
  const base=reply;
  reply=(sys,prompt,after)=>sys.includes('工作台的主控')?{
    message:'invalid',adjustmentRequested:false,continueTask:true,assignments:[],nodes:[{
      id:'bad',owner:'left_arm',files:['../unsafe'],input:'x',output:'y',contract:'C',
      acceptance:['C1','C2'],dependencies:[],budgetCny:1,timeoutMs:5000,retries:0,
    }],
  }:base(sys,prompt,after);
  const outcome=await start();
  expect(outcome.runtime?.state).toBe('Failed');
  expect(attempts).toBe(0);
  expect(fs.readdirSync(workspace)).toEqual([]);
});

it('honors manual parallel competition and does not downgrade via arbitrary request values', async () => {
  const prefs = (preferences:unknown)=>fetch(url(server.server)+'/api/tasks/task/preferences',{
    method:'PUT', body:JSON.stringify({turnCount:0,preferences}),
  });
  expect((await prefs({mode:'fast',skipConfirmation:true})).status).toBe(422);
  expect((await prefs({mode:'compete',strategy:'parallel'})).status).toBe(200);
  const result=await start();
  expect(result.runtime?.state).toBe('Completed');
  expect(result.delivery?.strategy).toBe('parallel');
  expect(result.delivery?.candidates).toHaveLength(2);
  const firstReview = requests.findIndex(r=>r.sys.includes('独立盲审'));
  expect(requests.slice(0, firstReview).filter(r=>r.sys.includes('执行工程师'))).toHaveLength(4);
  expect(requests[firstReview].prompt).not.toContain('文件操作记录');
});

it('revalidates the first winner if the second sequential writer fails before verification', async () => {
  mode='compete';
  const base=reply;
  reply=(sys,prompt,tool)=>{
    if (sys.includes('执行工程师') && !tool && attempts===1) {
      attempts++;
      return {tool_calls:[{index:0,id:'invalid',function:{name:'write_file',arguments:JSON.stringify({path:'../escape',content:'bad'})}}]};
    }
    return base(sys,prompt,tool);
  };
  const done=await start();
  expect(attempts).toBe(2);
  expect(done.delivery?.candidates[1].passed).toBe(false);
  expect(done.runtime?.state,JSON.stringify(done.runtime?.errors)).toBe('Completed');
  expect(done.delivery?.selected).toBe(done.delivery?.candidates[0].id);
  expect(fs.readFileSync(path.join(workspace,'app.js'),'utf8')).toBe('const n = 1');
  expect(fs.existsSync(path.join(root,'escape'))).toBe(false);
});

it('does not treat an unrelated zero exit code as evidence that an artifact exists', async () => {
  server.orchestrator.events.on('sse',({type,payload})=>{
    if(type!=='task_updated') return;
    const pending=(payload as TaskRecord).stream.find(s=>s.permission?.decision==='pending');
    if (pending?.permission?.commandOrResource==='node --version')
      server.orchestrator.resolvePendingPermission('task',pending.id,'approved','once');
  });
  const base=reply;
  reply=(sys,prompt,tool)=>{
    if (sys.includes('需求助手')) return { criteria:['创建 app.js'] };
    if (sys.includes('工作台的主控')) return {message:'执行',adjustmentRequested:false,assignments:[],
      executionMode:'fast',continueTask:true,verificationCommands:['node --version']};
    if (sys.includes('执行工程师')) return 'claimed completion';
    if (sys.includes('独立盲审')) return {passed:true,blockers:[],checks:[{id:'C1',status:'passed',evidence:['E1']}]};
    return base(sys,prompt,tool);
  };
  const done=await start();
  expect(done.runtime?.state).not.toBe('Completed');
  expect(done.delivery?.candidates[0].evidence[0]).toMatchObject({kind:'command',exitCode:0});
  expect(done.brief.acceptanceCriteria[0].status).toBe('unverified');
  expect(fs.readdirSync(workspace)).toEqual([]);
});

it('rejects stale project edits and restoration after a recalled preference has been removed',async()=>{
  const { db,vault }=server;
  const k=db.knowledge;
  const endpoint=url(server.server)+'/api/tasks/task/knowledge';
  const post=(edit:object)=>fetch(endpoint,{method:'POST',body:JSON.stringify(edit)});
  const old=(await (await fetch(endpoint)).json()).revision;
  k.edit(workspace,{action:'save',text:'记住这段偏好'},vault);
  expect((await post({action:'clear',approved:true,turnCount:0,revision:old})).status).toBe(409);
  const foreign=path.join(root,'other');
  fs.mkdirSync(foreign);
  expect((await post({action:'clear',approved:true,turnCount:0,revision:k.revision(foreign)})).status).toBe(409);
  const id=k.entries(workspace)[0].id;
  db.saveModels(db.getModels().map(m=>({...m,inputPricePer1M:1000,outputPricePer1M:1000})));
  db.saveTask({...db.getTask('task')!,budgetCny:0.89});
  const paused=await start();
  expect(paused.runtime?.state).toBe('Paused');
  const count=requests.length;
  expect((await post({action:'delete',id,turnCount:paused.turnCount,revision:k.revision(workspace)})).status).toBe(200);
  expect((await recover(paused,2)).status).toBe(409);
  expect(requests).toHaveLength(count);
  expect(k.entries(workspace)).toEqual([]);
});

it('does not count malformed model output as a free call',async()=>{
  reply=()=>({tool_calls:[{index:0,id:'unexpected',function:{name:'run_command',arguments:'{"command":"ls"}'}}]});
  const task=await send('创建 app.js');
  expect(task.runtime?.state).toBe('Failed');
  expect(task.ledger.filter(e=>e.type==='usage').map(e=>e.tokens)).toEqual([180]);
  expect(fs.readdirSync(workspace)).toEqual([]);
});

it('does not let an old reconciliation authorize a second occurrence of the same unknown operation', async()=>{
  const draft=await send('创建 app.js');
  const { db }=server;
  const board=draft.runtime!;
  const operation='unknown';
  const interruptAgain=()=>{
    db.runs.begin(board.runId,operation,['argument']);
    db.runs.settle(board.runId,operation,'unknown');
    board.recovery={reason:'network',previousState:'Understanding',unresolved:[operation]};
    board.state='Paused';
    draft.paused=true;
    db.runs.record(draft,'TaskInterrupted','error');
  };
  interruptAgain();
  const body={turnCount:draft.turnCount,runId:board.runId,seq:board.seq,operation,outcome:'notApplied',note:'checked'};
  const post=()=>fetch(url(server.server)+'/api/tasks/task/reconcile',{method:'POST',body:JSON.stringify(body)});
  expect((await post()).status).toBe(200);
  Object.assign(board,db.getTask('task')!.runtime);
  interruptAgain();
  expect((await post()).status).toBe(409);
  expect(db.runs.unknown(board.runId)).toEqual([operation]);
});

it('only confirms a registered benchmark prompt in a fresh evaluation task', async()=>{
  const { EvaluationEngine }=await import('../../scripts/evaluation/engine');
  const engine=new EvaluationEngine(server.db,server.vault);
  const result=await engine.runRegistered('task','创建 app.js 文件');
  expect(result.runtime?.state).toBe('Completed');
  expect(result.alignment?.confirmed).toBe(true);
  expect(attempts).toBe(1);
  await expect(engine.runRegistered('task','再运行一次')).rejects.toThrow();
});

it('stops a registered benchmark on an open question without fabricating an answer',async()=>{
  const { EvaluationEngine }=await import('../../scripts/evaluation/engine');
  reply=()=>({criteria:['输出格式'],question:'请选择输出格式'});
  const result=await new EvaluationEngine(server.db,server.vault).runRegistered('task','导出文件');
  expect(result.runtime?.state).toBe('AwaitingConfirmation');
  expect(result.alignment?.confirmed).toBe(false);
  expect(requests).toHaveLength(2);
});

it.each(['A','B','C','D','E','F','G','reference'] as const)('executes evaluation track %s using separate tools, ledger and reviewers',async track=>{
  const { EvaluationEngine }=await import('../../scripts/evaluation/engine');
  const { runAblation }=await import('../../scripts/evaluation/ablation');
  const engine=new EvaluationEngine(server.db,server.vault);
  const base=reply;
  reply=(sys,prompt,tool)=>{
    if (sys.startsWith('用文件工具在隔离')) return base('执行工程师',prompt,tool);
    if (sys.startsWith('独立核对清单')) return {passed:true,score:90,blockers:[],
      checks:[{id:'C1',status:'passed',evidence:['E1']}]};
    return base(sys,prompt,tool);
  };
  const task=await runAblation(engine,'task',{track,prompt:'创建 app.js',criteria:['创建 app.js'],
    publicTests:{commands:['node --check app.js'],noCommands:false,browser:false,replay:false}});
  expect(task.runtime?.state, JSON.stringify(task.runtime?.errors)).toBe(track==='G'?'Completed':'PartiallyCompleted');
  const competing=['C','D','E','F'].includes(track);
  expect(task.delivery?.candidates).toHaveLength(competing?2:1);
  expect(fs.readFileSync(path.join(workspace,'app.js'),'utf8')).toContain('const n');
  expect(task.ledger.filter(e=>e.type==='usage').length).toBe(requests.length);
  const authors=new Set(task.delivery?.candidates.flatMap(c=>c.authors));
  expect(authors.size).toBe(competing?2:1);
  for (const c of task.delivery!.candidates) {
    expect(c.evidence.some(e=>e.kind==='command')).toBe(['D','E','F','G'].includes(track));
    if (track==='A'||track==='reference') expect(c.reviewer).toBeUndefined();
    else expect(c.reviewer).toBeTruthy();
  }
});

it('rejects rebinding before any side effects while interrupted, and starts a clean project after stopping', async () => {
  const draft = await send('项目甲的私有需求');
  const board = draft.runtime!;
  board.recovery = { reason: '等待核对', previousState: 'Understanding', unresolved: [] };
  board.state = 'Paused';
  draft.paused = true;
  server.db.runs.record(draft, 'TaskInterrupted', '测试恢复');
  const post = (route: string, payload: object, extra: Record<string, string> = {}) => fetch(url(server.server) + '/api/' + route, {
    method: 'POST', body: JSON.stringify(payload), headers: extra,
  });
  const target = path.join(root, 'ws-second');
  const bind = { taskId: 'task', path: target };
  expect((await post('workspace/create', bind)).status).toBe(409);
  expect((await post('workspace/inspect', { ...bind, path: root })).status).toBe(409);
  expect(fs.existsSync(target)).toBe(false);
  expect(server.db.getTask('task')?.workspacePath).toBe(workspace);
  const control = { turnCount: draft.turnCount, runId: board.runId, seq: board.seq };
  expect((await post('tasks/task/abort', { ...control, seq: board.seq - 1 })).status).toBe(409);
  expect((await post('tasks/task/abort', control)).status).toBe(200);
  const changed = await post('workspace/create', bind);
  const rebound = (await changed.json()).task;
  expect(rebound.runtime).toMatchObject({ originalRequest: '', state: 'Created', assignments: {}, nodes: [], workspace: target });
  expect(rebound.runtime.runId).not.toEqual(board.runId);
  expect(rebound.alignment).toBeUndefined();
  expect((await post('tasks/task/messages', { content: '过期的消息' }, { 'x-frankenstein-workspace': encodeURIComponent(workspace) })).status).toBe(409);
  expect((await post('tasks/task/summary', {})).status).toBe(409);
  requests.length = 0;
  const next = await start();
  expect(next.runtime?.state).toBe('Completed');
  expect(next.runtime?.runId).toBe(rebound.runtime.runId);
  expect(next.runtime?.requirementVersion).toBe(board.requirementVersion + 1);
  expect(JSON.stringify(requests)).not.toContain('项目甲的私有需求');
  expect(fs.existsSync(path.join(target, 'app.js'))).toBe(true);
  expect(fs.existsSync(path.join(workspace, 'app.js'))).toBe(false);
});

it('stops after a truncated HTTP 200 stream without repeating a potentially billable request', async () => {
  breakStream = () => true;
  const paused = await send('输出一份文件');
  expect(paused.runtime?.state).toBe('Paused');
  expect(paused.runtime?.recovery?.unresolved).toHaveLength(1);
  expect(paused.ledger.find(row => row.outcomeUnknown)?.excluded?.join(' ')).toContain('待核对');
  expect((await recover(paused, 1)).status).toBe(409);
  expect(requests).toHaveLength(1);
});

it('does not publish a competing result when the other branch has an unknown provider outcome', async () => {
  mode = 'compete';
  let count = 0;
  breakStream = sys => sys.includes('执行工程师') && ++count === 2;
  const result = await start();
  expect(result.runtime?.state, JSON.stringify(result.runtime?.errors)).toBe('Paused');
  expect(result.runtime?.recovery?.unresolved).toHaveLength(1);
  expect(fs.readdirSync(workspace)).toEqual([]);
  expect(result.delivery?.selected).toBeUndefined();
  expect(count).toBe(2);
});

it.each([undefined, 'wrong-model'])('records usage but refuses an unconfirmed evaluation model %s', async model => {
  const { EvaluationEngine } = await import('../../scripts/evaluation/engine');
  const engine = new EvaluationEngine(server.db, server.vault);
  engine.requireModelIdentity = true;
  returnedModel = model;
  const result = await engine.runRegistered('task', '核对配置');
  expect(result.runtime?.state).not.toBe('Completed');
  expect(result.ledger.find(row => row.identityUnconfirmed)?.tokens).toBe(180);
  expect(requests).toHaveLength(1);
});

it('requires a matching Token extension, keeps the selected coordinator, and authorizes only once', async () => {
  const task = server.db.getTask('task')!;
  const alternate = server.db.getModels()[1];
  task.preferences = { tokenLimit: 1, timeoutMs: 30000 };
  server.db.saveTask(task);
  const paused = await server.orchestrator.runTaskTurn(task.id, '输出一份文件', { coordinatorModelId: alternate.id });
  const board = paused!.runtime!;
  expect(board.state).toBe('Paused');
  expect(board.recovery?.reason).toContain('Token');
  expect(board.tokenShortfall).toBeGreaterThan(0);
  expect(requests).toHaveLength(0);
  const ticket = { runId: board.runId, turnCount: paused!.turnCount, seq: board.seq, wait: true };
  const sendRecovery = (body: object) => fetch(url(server.server) + '/api/tasks/task/recover', {
    method: 'POST', body: JSON.stringify({ ...ticket, ...body }),
  });
  expect((await sendRecovery({ additionalCny: 50 })).status).toBe(409);
  expect((await sendRecovery({ additionalTokens: 1, additionalMs: 500 })).status).toBe(409);
  expect(server.db.getTask(task.id)?.budgetCny).toBe(task.budgetCny);
  const extension = { additionalTokens: 40000, additionalMs: 2000 };
  const response = await sendRecovery(extension);
  const result = await response.json();
  expect(response.status, result.error).toBe(200);
  expect(result.task.runtime.state).toBe('AwaitingConfirmation');
  expect(result.task.coordinatorModelId).toBe(alternate.id);
  expect(requests.at(-1)?.model).toBe(alternate.modelId);
  expect(result.task.preferences).toEqual({ tokenLimit: 40001, timeoutMs: 32000 });
  expect((await sendRecovery(extension)).status).toBe(409);
  expect(server.db.runs.events(task.id).filter(e => e.type === 'BudgetExtended')).toHaveLength(1);
});

// Kill the engine in a separate OS process, after the SQLite commit and
// before the next step. The upstream counter survives in this process.
it.each([['VerificationFinished','standard'], ['ReviewFinished','standard'], ['CandidateSelected','standard'], ['CandidateSelected','compete']])(
  'continues across SIGKILL immediately after %s in %s without repeating paid work', async (eventName,executionMode) => {
    mode=executionMode;
    const draft = await send('创建 app.js 文件');
    const script = [
      "import { createFrankensteinServer } from './server/index.ts'",
      "const engine = createFrankensteinServer(" + JSON.stringify({ dataDir: server.db.dataDir, defaultWorkspace: workspace }) + ")",
      "engine.db.runs.subscribe(event => { if(event.type === " + JSON.stringify(eventName) + ") process.kill(process.pid, 'SIGKILL'); })",
      "const result = await engine.orchestrator.runTaskTurn('task', " + JSON.stringify({ itemId: draft.alignment!.itemId, optionId: 'confirm' }) + ")",
      "console.error(JSON.stringify(result?.runtime?.errors))",
      'process.exit(1)',
    ].join('\n');
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      timeout: 15000, env: { PATH: process.env.PATH, TMPDIR: root, HOME: root, FRANKENSTEIN_DISABLE_KEYCHAIN: '1' },
    });
    let log = '';
    child.stderr.on('data', data => { log += data; });
    const [,signal] = await once(child, 'close');
    expect(signal, log).toBe('SIGKILL');
    server.db.runs.interruptAbandoned();
    const paused = server.db.getTask('task')!;
    expect(paused.runtime?.recovery?.unresolved).toEqual([]);
    expect(paused.runtime?.state).toBe('Paused');
    // Standard mode includes the independent test designer before execution.
    expect(requests.filter(r => r.sys.includes('独立设计最小'))).toHaveLength(1);
    const extra = mode === 'compete' ? 3 : 0;
    expect(requests).toHaveLength(eventName === 'VerificationFinished' ? 6 : 7+extra);
    const callsBeforeResume = requests.length;
    const result = await recover(paused);
    expect(result.status, result.error).toBe(200);
    expect(result.task?.runtime?.state, JSON.stringify(result.task?.runtime?.errors)).toBe('Completed');
    expect(requests).toHaveLength(7+extra);
    expect(requests.slice(callsBeforeResume).every(r => r.sys.includes('独立盲审'))).toBe(true);
    const count=mode==='compete'?2:1;
    expect(attempts).toBe(count);
    expect(reviews).toBe(count);
    expect(fs.readFileSync(path.join(workspace, 'app.js'), 'utf8')).toContain('const n = '+count);
    expect(result.task?.ledger.filter(e => e.type === 'usage')).toHaveLength(7+extra);
    expect(result.task?.delivery?.candidates).toHaveLength(count);
    if (mode==='compete') expect(result.task?.delivery?.candidates).toEqual(paused.delivery?.candidates);
    expect(server.db.runs.events('task').filter(e => e.type === 'TaskCompleted')).toHaveLength(1);
  }, 30000,
);

it('expires a pending permission as a recoverable time budget, not a user cancellation', async()=>{
  const original=reply;
  reply=(sys,prompt,tool)=>sys.includes('工作台的主控')
    ? {...original(sys,prompt,tool) as object,verificationCommands:['node --version']}
    :original(sys,prompt,tool);
  const task=server.db.getTask('task')!;
  server.db.saveTask({...task,preferences:{timeoutMs:1000}});
  const done=await start();
  expect(done.runtime?.state).toBe('Paused');
  expect(done.runtime?.recovery?.reason).toContain('时间预算');
  expect(done.stream.some(s=>s.permission?.decision==='rejected')).toBe(true);
  expect(server.orchestrator.pendingPermissions.size).toBe(0);
  expect(server.orchestrator.isTaskRunning('task')).toBe(false);
  expect(fs.readdirSync(workspace)).toEqual([]);
  expect(reviews).toBe(0);
},10000);

it.each(['new', 'replace', 'user-edit','unrelated-edit'])(
  'reconciles a real SIGKILL between two file publications, preserving edits (%s)', async scenario => {
    const target = path.join(workspace,'app.js');
    if (scenario==='replace') fs.writeFileSync(target,'const old = 0');
    const base=reply;
    reply=(sys,prompt,tool)=>{
      const result=base(sys,prompt,tool);
      if (!sys.includes('执行工程师') || tool) return result;
      return { tool_calls: [...(result as { tool_calls: unknown[] }).tool_calls, {
        index:1, id:'second', function:{name:'write_file',arguments:JSON.stringify({path:'z.txt',content:'new'})},
      }] };
    };
    const draft = await send('创建 app.js 和 z.txt 文件');
    const script = [
      "import fs from 'node:fs'",
      "import { createFrankensteinServer } from './server/index.ts'",
      "const engine = createFrankensteinServer(" + JSON.stringify({ dataDir: server.db.dataDir, defaultWorkspace: workspace }) + ")",
      "for (const op of ['linkSync','renameSync']) { const original=fs[op]; fs[op]=(from,to)=>{",
      "const result=original(from,to)",
      "if (from.includes('.frank-stage-') && to===" + JSON.stringify(target) + ") process.kill(process.pid,'SIGKILL')",
      "return result } }",
      "const result=await engine.orchestrator.runTaskTurn('task'," + JSON.stringify({ itemId: draft.alignment!.itemId, optionId:'confirm' }) + ")",
      "console.error(JSON.stringify(result?.runtime?.errors))",
      "process.exit(1)",
    ].join('\n');
    const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',script],{
      timeout:15000, env:{PATH:process.env.PATH,TMPDIR:root,HOME:root,FRANKENSTEIN_DISABLE_KEYCHAIN:'1'},
    });
    let log='';
    child.stderr.on('data',data=>{log+=data;});
    const [,signal]=await once(child,'close');
    expect(signal,log).toBe('SIGKILL');
    expect(fs.readFileSync(target,'utf8')).toBe('const n = 1');
    expect(fs.existsSync(path.join(workspace,'z.txt'))).toBe(false);
    server.db.runs.interruptAbandoned();
    const paused=server.db.getTask('task')!;
    expect(paused.runtime?.recovery?.unresolved).toEqual([expect.stringMatching(/^publish\//)]);
    const calls=requests.length;
    if (scenario.endsWith('edit')) {
      const edit=scenario==='user-edit'?target:path.join(workspace,'user.txt');
      fs.writeFileSync(edit,'keep me');
      const before=fs.readdirSync(workspace);
      expect((await recover(paused)).status).toBe(409);
      expect(fs.readdirSync(workspace)).toEqual(before);
      expect(fs.readFileSync(edit,'utf8')).toBe('keep me');
      expect(server.db.getTask('task')!.runtime?.recovery?.unresolved).toEqual(paused.runtime?.recovery?.unresolved);
    } else {
      const result=await recover(paused);
      expect(result.status,result.error).toBe(200);
      expect(result.task?.runtime?.state,JSON.stringify(result.task?.runtime?.errors)).toBe('Completed');
      expect(fs.readdirSync(workspace).sort()).toEqual(['app.js','z.txt']);
      expect(fs.readFileSync(path.join(workspace,'z.txt'),'utf8')).toBe('new');
      expect(server.db.runs.events('task').filter(e=>e.type==='OperationReconciled')).toHaveLength(1);
      expect(server.db.runs.events('task').filter(e=>e.type==='TaskCompleted')).toHaveLength(1);
      expect((await recover(paused)).status).toBe(409);
    }
    expect(requests).toHaveLength(calls);
  },30000,
);

it('keeps an unresolved question in the user text open until the user actually answers it', async()=>{
  const base=reply;
  reply=(sys,prompt,tool)=>sys.includes('需求助手') && !prompt.includes('决定使用 CSV')
    ? {goal:'导出',criteria:['导出报表'],question:'目标格式是 CSV 还是 PDF？'} : base(sys,prompt,tool);
  const first=await send('导出报表。目标格式是 CSV 还是 PDF？');
  expect(first.brief.openQuestions).toEqual(['目标格式是 CSV 还是 PDF？']);
  expect(first.stream.at(-1)?.interview?.options).toHaveLength(0);
  expect(first.alignment?.confirmed).toBe(false);
  const next=await send('决定使用 CSV');
  expect(next.brief.openQuestions).toEqual([]);
  expect(next.stream.at(-1)?.interview?.options[0].id).toBe('confirm');
  expect(next.alignment?.request).toContain('导出报表');
  expect(attempts).toBe(0);
});

it('refuses contradictory provider directions before sending any data',async()=>{
  const task=await send('只用 mock 服务商，只用 beta 服务商创建 app.js');
  expect(requests).toEqual([]);
  expect(task.runtime?.errors.at(-1)?.message).toContain('服务商');
});

it('stops before sending a planning read if the live workspace changes during inference',async()=>{
  fs.writeFileSync(path.join(workspace,'settings.txt'),'initial');
  const base=reply;
  reply=(sys,prompt,tool)=>{
    if (!sys.includes('工作台的主控') || tool) return base(sys,prompt,tool);
    fs.writeFileSync(path.join(workspace,'settings.txt'),'PRIVATE_LATER_EDIT');
    return {tool_calls:[{index:0,id:'read',function:{name:'read_file',arguments:JSON.stringify({path:'settings.txt'})}}]};
  };
  const task=await start();
  expect(requests.filter(r=>r.sys.includes('工作台的主控'))).toHaveLength(1);
  expect(task.runtime?.errors.at(-1)?.message).toMatch(/工作区|过时/);
  expect(attempts).toBe(0);
  expect(fs.readFileSync(path.join(workspace,'settings.txt'),'utf8')).toBe('PRIVATE_LATER_EDIT');
});

it.each(['preferences','off','normal'] as const)('applies %s recall to ranking and each actual request projection',async recall=>{
  vi.spyOn(server.orchestrator,'projectStrategy').mockReturnValue({version:'fixture',settings:{recall},models:[]});
  server.db.knowledge.edit(workspace,{action:'save',text:'long term preference'},server.vault);
  const id=server.db.knowledge.entries(workspace)[0].id;
  const readScores=vi.spyOn(server.db,'getRawModelSkillScores');
  let beforeDelivery=-1;
  const original=reply;
  reply=(sys,prompt,tool)=>{
    if (sys.includes('执行工程师')) beforeDelivery=readScores.mock.calls.length;
    return original(sys,prompt,tool);
  };
  const task=await start();
  expect(task.runtime?.state, JSON.stringify(task.runtime?.errors)).toBe('Completed');
  if (recall==='normal') expect(beforeDelivery).toBeGreaterThan(0);
  else expect(beforeDelivery).toBe(0);
  expect(task.runtime?.usedMemories).toEqual(recall==='off'?[]:[id]);
  for (const entry of task.ledger.filter(e=>e.type==='usage' && e.operation)) {
    const packet=server.db.runs.get<{input:{sources:string[]}}>(task.runtime!.runId,'request/model/'+entry.operation+'/'+entry.modelId);
    const allowed=recall!=='off' && /^(plan|execute)\//.test(entry.operation!);
    expect(packet?.input.sources.includes('memory/'+id)).toBe(allowed);
  }
  expect(requests.filter(r=>r.sys.includes('独立盲审')).every(r=>!r.prompt.includes('long term preference'))).toBe(true);
});

it.each(['wrong-alias',undefined])('does not update model scores or calibration on unconfirmed responses (%s)',async id=>{
  returnedModel=id;
  const done=await start();
  expect(done.runtime?.state).toBe('Completed');
  expect(done.ledger.some(e=>e.type==='usage' && e.identityUnconfirmed)).toBe(true);
  expect(server.db.getRawModelSkillScores(workspace)).toEqual({});
  expect(server.db.knowledge.observations(workspace)).toHaveLength(0);
});

it('recovers again if the process dies while announcing recovery of an unconfirmed request',async()=>{
  const task=server.db.getTask('task')!;
  server.db.saveTask({...task,preferences:{tokenLimit:1}});
  const first=await send('创建 app.js 文件');
  expect(first.runtime?.state).toBe('Paused');
  const recovery={runId:first.runtime!.runId,seq:first.runtime!.seq,turnCount:first.turnCount,additionalTokens:40000};
  const script=[
    "import {createFrankensteinServer} from './server/index.ts'",
    "const engine=createFrankensteinServer("+JSON.stringify({dataDir:server.db.dataDir,defaultWorkspace:workspace})+")",
    "engine.db.runs.subscribe(e=>{if(e.type==='TaskRecovered')process.kill(process.pid,'SIGKILL')})",
    "await engine.orchestrator.runTaskTurn('task','',{recovery:"+JSON.stringify(recovery)+"})",
    "process.exit(1)",
  ].join('\n');
  const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',script],{
    timeout:15000,env:{PATH:process.env.PATH,TMPDIR:root,HOME:root,FRANKENSTEIN_DISABLE_KEYCHAIN:'1'},
  });
  const [,signal]=await once(child,'close');
  expect(signal).toBe('SIGKILL');
  expect(server.db.getTask('task')?.runtime?.state).toBe('Understanding');
  server.db.runs.interruptAbandoned();
  const resumed=await recover(server.db.getTask('task')!);
  expect(resumed.status,resumed.error).toBe(200);
  expect(resumed.task?.runtime?.state).toBe('AwaitingConfirmation');
  expect(resumed.task?.preferences?.tokenLimit).toBe(40001);
  expect(server.db.runs.events('task').filter(e=>e.type==='BudgetExtended')).toHaveLength(1);
  expect(requests).toHaveLength(2);
},30000);

it('keeps a manual pause recoverable if the deadline expires during a permission request', async () => {
  const original = reply;
  reply = (sys,prompt,tool) => sys.includes('工作台的主控')
    ? {...original(sys,prompt,tool) as object, verificationCommands:['node --version']}
    : original(sys,prompt,tool);
  const task = server.db.getTask('task')!;
  server.db.saveTask({...task,preferences:{timeoutMs:1400}});
  const pending = start();
  await vi.waitFor(() => expect(server.orchestrator.pendingPermissions.size).toBe(1), { interval:10,timeout:1200 });
  expect(await server.orchestrator.pauseTaskRun('task')).toBe(true);
  const paused = server.db.getTask('task')!;
  expect(paused.runtime?.state).toBe('Paused');
  await pending;
  const stored = server.db.getTask('task')!;
  expect(stored.running).toBe(false);
  expect(stored.runtime?.recovery?.reason).toContain('时间预算');
  expect(stored.stream.some(item => item.permission?.decision === 'rejected')).toBe(true);
  expect(server.orchestrator.isTaskRunning('task')).toBe(false);
  expect(server.orchestrator.pendingPermissions.size).toBe(0);
  expect(server.db.runs.events('task').filter(e => e.type === 'TaskInterrupted')).toHaveLength(1);
},10000);

it.each([false,true])('reassigns a denied executor only for an unlocked role and protects the independent review (locked=%s)', async locked => {
  const db = server.db;
  const slots = db.getRigSlots();
  slots.right_arm.locked = locked;
  db.saveRigSlots(slots);
  const original = reply;
  reply = (sys,prompt,tool) => sys.includes('独立决策审查员') ? {approved:true,issues:[]}
    : sys.includes('针对失败') ? {instruction:'继续实现',commands:[]} : original(sys,prompt,tool);
  const draft = await send('创建 app.js 文件');
  denyFirstExecutor = true;
  const done = await send({itemId:draft.alignment!.itemId,optionId:'confirm'});
  const exec = requests.filter(r=>r.sys.includes('执行工程师')).map(r=>r.model);
  expect(denied).toBeTruthy();
  expect(exec[0]).toBe(denied);
  expect(exec[0]).toBe(db.getModels().find(m=>m.id===slots.right_arm.modelId)!.modelId);
  expect(done.delivery!.candidates[0].passed).toBe(false);
  if (locked) {
    expect(exec).toEqual([denied,denied]);
    expect(requests.filter(r=>r.sys.includes('独立决策审查员'))).toHaveLength(1);
    expect(done.runtime?.state).toBe('Failed');
    expect(fs.readdirSync(workspace)).toEqual([]);
  } else {
    const selected = done.delivery!.candidates.at(-1)!;
    expect(done.runtime?.state,JSON.stringify(done.runtime?.errors)).toBe('Completed');
    expect(exec[1]).not.toBe(denied);
    expect(exec[1]).toBe(exec[2]);
    expect(exec).not.toContain(requests.find(r=>r.sys.includes('独立盲审'))?.model);
    expect(selected.authors).toEqual([exec[1]]);
    expect(done.runtime!.executionModels?.right_arm).toBe(selected.authorIds?.[0]);
    expect(db.runs.events('task').filter(e=>e.type==='RouteChanged')).toHaveLength(2);
  }
});

it('pins recalled preferences, keeps later sibling additions out, and prevents removal through a sibling',async()=>{
  const {db,vault}=server;
  const k=db.knowledge;
  k.edit(workspace,{action:'save',text:'ORIGINAL_RIGHT_ONLY',role:'right_arm'},vault);
  const source=k.entries(workspace)[0];
  const original=db.getTask('task')!;
  db.saveTask({...structuredClone(original),id:'other'});
  db.saveModels(db.getModels().map(m=>({...m,inputPricePer1M:1000,outputPricePer1M:1000})));
  db.saveTask({...original,budgetCny:0.89});
  const paused=await start();
  expect(paused.runtime?.state).toBe('Paused');
  const post=(change:object)=>fetch(url(server.server)+'/api/tasks/other/knowledge',{method:'POST',
    body:JSON.stringify({turnCount:original.turnCount,revision:k.revision(workspace),...change})});
  expect((await post({action:'delete',id:source.id})).status).toBe(409);
  expect((await post({action:'clear',approved:true})).status).toBe(409);
  for (let i=0;i<7;i++)
    expect((await post({action:'save',role:'right_arm',text:'NEW_MEMORY_'+i})).status).toBe(200);
  expect(k.recallEntries(workspace,paused).some(entry=>entry.id===source.id)).toBe(false);
  const response=await recover(paused,40);
  expect(response.status,response.error).toBe(200);
  expect(response.task?.runtime?.state,JSON.stringify(response.task?.runtime?.errors)).toBe('Completed');
  expect(response.task?.runtime?.usedMemories).toEqual([source.id]);
  expect(requests.some(r=>r.prompt.includes('NEW_MEMORY_'))).toBe(false);
  expect(requests.filter(r=>r.prompt.includes('ORIGINAL_RIGHT_ONLY')).length).toBeGreaterThan(0);
  expect(requests.filter(r=>r.prompt.includes('ORIGINAL_RIGHT_ONLY')).every(r=>r.sys.includes('执行工程师'))).toBe(true);
  expect((await post({action:'delete',id:source.id})).status).toBe(200);
});

it('keeps a stale window from starting a turn with a different budget and rejects duplicate permissions',async()=>{
  const endpoint=url(server.server)+'/api/tasks/task/';
  const save=(budgetCny:number,version=0)=>fetch(endpoint+'preferences',{method:'PUT',body:JSON.stringify({
    turnCount:0,optionsVersion:version,budgetCny,preferences:{mode:'standard'},
  })});
  expect((await save(-1)).status).toBe(422);
  expect((await save(12.25)).status).toBe(200);
  expect((await save(10)).status).toBe(409);
  expect(server.db.getTask('task')).toMatchObject({budgetCny:12.25,optionsVersion:1});
  const stale=await fetch(endpoint+'messages',{method:'POST',headers:{'x-frankenstein-options':'0'},
    body:JSON.stringify({content:'创建 app.js 文件',turnCount:0})});
  expect(stale.status).toBe(409);
  expect(requests.length).toBe(0);
  const original=reply;
  reply=(sys,prompt,tool)=>sys.includes('工作台的主控')
    ? {...original(sys,prompt,tool) as object,verificationCommands:['node --version']} : original(sys,prompt,tool);
  const run=start();
  await vi.waitFor(()=>expect(server.orchestrator.pendingPermissions.size).toBe(1));
  const [id]=server.orchestrator.pendingPermissions.keys();
  const decide=()=>fetch(endpoint+'permissions/'+id+'/resolve',{method:'POST',
    body:JSON.stringify({decision:'rejected',scope:'once'})});
  const results=await Promise.all([decide(),decide()]);
  expect(results.map(r=>r.status).sort()).toEqual([200,409]);
  const done=await run;
  expect(done.stream.find(item=>item.id===id)?.permission?.decision).toBe('rejected');
  expect(server.db.runs.events('task').filter(e=>e.type==='PermissionResolved')).toHaveLength(1);
  expect(server.db.knowledge.observations(workspace)).toEqual([]);
});

it('refuses stale permission, policy and role receipts before a model call, including confirmation',async()=>{
  const base=url(server.server)+'/api/';
  const sync=async (updates:object)=>{
    const r=await fetch(base+'state/sync',{method:'PUT',body:JSON.stringify(updates)});
    expect(r.status).toBe(200);
    return (await r.json()).configuration as string;
  };
  const stale=async (guard:string,body:object)=>{
    const before=requests.length;
    const res=await fetch(base+'tasks/task/messages',{method:'POST',
      headers:{'x-frankenstein-configuration':guard},body:JSON.stringify({...body,wait:true})});
    expect(res.status).toBe(409);
    expect(requests.length).toBe(before);
  };
  const first=await sync({activePermissionTier:'review'});
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  const second=await sync({activePermissionTier:'turbo'});
  await stale(first,{content:'创建 app.js 文件'});
  const third=await sync({policyRules:[{id:'safe',category:'test',sensitive:true,action:'ask',patterns:['git status']}]});
  await stale(second,{content:'创建 app.js 文件'});
  const rig=server.db.getRigSlots();
  rig.left_arm.locked=!rig.left_arm.locked;
  const fourth=await sync({rigSlots:rig});
  await stale(third,{content:'创建 app.js 文件'});
  const draft=await send('创建 app.js 文件');
  await sync({activePermissionTier:'review'});
  await stale(fourth,{decision:{itemId:draft.alignment!.itemId,optionId:'confirm'}});
  expect(server.db.getTask('task')!.alignment?.confirmed).toBe(false);
});

it('preserves an explicit CLI review policy through confirmation without mutating desktop settings',async()=>{
  server.db.saveSettings({activePermissionTier:'turbo'});
  const draft=await server.orchestrator.runTaskTurn('task','创建 app.js 文件',{policy:'review'});
  expect(draft?.runtime).toMatchObject({tier:'review',policyOverride:'review'});
  expect(server.db.getSettings().activePermissionTier).toBe('turbo');
  const decision={itemId:draft!.alignment!.itemId,optionId:'confirm'};
  let error:string|undefined;
  const conflict=await server.orchestrator.runTaskTurn('task',decision,{confirm:reason=>{error=reason;}});
  expect(conflict).toBeNull();
  expect(error).toContain('命令行权限');
  expect(attempts).toBe(0);
  server.orchestrator.events.on('sse',({type,payload})=>{
    if(type!=='task_updated') return;
    for(const item of (payload as TaskRecord).stream) if(item.permission?.decision==='pending')
      server.orchestrator.resolvePendingPermission('task',item.id,'rejected','once');
  });
  const done=await server.orchestrator.runTaskTurn('task',decision,{policy:'review'});
  expect(done?.runtime?.tier).toBe('review');
  expect(done?.delivery?.tier).toBe('review');
  expect(server.db.getSettings().activePermissionTier).toBe('turbo');
  expect(fs.existsSync(path.join(workspace,'app.js'))).toBe(false);
});

it('recovers the frozen competition result after a real crash during replanning without retrying a failed lane',async()=>{
  mode='compete';
  const {db}=server;
  const slots=db.getRigSlots();
  slots.right_arm.locked=slots.left_arm.locked=true;
  db.saveRigSlots(slots);
  denyFirstExecutor=true;
  const original=reply;
  reply=(sys,prompt,afterTool)=>{
    if (sys.includes('重排修复')) return {instruction:'修复边界',commands:[]};
    if (sys.includes('独立盲审') && reviews===0) {
      reviews++;
      return {passed:false,blockers:['边界不完整'],checks:[
        {id:'C1',status:'passed',evidence:['E1']},{id:'C2',status:'failed',evidence:['E1']},
      ]};
    }
    return original(sys,prompt,afterTool);
  };
  const draft=await send('创建 app.js 文件');
  const script=[
    "import { createFrankensteinServer } from './server/index.ts'",
    "const engine=createFrankensteinServer("+JSON.stringify({dataDir:db.dataDir,defaultWorkspace:workspace})+")",
    "engine.db.runs.subscribe(e=>{if(e.type==='StateChanged'&&e.state==='Reworking')process.kill(process.pid,'SIGKILL')})",
    "const task=await engine.orchestrator.runTaskTurn('task',"+JSON.stringify({itemId:draft.alignment!.itemId,optionId:'confirm'})+")",
    "console.error(JSON.stringify([task?.runtime?.errors,task?.delivery?.stop]))",
    "process.exit(1)",
  ].join('\n');
  const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',script],{
    timeout:15000,env:{PATH:process.env.PATH,TMPDIR:root,HOME:root,FRANKENSTEIN_DISABLE_KEYCHAIN:'1'},
  });
  let log='';
  child.stderr.on('data',data=>{log+=data;});
  const [,signal]=await once(child,'close');
  expect(signal,log).toBe('SIGKILL');
  db.runs.interruptAbandoned();
  const paused=db.getTask('task')!;
  const rows=paused.delivery!.candidates;
  const failed=rows.find(c=>!c.evidence.length);
  const parent=rows.find(c=>c.evidence.length);
  expect(failed).toBeDefined();
  expect(parent).toBeDefined();
  const deniedCalls=()=>requests.filter(r=>r.model===denied && r.sys.includes('执行工程师')).length;
  const before=deniedCalls();
  expect(before).toBeGreaterThan(0);
  const result=await recover(paused);
  expect(result.status,result.error).toBe(200);
  expect(deniedCalls()).toBe(before);
  expect(requests.filter(r=>r.sys.includes('重排修复'))).toHaveLength(1);
  expect(result.task?.delivery?.candidates.find(c=>c.id===failed!.id)).toMatchObject(failed!);
  expect(result.task?.delivery?.candidates.find(c=>c.wave===2)?.parents).toEqual([parent!.id]);
  expect(result.task?.runtime?.state,JSON.stringify(result.task?.runtime?.errors)).toBe('Completed');
});

it('pauses for an unaffordable replan even with a positive balance and resumes from the prior best',async()=>{
  const {db}=server;
  db.saveModels(db.getModels().map(m=>({...m,inputPricePer1M:1000,outputPricePer1M:1000})));
  db.saveTask({...db.getTask('task')!,budgetCny:1.27});
  const original=reply;
  reply=(sys,prompt,afterTool)=>{
    if (sys.includes('重排修复')) return {instruction:'修复边界',commands:[]};
    if (sys.includes('独立盲审') && !reviews) {
      reviews++;
      return {passed:false,blockers:['缺少边界'],checks:[
        {id:'C1',status:'passed',evidence:['E1']},{id:'C2',status:'failed',evidence:['E1']},
      ]};
    }
    return original(sys,prompt,afterTool);
  };
  const paused=await start();
  expect(paused.spentCny).toBeLessThan(paused.budgetCny);
  expect(paused.runtime?.state,JSON.stringify([paused.delivery?.stop,paused.runtime?.errors])).toBe('Paused');
  expect(paused.runtime?.costShortfall).toBeGreaterThan(0);
  expect(paused.runtime?.recovery?.reason).toContain('预算');
  expect(requests.filter(r=>r.sys.includes('重排修复'))).toHaveLength(0);
  expect((await recover(paused)).status).toBe(409);
  const result=await recover(paused,10);
  expect(result.status,result.error).toBe(200);
  expect(result.task?.runtime?.state,JSON.stringify(result.task?.runtime?.errors)).toBe('Completed');
  expect(result.task?.delivery?.candidates.find(c=>c.wave===2)?.parents).toEqual([paused.delivery!.selected]);
  expect(requests.filter(r=>r.sys.includes('重排修复'))).toHaveLength(1);
  expect(attempts).toBe(2);
});

it.each(['auto','manual','elimination','locked','low'] as const)(
  'respects competition boundaries when replanning %s',async policy=>{
    const {db}=server;
    const bracket=policy==='elimination'||policy==='locked';
    mode=bracket?'compete':'standard';
    const row=db.getTask('task')!;
    db.saveTask({...row,preferences:{mode:bracket?'compete':policy==='manual'?'standard':'auto',
      strategy:bracket?'elimination':'parallel'},budgetCny:policy==='low'?1.6:12});
    db.saveModels(db.getModels().map(m=>({...m,inputPricePer1M:1000,outputPricePer1M:1000})));
    if (policy==='locked') {
      const locked=db.getRigSlots();
      locked.right_arm.locked=locked.left_arm.locked=true;
      db.saveRigSlots(locked);
    }
    const base=reply;
    const firstCount=bracket?2:1;
    reply=(sys,prompt,afterTool)=>{
      if (sys.includes('独立盲审') && reviews<firstCount) {
        reviews++;
        return {passed:false,score:reviews*2,blockers:['FIRST_REVIEW_PRIVATE'],checks:[
          {id:'C1',status:'passed',evidence:['E1']},{id:'C2',status:'failed',evidence:['E1']},
        ]};
      }
      if(sys.includes('重排修复')) return {instruction:'PRIVATE_REPAIR_PLAN',commands:[],restartCompetition:true};
      return base(sys,prompt,afterTool);
    };
    const task=await start();
    const delivery=task.delivery!;
    const waves=delivery.candidates.filter(c=>c.wave===2);
    if (policy==='low') {
      expect(delivery.rounds?.length ?? 0).toBe(0);
      expect(delivery.mode).toBe('standard');
      expect(server.db.runs.events('task').some(e=>e.type==='RouteChanged'&&e.detail.includes('剩余预算'))).toBe(true);
      return;
    }
    expect(task.runtime?.state,JSON.stringify([task.runtime?.errors,delivery.stop,delivery.rounds])).toBe('Completed');
    if (policy==='manual'||policy==='locked') {
      expect(delivery.mode).toBe(policy==='manual'?'standard':'compete');
      expect(delivery.rounds?.length ?? 0).toBe(0);
      expect(waves).toHaveLength(1);
      expect(waves[0].parents).toHaveLength(1);
      return;
    }
    expect(delivery.mode).toBe('compete');
    expect(task.runtime?.mode).toBe('compete');
    expect(delivery.rounds).toHaveLength(1);
    expect(delivery.rounds![0].kind).toBe(bracket?'challenger':'restart');
    expect(waves).toHaveLength(bracket?1:2);
    expect(waves.every(c=>!c.parents?.length && c.kind==='original')).toBe(true);
    const all=delivery.candidates;
    expect(new Set((bracket?all:waves).flatMap(c=>c.authorIds)).size).toBe(bracket?3:2);
    const authors=new Set(all.flatMap(c=>c.authorIds));
    expect(all.some(c=>authors.has(c.reviewer))).toBe(false);
    const entrants=requests.filter(r=>r.sys.includes('执行工程师')).slice(firstCount*2);
    expect(entrants).toHaveLength(waves.length*2);
    for(const r of entrants) expect(r.prompt).not.toMatch(/FIRST_REVIEW_PRIVATE|PRIVATE_REPAIR_PLAN|const n = 1/);
    if(bracket) {
      expect(all[0].eliminatedBy).toBe(all[1].id);
      expect(all[1].eliminatedBy).toBe(all[2].id);
    }
  });

it.each(['standard', 'cooperate'] as const)(
  'allows same-model blind review in %s mode when executor and reviewer are explicitly locked together',
  async (runMode) => {
    mode = runMode;
    const { db } = server;
    const models = db.getModels().slice(0, 2);
    db.saveModels(models);
    const slots = createEmptyRig();
    for (const id of Object.keys(slots) as Array<keyof typeof slots>) {
      slots[id].modelId = id === 'throat' || id === 'left_arm' ? models[1].id : models[0].id;
      slots[id].locked = true;
    }
    db.saveRigSlots(slots);
    const row = db.getTask('task')!;
    db.saveTask({ ...row, coordinatorModelId: models[0].id });
    if (runMode === 'cooperate') {
      const base = reply;
      reply = (sys, prompt, afterTool) => {
        if (sys.includes('执行工程师') && prompt.includes('副手范围') && !prompt.includes('排除副手范围')) {
          if (afterTool) return 'done';
          return {
            tool_calls: [{
              index: 0,
              id: 'write-test',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'app.test.js', content: '// test\n' }) },
            }],
          };
        }
        return base(sys, prompt, afterTool);
      };
    }
    const task = await start();
    expect(task.runtime?.state, JSON.stringify([task.runtime?.errors, task.delivery?.stop])).toBe('Completed');
    expect(task.runtime?.assignments.right_arm).toBe(models[0].id);
    expect(task.runtime?.assignments.torso).toBe(models[0].id);
    expect(task.runtime?.warnings.some((w) => w.includes('审查模型与执行模型相同'))).toBe(true);
    expect(reviews).toBeGreaterThanOrEqual(1);
  },
);

it('recovers from a harmless candidateDenied read (.git) without discarding the candidate edits', async () => {
  let step = 0;
  const base = reply;
  reply = (sys, prompt, afterTool) => {
    if (sys.includes('执行工程师')) {
      step += 1;
      if (step === 1) {
        return {
          tool_calls: [{
            index: 0,
            id: 'peek-git',
            function: { name: 'list_files', arguments: JSON.stringify({ path: '.git' }) },
          }],
        };
      }
      if (step === 2) {
        attempts += 1;
        return {
          tool_calls: [{
            index: 0,
            id: 'write-app',
            function: { name: 'write_file', arguments: JSON.stringify({ path: 'app.js', content: 'const n = 2;\n' }) },
          }],
        };
      }
      return 'done';
    }
    return base(sys, prompt, afterTool);
  };
  const task = await start();
  expect(task.runtime?.state, JSON.stringify([task.runtime?.errors, task.delivery?.stop])).toBe('Completed');
  expect(reviews).toBeGreaterThanOrEqual(1);
  expect(fs.readFileSync(path.join(workspace, 'app.js'), 'utf8')).toBe('const n = 2;\n');
  const execCard = task.stream.find((item) => item.slotId === 'right_arm');
  expect(execCard?.toolCalls?.some((t) => t.status === 'blocked' && t.detail === '超出候选权限')).toBe(true);
});
