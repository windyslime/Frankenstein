// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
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
const requests: { sys: string; prompt: string; model: string }[] = [];
let mode: string, attempts: number, reviews: number;
let reply: (sys: string, prompt: string, afterTool: boolean) => unknown;
beforeEach(async () => {
  vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'confirmed-'));
  workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace);
  server = createFrankensteinServer({ dataDir: path.join(root, 'data'), defaultWorkspace: workspace });
  requests.length = attempts = reviews = 0;
  mode = 'standard';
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
      const { messages, model } = JSON.parse(body);
      const sys = messages[0].content,
        prompt = messages[1].content;
      requests.push({ sys, prompt, model });
      const out = reply(sys, prompt, messages.length > 2);
      const delta =
        out && typeof out === 'object' && 'tool_calls' in out
          ? out
          : { content: typeof out === 'string' ? out : JSON.stringify(out) };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: ' +
          JSON.stringify({ choices: [{ delta }], usage: { prompt_tokens: 120, completion_tokens: 60 } }) +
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
