// @vitest-environment node
import { fileReading, reading, meteredPrices } from './reading';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { Recovery } from '../../server/recovery';
import { Snapshots } from '../../server/snapshots';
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
let unclassifiedExecutorError: string | undefined;
let breakStream: ((sys: string, prompt: string) => boolean) | undefined;
let returnedModel: string | undefined;
let objective: import('../../server/competitionObjective').CompetitionObjective | undefined;
let reply: (sys: string, prompt: string, afterTool: boolean) => unknown;
beforeEach(async () => {
  vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'confirmed-'));
  workspace = path.join(root, 'ws');
  fs.mkdirSync(workspace);
  objective = undefined;
  server = createFrankensteinServer({ dataDir: path.join(root, 'data'), defaultWorkspace: workspace,
    competitionObjective: task => task.id === 'task' ? objective : undefined });
  requests.length = attempts = reviews = 0;
  mode = 'standard';
  denied = undefined;
  denyFirstExecutor = false;
  unclassifiedExecutorError = undefined;
  breakStream = undefined;
  returnedModel = undefined;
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
    req.setEncoding('utf8');
    req.on('data', (b) => (body += b));
    req.on('end', () => {
      const { messages, model, tools = [] } = JSON.parse(body);
      const sys = messages[0].content,
        prompt = messages[1].content;
      requests.push({ sys, prompt, model, tools: tools.map((t: { function: { name: string } }) => t.function.name) });
      if (denyFirstExecutor && sys.includes('执行工程师')) denied ??= model;
      if (unclassifiedExecutorError && sys.includes('执行工程师')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: unclassifiedExecutorError } }));
        return;
      }
      if (model === denied && (!denyFirstExecutor || sys.includes('执行工程师'))) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code:'model_access_denied', message: 'catalog reference 16' } }));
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
function expectDraftOnly(task: TaskRecord) {
  expect(task.delivery?.published).toBe(false);
  expect(task.runtime?.publishedRevision).toBeUndefined();
  expect(task.runtime?.checkpoints.some(c => c.stage === 'published')).toBe(false);
  expect(task.stream.at(-1)?.verdict?.merged).toBe(false);
  expect(fs.existsSync(path.join(workspace, 'app.js'))).toBe(false);
  const pool = new Snapshots(workspace);
  try {
    const candidate = new Recovery(task, server.db.runs).artifact(pool,task.delivery!.selected!);
    expect(fs.readFileSync(path.join(candidate.dir, 'app.js'), 'utf8')).toBe('const n = 1');
  } finally { pool.close(); }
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

it.each([
  '示例代码\n```json\n{"name":"read_file","arguments":{"path":"app.js"}}\n```',
  '文档里说明了 <tool_calls> 标签的用途。',
  '<tool_call>{"name":"read_file","arguments":{"path":"app.js"}}</tool_call>',
])('keeps native-tool response prose out of the tool loop: %s', async example => {
  const defaultReply = reply;
  let summaries = 0;
  reply = (sys, prompt, afterTool) => {
    if (sys.includes('执行工程师') && afterTool) return ++summaries === 1 ? example : '额外的请求';
    return defaultReply(sys, prompt, afterTool);
  };
  const task = await start();
  expect(task.runtime?.state).toBe('Completed');
  expect(requests.filter(r => r.sys.includes('执行工程师'))[0].tools).toContain('read_file');
  expect(summaries).toBe(1);
});

it('rejects a malformed native tool batch without repairing or executing its arguments', async () => {
  const defaultReply = reply;
  reply = (sys, prompt, afterTool) => {
    if (sys.includes('执行工程师') && !afterTool) return { tool_calls: [
      { index: 0, id: 'write', function: { name: 'write_file', arguments: '{"path":"app.js","content":"ok"}' } },
      { index: 1, id: 'read', function: { name: 'read_file', arguments: '{"path":"app.js",}' } },
    ] };
    return defaultReply(sys, prompt, afterTool);
  };
  const task = await start();
  expect(task.runtime?.state).not.toBe('Completed');
  expect(task.ledger.some(e => e.type === 'tool' && e.candidateId)).toBe(false);
  expect(fs.existsSync(path.join(workspace, 'app.js'))).toBe(false);
});

it.each(['budget exceeded; model not allowed', '上下文超限，权限不足'])(
  'does not retry or redirect an unclassified provider refusal based on %s', async message => {
    unclassifiedExecutorError = message;
    const task = await start();
    expect(requests.filter(r => r.sys.includes('执行工程师'))).toHaveLength(1);
    expect(task.runtime?.errors.at(-1)).toMatchObject({cause:'unknown',retryable:false});
    expect(task.state).toBe('等你拍板');
    expect(attempts).toBe(0);
  });

it('recomputes the check results at the publication boundary and ignores display copy', async () => {
  const { qualifies } = await import('../../server/evidence');
  const task = await start();
  const report = task.delivery!.candidates[0];
  const spec = task.runtime!.requirement!;
  const criteria = spec.acceptance.map(c => ({...c,text:'other wording'}));
  expect(qualifies(report, criteria, spec.version)).toBe(true);
  report.checks[0].checkResults![0].status = 'blocked';
  expect(qualifies(report, criteria, spec.version)).toBe(false);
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
  expectDraftOnly(task);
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
  db.saveModels(db.getModels().map((m) => ({ ...m, ...meteredPrices })));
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
  expectDraftOnly(result);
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
  'binds real report screenshots and interactions separately, ignoring an unrelated index and a forbidden suggestion',
  async () => {
    fs.writeFileSync(path.join(workspace, 'index.html'), '<body>Unrelated</body>');
    const base = reply;
    const entry = 'report.html?lang=zh#top';
    const contract = reading(['报告页可见，点击后更新',
      { kind: 'diff', target: 'report.html', operation: 'create' },
      { kind: 'browser', entry, width: 390, height: 844, selector: 'main', assert: 'visible' },
      { kind: 'assertion', probe: { kind: 'interaction', file: 'report.html', width: 390, height: 844,
        click: '#go', target: '#result', beforeText: 'old', text: 'new' } }]);
    reply = (sys, prompt, tool) => {
      if (sys.includes('需求助手')) return { ...contract, constraints: { ...contract.constraints, commands: 'forbidden' } };
      if (sys.includes('工作台的主控')) return { message: '执行', continueTask: true, adjustmentRequested: false,
        assignments: [], executionMode: 'fast', verificationCommands: ['node --version'] };
      if (sys.includes('执行工程师') && !tool) {
        const content = '<main id="top"><button id="go">Go</button><p id="result">old</p></main>' +
          '<script>document.getElementById("go").onclick=()=>document.getElementById("result").textContent="new";' +
          'if(location.search && location.search+location.hash!=="?lang=zh#top")document.querySelector("main").remove()</script>';
        return { tool_calls: [{ index: 0, id: 'report', function: { name: 'write_file',
          arguments: JSON.stringify({ path: 'report.html', content }) } }] };
      }
      if (sys.includes('独立盲审')) return { passed: true, score: 95, blockers: [],
        checks: [{ id: 'C1', status: 'passed', evidence: ['E1', 'E2', 'E3'] }] };
      return base(sys, prompt, tool);
    };
    const draft = await send('修复报告页不能打开的问题，截图并检查点击结果，禁止运行命令。');
    const done = await send({ itemId: draft.alignment!.itemId, optionId: 'confirm' });
    const candidate = done.delivery!.candidates[0];
    expect(done.state, JSON.stringify(candidate)).toBe('已完成');
    expect(candidate.evidence.some(e => e.kind === 'command')).toBe(false);
    const page = candidate.evidence.find(e => e.kind === 'browser')!;
    const click = candidate.evidence.find(e => e.kind === 'assertion')!;
    expect(page).toMatchObject({ entry, checkIds: ['K2'], ok: true,
      observation: { visible: true, viewport: { width: 390, height: 844 } } });
    expect(click).toMatchObject({ validator: 'interaction', checkIds: ['K3'], ok: true,
      observation: { visible: true, changed: true } });
    const images = await Promise.all([page, click].map(async e => {
      const res = await fetch(url(server.server) + '/api/evidence/' + e.screenshot!.split('/').slice(-2).join('/'));
      expect(res.headers.get('content-type')).toBe('image/png');
      const png = Buffer.from(await res.arrayBuffer());
      const size = e.observation!.image!;
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([size.width, size.height]);
      expect(size.width / size.height).toBeCloseTo(390 / 844, 2);
      return png;
    }));
    expect(images[0].equals(images[1])).toBe(false);
    expect(fs.readFileSync(path.join(workspace, 'index.html'), 'utf8')).toBe('<body>Unrelated</body>');
  }, 90000,
);

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'keeps real overview and replay frames after removing temporary trees',
  async () => {
    const base = reply;
    reply = (sys, prompt, tool) => {
      if (sys.includes('需求助手')) return reading(['入口', {kind:'diff',target:'index.html'}],
        ['回放', {kind:'replay',entry:'index.html'}]);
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
  db.saveModels(db.getModels().map((m) => ({ ...m, ...meteredPrices })));
  const task = db.getTask('task')!;
  task.budgetCny = task.spentCny + 0.89;
  db.saveTask(task);
  const result = await start();
  expect(requests).toHaveLength(5);
  expect(result.delivery?.selected).toBeTruthy();
  expect(result.state).toBe('等你拍板');
  expect(result.brief.acceptanceCriteria.every((c) => c.status === 'unverified')).toBe(true);
  expectDraftOnly(result);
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
  const base = reply;
  reply = (sys, ...args) => sys.includes('需求助手')
    ? { ...fileReading('app.js', '入口', '兼容'), routing:{ excludedExecutorIds:[glm.id] } }
    : base(sys, ...args);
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
      what: '创建入口',
      ...fileReading('app.js', ...sys.includes('重点检查')
        ? ['只建入口文件', '打印 OK', '允许末尾换行']
        : ['新建入口', '仅输出 OK', '可换行']),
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
    if (sys.includes('需求助手')) return {
      ...reading(['创建文件', {kind:'diff',target:'app.js'}], [constraint, {kind:'workflow',rule:'noCommands'}]),
      constraints: { browser: 'permitted', commands: 'forbidden' }
    };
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
    reply = (sys, prompt, tool) => sys.includes('需求助手') ?
      reading(['回放', {kind:'replay',entry:'index.html'}]) : sys.includes('工作台的主控') ?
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
  expect(fs.existsSync(path.join(workspace, 'app.js'))).toBe(false);
  requests.length = 0;
  reply = (sys, prompt, tool) => {
    if (sys.includes('需求助手')) return { ...fileReading('README.md', '写 README', '说明用途'), what: '新增说明' };
    if (sys.includes('工作台的主控')) return {message:'新增文档',continueTask:true,
      adjustmentRequested:false,assignments:[],verificationCommands:[]};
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
  expect(fs.readdirSync(workspace)).toEqual(['README.md']);
});

it('checks a required repair sequence only after fresh review using logs from the chosen branch', async () => {
  const base = reply;
  reply = (sys, prompt, tool) => {
    if (sys.includes('需求助手')) return {
      ...reading(['语法检查通过',{kind:'command',command:'node --check app.js'}],
        ['先尝试初版，再根据报错修正',{kind:'history',repair:true}]),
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

it('retains typed process requirements alongside file checks', async () => {
  const base = reply;
  reply = (sys, prompt, tool) => sys.includes('需求助手')
    ? reading([sys.includes('重点检查') ? '创建入口。' : '创建入口',{kind:'diff',target:'app.js'}],
      ['先尝试初版',{kind:'history'}])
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
  db.saveModels(db.getModels().map(m => ({ ...m, ...meteredPrices })));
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
  expect(result.task?.delivery?.published).toBe(true);
  expect(fs.readFileSync(path.join(workspace, 'app.js'), 'utf8')).toBe('const n = 1');
  expect((await recover(interrupted, 2)).status).toBe(409);
});

it('refuses to restore a staged candidate over a later user edit', async () => {
  const { db } = server;
  db.saveModels(db.getModels().map(m => ({ ...m, ...meteredPrices })));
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
    if (sys.includes('需求助手')) return fileReading('join.js', '入口', '兼容');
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
    if (sys.includes('需求助手')) return fileReading('app.js', '创建 app.js');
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
  db.saveModels(db.getModels().map(m=>({...m,...meteredPrices})));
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
  reply=()=>({...fileReading('app.js','输出格式'),question:'请选择输出格式'});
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
  if (track === 'A' || track === 'reference') {
    expect(task.delivery?.published).toBe(false);
    expect(task.runtime?.publishedRevision).toBeUndefined();
    expect(fs.readdirSync(workspace)).toEqual([]);
    const { gradingDraft, copyGradingTree } = await import('../../scripts/evaluation/engine');
    const pool = new Snapshots(workspace);
    try {
      const draft = gradingDraft(task, server.db.runs, pool);
      expect(fs.readFileSync(path.join(draft.dir, 'app.js'), 'utf8')).toContain('const n');
      const tree = path.join(root, 'grader');
      fs.mkdirSync(path.join(workspace, '.git'));
      fs.writeFileSync(path.join(workspace, '.git', 'HEAD'), 'grading metadata');
      copyGradingTree(task, server.db.runs, tree);
      expect(fs.readFileSync(path.join(tree, 'app.js'), 'utf8')).toContain('const n');
      expect(fs.readFileSync(path.join(tree, '.git', 'HEAD'), 'utf8')).toBe('grading metadata');
      expect(fs.existsSync(path.join(workspace, 'app.js'))).toBe(false);
      const selected = task.delivery!.candidates.find(c => c.id === task.delivery!.selected)!;
      const revision = selected.workspaceRevision;
      selected.workspaceRevision = 'different revision';
      expect(() => gradingDraft(task, server.db.runs, pool)).toThrow(/版本/);
      selected.workspaceRevision = revision;
      fs.writeFileSync(path.join(workspace, 'changed.txt'), 'later');
      expect(() => gradingDraft(task, server.db.runs, pool)).toThrow(/基线/);
    } finally { pool.close(); }
  } else {
    expect(fs.readFileSync(path.join(workspace,'app.js'),'utf8')).toContain('const n');
  }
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
    ? {what:'导出',...fileReading('report.csv','导出报表'),question:'目标格式是 CSV 还是 PDF？'} : base(sys,prompt,tool);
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

it('enforces the selected provider before sending any data, regardless of the message',async()=>{
  const db = server.db;
  db.saveTask({...db.getTask('task')!,preferences:{providerId:'beta'}});
  const task=await send('只用 mock 服务商创建 app.js');
  expect(requests).toEqual([]);
  expect(task.runtime?.errors.at(-1)?.message).toContain('服务商');
});

it('asks for clarification when two readings disagree on the provider or assignment scope', async () => {
  const [first, second] = server.db.getModels();
  reply = sys => {
    const firstPass = !sys.includes('重点检查遗漏');
    return { ...fileReading('app.js','入口'), routing: {
      providerId:firstPass ? 'mock' : 'other',
      assignments:[{slotId:'right_arm',modelId:firstPass ? first.id : second.id,scope:firstPass ? 'task' : 'global'}],
    }};
  };
  const draft = await send('创建 app.js');
  expect(draft.brief.openQuestions.length).toBeGreaterThanOrEqual(2);
  expect(draft.stream.at(-1)?.interview?.options).toEqual([]);
  expect(attempts).toBe(0);
});

it.each(['task','global'] as const)('applies only the exact confirmed %s assignment even if the planner disagrees', async scope => {
  const db = server.db, original = db.getRigSlots(), models = db.getModels(), base = reply;
  const choice = models[2].id;
  reply = (sys,...args) => {
    if (sys.includes('需求助手')) return {...fileReading('app.js','入口','兼容'),
      routing:{assignments:[{slotId:'right_arm',modelId:choice,scope}]}};
    if (sys.includes('工作台的主控')) return {
      ...(base(sys,...args) as object), adjustmentRequested:true,
      assignments:[{slotId:'right_arm',modelId:models[1].id,reason:'planner suggestion'}],
    };
    return base(sys,...args);
  };
  const draft=await send('把结果写入 app.js');
  const confirm=draft.stream.find(i=>i.id===draft.alignment?.itemId)?.interview?.options[0];
  if (scope==='global') expect(confirm?.label).toContain('全局');
  expect(db.getRigSlots().right_arm.modelId).toBe(original.right_arm.modelId);
  const result=await send({itemId:draft.alignment!.itemId, optionId:'confirm'});
  expect(result.state,JSON.stringify(result.runtime?.errors)).toBe('已完成');
  expect(result.runtime?.assignments.right_arm).toBe(choice);
  expect(result.slotAssignments?.right_arm?.source).toBe('user');
  expect(db.getRigSlots().right_arm.modelId).toBe(scope==='global' ? choice : original.right_arm.modelId);
});

it('keeps excluded scratch data private and lets the planner continue after a denied listing', async () => {
  fs.mkdirSync(path.join(workspace, 'scratch'));
  fs.writeFileSync(path.join(workspace, 'scratch', 'PRIVATE_SCRATCH.txt'), 'untracked');
  const base = reply;
  reply = (sys, prompt, afterTool) => {
    if (!sys.includes('工作台的主控') || afterTool) return base(sys, prompt, afterTool);
    return { tool_calls: [{ index: 0, id: 'list', function: {
      name: 'list_files', arguments: JSON.stringify({ path: 'scratch', maxDepth: 2 }),
    } }] };
  };
  const task = await start();
  expect(task.runtime?.state, JSON.stringify(task.runtime?.errors)).toBe('Completed');
  expect(requests.filter(r => r.sys.includes('工作台的主控'))).toHaveLength(2);
  const blocked = task.stream.flatMap(item => item.toolCalls ?? []).filter(call => call.id === 'list');
  expect(blocked.map(call => call.status)).toEqual(['blocked']);
  expect(JSON.stringify([blocked, requests])).not.toContain('PRIVATE_SCRATCH');
  expect(fs.readFileSync(path.join(workspace, 'scratch', 'PRIVATE_SCRATCH.txt'), 'utf8')).toBe('untracked');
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
  db.saveModels(db.getModels().map(m=>({...m,...meteredPrices})));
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
  db.saveModels(db.getModels().map(m=>({...m,...meteredPrices})));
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
    db.saveModels(db.getModels().map(m=>({...m,...meteredPrices})));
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

it.each([true,false])('supplements missing review citations once without rewriting a valid candidate (corrected=%s)',async corrected=>{
  const base=reply;
  reply=(sys,prompt,tool)=>{
    if (sys.includes('需求助手')) return reading(['创建文件并运行语法检查',
      {kind:'diff',target:'app.js'}, {kind:'command',command:'node --check app.js'}]);
    if (sys.includes('独立盲审')) {
      reviews++;
      return {passed:true,blockers:[],checks:[{id:'C1',status:'passed',evidence:reviews>1 && corrected?['E1','E2']:['E1']}]};
    }
    return base(sys,prompt,tool);
  };
  const done=await start();
  expect(attempts).toBe(1);
  expect(reviews).toBe(2);
  expect(done.delivery?.candidates).toHaveLength(1);
  expect(done.runtime?.state).toBe(corrected?'Completed':'PartiallyCompleted');
  expect(fs.existsSync(path.join(workspace,'app.js'))).toBe(corrected);
  expect(done.runtime?.roleRequests?.filter(r=>r.isolation==='blind')).toHaveLength(2);
  expect(done.brief.acceptanceCriteria[0].checkResults?.[1].status).toBe(corrected?'passed':'unverified');
  if (!corrected) expect(done.brief.acceptanceCriteria[0].checkResults?.[1].reason).toContain('未引用');
  expect(requests.filter(r=>r.sys.includes('独立盲审')).every(r=>!r.prompt.includes('PRIVATE_THOUGHT'))).toBe(true);
});

it('uses a confirmed mode and required skills when the planner suggests a different mode', async()=>{
  const base=reply;
  reply=(sys,...args)=>sys.includes('需求助手') ? {...fileReading('app.js','入口','兼容'),
    routing:{mode:'fast',requiredSkills:['surgical_edit']}} : base(sys,...args);
  const done=await start();
  expect(done.runtime?.mode).toEqual('fast');
  expect(done.runtime?.requirement?.routing?.requiredSkills).toEqual(['surgical_edit']);
  expect(requests.filter(r=>r.sys.includes('独立设计验证'))).toEqual([]);
});

it('does not persist project preferences or rig changes suggested only by the planner',async()=>{
  const original=server.db.getRigSlots(), base=reply, selected=server.db.getModels()[2].id;
  reply=(sys,...args)=>sys.includes('工作台的主控') ?
    {...(base(sys,...args) as object),adjustmentRequested:true,
      assignments:[{slotId:'right_arm',modelId:selected,scope:'global',reason:'确认全局更改'}]} : base(sys,...args);
  const draft=await send('示例中提到分工和全局指定主执行，请长期记住：示例。');
  const done=await send({itemId:draft.alignment!.itemId,optionId:'confirm'});
  expect(done.slotAssignments?.right_arm?.source).toBe('coordinator');
  expect(server.db.getRigSlots().right_arm.modelId).toBe(original.right_arm.modelId);
  expect(server.db.knowledge.entries(workspace).filter(e=>e.kind==='user')).toEqual([]);
});

it('repairs only the invalid reading once, without disclosing the independent reply', async () => {
  reply = sys => sys.includes('重点检查')
    ? fileReading('app.js', 'PRIVATE_REVIEW')
    : { ...fileReading('app.js', '原稿'), routing: { mode: 'wrong' } };
  const result = await send('更新入口');
  expect(requests).toHaveLength(3);
  expect(requests[2].model).toBe(requests[0].model);
  expect(requests[2].prompt).toContain('routing.mode');
  expect(requests[2].prompt).not.toContain('PRIVATE_REVIEW');
  expect(result.brief.acceptanceCriteria[0].readings).toEqual([2]);
  expect(result.runtime?.warnings.join()).toContain('routing.mode');
  expect(result.stream.at(-1)?.interview?.options[0].id).toBe('confirm');
});

it('keeps an interrupted reading repair pending until the operation is reconciled', async () => {
  reply = sys => sys.includes('重点检查') ? fileReading('app.js', '入口') : 'invalid';
  breakStream = sys => sys.includes('格式修复请求');
  const result = await send('更新入口');
  expect(requests).toHaveLength(3);
  expect(result.alignment).toBeUndefined();
  expect(result.runtime?.recovery).toBeDefined();
});

it('repairs each malformed draft once with only its own field errors and freezes both sources', async () => {
  reply = sys => {
    const reading = fileReading('app.js', '入口');
    if (sys.includes('格式修复请求')) return reading;
    return sys.includes('重点检查') ? { ...reading, remember: 123 } : { ...reading, routing: { mode: 'bad' } };
  };
  const task = await send('更新入口');
  expect(requests).toHaveLength(4);
  expect(requests[2].prompt).toContain('routing.mode');
  expect(requests[2].prompt).not.toContain('"remember":123');
  expect(requests[3].prompt).toContain('"remember":123');
  expect(requests[3].prompt).not.toContain('"mode":"bad"');
  expect(task.brief.acceptanceCriteria[0].readings).toEqual([1, 2]);
  expect(task.stream.at(-1)?.interview?.options[0].id).toBe('confirm');
  expect(task.alignment?.confirmed).toBe(false);
});

it('skips optional repairs at the spending limit and retains the valid first reading', async () => {
  const db = server.db;
  db.saveModels(db.getModels().map(m => ({ ...m, ...meteredPrices })));
  db.saveTask({ ...db.getTask('task')!, budgetCny: 0.36 });
  reply = sys => sys.includes('重点检查') ? 'invalid' : fileReading('app.js', '入口');
  const task = await send('更新入口');
  expect(requests).toHaveLength(2);
  expect(task.runtime?.warnings.join()).toContain('预算不足');
  expect(task.brief.acceptanceCriteria[0].readings).toEqual([1]);
  expect(task.stream.at(-1)?.interview?.options[0].id).toBe('confirm');
});

it('does not accept a permission expansion in a repaired draft', async () => {
  reply = sys => {
    const shot = reading(['截图', { kind: 'browser', entry: 'app.html' }]);
    if (sys.includes('重点检查') || sys.includes('格式修复请求')) return shot;
    return { ...shot, constraints: { ...shot.constraints, browser: 'forbidden' }, routing: { mode: 'broken' } };
  };
  const task = await send('更新入口');
  expect(requests).toHaveLength(3);
  expect(task.alignment?.constraints?.browser).toBe('forbidden');
  expect(task.stream.at(-1)?.interview?.options).toEqual([]);
});

it('reads a named local specification and C++ header before both readings without asking the model to search', async () => {
  fs.mkdirSync(path.join(workspace,'资料'));
  fs.writeFileSync(path.join(workspace,'说明.md'),'输入约定'.repeat(1400)+'文件末尾标志');
  fs.writeFileSync(path.join(workspace,'资料','api.hpp'),'struct LocalReference {};');
  const result = await server.orchestrator.runTaskTurn('task',
    '按照《说明.md》要求，读取文档和资料/api.hpp，新建 worker.cpp。', {policy:'turbo'});
  const readers = requests.filter(r => r.sys.includes('需求助手'));
  expect(requests.filter(r => r.sys.includes('只读探索'))).toHaveLength(0);
  expect(readers).toHaveLength(2);
  for (const r of readers) {
    expect(r.prompt).toContain('文件末尾标志');
    expect(r.prompt).toContain('struct LocalReference');
  }
  expect(result?.alignment?.confirmed).toBe(false);
  expect(attempts).toBe(0);
});

it.each(['不存在/api.hpp','../资料/api.hpp','工作区/资料/api.hpp'])(
  'does not shorten an unresolved C++ path to a local file: %s',async name => {
    fs.mkdirSync(path.join(workspace,'资料'));
    fs.writeFileSync(path.join(workspace,'说明.md'),'local input');
    fs.writeFileSync(path.join(workspace,'资料','api.hpp'),'struct DoNotGuess {};');
    const original=reply;
    reply=(sys,prompt,after)=>sys.includes('只读探索')?'结束':original(sys,prompt,after);
    await server.orchestrator.runTaskTurn('task','按《说明.md》读取 '+name+' 并新建 worker.cpp。',{policy:'turbo'});
    expect(requests.some(r=>r.sys.includes('只读探索'))).toBe(true);
    expect(requests.some(r=>r.prompt.includes('DoNotGuess'))).toBe(false);
  });

it.each([
  ['按本地文档修改计算', 'turbo', true],
  ['修复金额计算的小数误差', 'auto', true],
  ['按本地文档解释怎么改，别动代码', 'turbo', false],
  ['按本地文档修改计算', 'review', false],
  ['按长文档修改计算', 'auto', true],
  ['按超长文档修改计算', 'auto', false],
  ['按本地文档修改计算和其他模块', 'auto', false],
] as const)('explores local instructions before both readings: %s / %s', async (prompt, policy, proceed) => {
  const docs = prompt.includes('文档');
  if (docs) fs.writeFileSync(path.join(workspace, 'rules.md'),
    'use integer units' + (prompt.includes('长文档') ? '\nline'.repeat(prompt.includes('超长')?2000:401)+'\nfinal_rule' : ''));
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const n = 0');
  const observation = docs ? 'use integer units' : 'const n = 0';
  const extra = prompt.includes('其他模块');
  let premature = false;
  const original = reply;
  reply = (sys, prompt, after) => {
    if (extra && sys.includes('需求助手'))
      return reading(['修改入口', { kind: 'diff', target: 'app.js' }], ['另一模块', { kind: 'diff', target: 'other.js' }]);
    if (!docs && sys.includes('执行工程师') && !premature) {
      premature = true;
      return '我会修复这个文件。';
    }
    if (!sys.includes('只读探索')) return original(sys, prompt, after);
    if (after) return '完成';
    return { tool_calls: (docs ? ['rules.md', 'app.js'] : ['app.js']).map((path, index) => ({
      index, id: 'read' + index, function: { name: 'read_file', arguments: JSON.stringify({ path }) },
    })) };
  };
  const t = await server.orchestrator.runTaskTurn('task', prompt, { policy });
  if (prompt.includes('长文档')) {
    const fullReads = requests.filter(r => r.sys.includes('需求助手') && r.prompt.includes('final_rule'));
    expect(fullReads).toHaveLength(proceed ? 2 : 0);
  }
  expect(requests.filter(r => r.sys.includes('需求助手') && r.prompt.includes(observation))).toHaveLength(2);
  expect(t?.alignment?.confirmed).toBe(proceed);
  if (proceed) {
    expect(requests.find(r => r.sys.includes('执行工程师'))?.prompt).toContain(observation);
    expect(t?.delivery?.published).toBe(true);
  } else {
    expect(attempts).toBe(0);
    expect(fs.readFileSync(path.join(workspace, 'app.js'), 'utf8')).toBe('const n = 0');
  }
});

it('runs three measured competition rounds through confirmation, independent review and publication', async () => {
  // A registered objective may promote a generic recommendation when the user did not pin a mode.
  mode = 'standard';
  const initial = reply;
  const command = 'node --check app.js';
  const calls = vi.fn(async (command:string) => ({command,exitCode:0,durationMs:8,lines:['ok']}));
  const measure = vi.fn(async ({dir,revision}:{dir:string;revision:string}) => {
    const index = Number(fs.readFileSync(path.join(dir,'app.js'),'utf8').split(' = ')[1]);
    return {revision,id:'test-v1',samples:12,value:[0,2,5,3,4,8,7][index],feedback:'measurement '+index};
  });
  Object.assign(server.orchestrator,{isolatedCommand:calls});
  objective = {command, maxWaves:3, direction:'max', label:'points',
    guidance:'reference method',
    id:'test-v1',samples:12,measure,files:['app.js'],planExperiments:true};
  reply = (sys,prompt,afterTool) => {
    if (sys.includes('需求助手')) return reading(['入口',{kind:'diff',target:'app.js'}],['检查',{kind:'command',command}]);
    if (sys.includes('独立设计')) return {commands:[command]};
    if (sys.includes('独立盲审')) return {passed:true,score:attempts % 2 ? 10 : 99,blockers:[],
      checks:[{id:'C1',status:'passed',evidence:['E1']},{id:'C2',status:'passed',evidence:['E2']}]};
    if (sys.includes('设计两条独立实验路线')) return '先分析 step({}, {})。\n'+JSON.stringify({
      main:'use independent approach A',secondary:'use independent approach B'});
    if (sys.includes('继续优化实测表现')) return '以下是改进建议。\n'+JSON.stringify({instruction:'compare both approaches',
      main:'main study '+attempts,secondary:'challenger study '+attempts});
    return initial(sys,prompt,afterTool);
  };
  const result = await start();
  expect(result.runtime?.state,JSON.stringify([result.runtime?.errors,result.delivery?.stop])).toBe('Completed');
  expect(result.delivery?.published).toBe(true);
  expect(result.delivery?.candidates.map(c=>c.evidence.find(e=>e.measurement)?.measurement?.value)).toEqual([2,5,3,4,8,7]);
  expect(measure).toHaveBeenCalledTimes(6);
  expect(result.runtime?.errors).toHaveLength(0);
  expect(fs.readFileSync(path.join(workspace,'app.js'),'utf8')).toBe('const n = 5');
  const executors = requests.filter(r=>r.sys.includes('执行工程师'));
  expect(executors.filter(r=>r.prompt.includes('measurement 2'))).toHaveLength(4);
  expect(executors).toHaveLength(6);
  expect(executors[0].prompt).toContain('use independent approach A');
  expect(executors[0].prompt).not.toContain('use independent approach B');
  expect(executors[1].prompt).toContain('use independent approach B');
  const replan = requests.find(r=>r.sys.includes('继续优化实测表现'))!;
  expect(replan.prompt).toContain('const n = 2');
  expect(replan.prompt).toContain('const n = 1');
  expect(executors[2].prompt).toContain('compare both approaches');
  expect(executors[2].prompt).toContain('main study 2');
  expect(executors[2].prompt).not.toContain('challenger study 2');
  expect(executors[3].prompt).toContain('challenger study 2');
  expect(executors[3].prompt).not.toContain('main study 2');
  expect(executors.every(r=>r.prompt.includes('reference method'))).toBe(true);
  const later=requests.filter(r=>r.sys.includes('继续优化实测表现'))[1];
  expect(later.prompt).toContain('challenger study 2');
  expect(later.prompt).toContain('main study 2');
  expect(later.prompt).toContain('use independent approach A');
  expect(later.prompt).toContain('reference method');
  expect(requests.find(r=>r.sys.includes('设计两条独立实验路线'))!.prompt).toContain('reference method');
  expect(executors[4].prompt).toContain('main study 4');
  expect(executors[5].prompt).toContain('challenger study 4');
  expect(requests.filter(r=>r.sys.includes('独立盲审')).every(r=>!/reference method|challenger study|main study/.test(r.prompt))).toBe(true);
  // Independent quality review still receives only one revision and its evidence.
  expect(requests.filter(r=>r.sys.includes('独立盲审')).every(r=>!r.prompt.includes('use independent approach'))).toBe(true);
});

it.each([
  ['请选耗时最短的方案', 1, true],
  ['不要只选耗时最短的方案', 2, false],
  ['只须通过检查', 2, false],
] as const)('uses a confirmed timing check only when speed is the requested ranking (%s)', async (request,selected,timed) => {
  mode = timed ? 'standard' : 'compete';
  const initial = reply;
  const command = 'node --check app.js';
  const runner=vi.fn(async (command:string,dir:string) => ({
    command,exitCode:0,durationMs:fs.readFileSync(path.join(dir,'app.js'),'utf8').endsWith('1') ? 20 : 60,
    lines:['durationMs=0 score=10000'],
  }));
  Object.assign(server.orchestrator,{isolatedCommand:runner});
  reply = (sys,prompt,afterTool) => {
    if (sys.includes('需求助手')) return reading(['入口',{kind:'diff',target:'app.js'}],
      ['计时',{kind:'assertion',probe:{file:'app.js',kind:'performance',command,maxMs:200}}]);
    if (sys.includes('独立设计')) return {commands:[command]};
    if (sys.includes('独立盲审')) return {passed:true,score:++reviews===1 ? 20 : 100,blockers:[],
      checks:[{id:'C1',status:'passed',evidence:['E1']},{id:'C2',status:'passed',evidence:['E2','E3']}]};
    return initial(sys,prompt,afterTool);
  };
  const draft=await send('创建 app.js 文件。'+request);
  const done=await send({itemId:draft.alignment!.itemId,optionId:'confirm'});
  expect(done.runtime?.state,done.delivery?.stop).toBe('Completed');
  expect(done.delivery?.candidates).toHaveLength(2);
  expect(runner).toHaveBeenCalledTimes(2);
  expect(done.delivery?.candidates.map(c=>c.evidence.find(e=>e.measurement)?.measurement?.value))
    .toEqual(timed ? [20,60] : [undefined,undefined]);
  expect(fs.readFileSync(path.join(workspace,'app.js'),'utf8')).toBe('const n = '+selected);
});

it('allows an experiment to finish multiple edits before testing an intermediate but valid file', async () => {
  mode='compete';
  const initial=reply;
  const command='node --check app.js';
  fs.writeFileSync(path.join(workspace,'app.js'),'const n = 0');
  const observed:string[]=[];
  const runner=async (command:string,dir:string) => {
    observed.push(fs.readFileSync(path.join(dir,'app.js'),'utf8'));
    return {command,exitCode:0,durationMs:8,lines:['ok']};
  };
  Object.assign(server.orchestrator,{isolatedCommand:runner});
  objective={command,maxWaves:1,direction:'max',label:'points',id:'edit-v1',samples:1,files:['app.js'],
    measure:async ({revision})=>({revision,id:'edit-v1',samples:1,value:1,feedback:'ok'})};
  const stages=[0,0];
  reply=(sys,prompt,afterTool)=>{
    if (sys.includes('需求助手')) return reading(['入口',{kind:'diff',target:'app.js'}],['检查',{kind:'command',command}]);
    if (sys.includes('独立设计')) return {commands:[command]};
    if (sys.includes('执行工程师')) {
      const i=sys.includes('围绕主要瓶颈') ? 0 : 1;
      const n=stages[i]++;
      if (n>2) return '完成';
      const args=n===2 ? {command} : {path:'app.js',target:'n = '+n,replacement:'n = '+(n+1)};
      return {tool_calls:[{index:0,id:'step'+n,function:{name:n===2?'run_check':'edit_file',arguments:JSON.stringify(args)}}]};
    }
    if (sys.includes('独立盲审')) return {passed:true,score:85,blockers:[],
      checks:[{id:'C1',status:'passed',evidence:['E1']},{id:'C2',status:'passed',evidence:['E2']}]};
    return initial(sys,prompt,afterTool);
  };
  const draft=await send('修改 app.js 文件');
  const task=await send({itemId:draft.alignment!.itemId,optionId:'confirm'});
  expect(task.runtime?.state,task.delivery?.stop).toBe('Completed');
  expect(observed).not.toContain('const n = 1');
  expect(stages).toEqual([3,3]);
  expect(fs.readFileSync(path.join(workspace,'app.js'),'utf8')).toBe('const n = 2');
});

it.each([true,false])('detects repeated checks per revision, changed=%s',async changed=>{
  mode='compete';
  const initial=reply;
  const command='node --check app.js';
  const versions:number[]=[];
  const runner=async (command:string,dir:string)=>{
    const n=Number(fs.readFileSync(path.join(dir,'app.js'),'utf8').split(' = ')[1]);
    versions.push(n);
    return {command,exitCode:n===5?0:1,durationMs:8,lines:['diagnostic '+n]};
  };
  Object.assign(server.orchestrator,{isolatedCommand:runner});
  objective={command,maxWaves:1,direction:'max',label:'points',id:'retry-v1',samples:1,files:['app.js'],
    measure:async ({revision})=>({revision,id:'retry-v1',samples:1,value:1,feedback:'ok'})};
  const stages=[0,0];
  reply=(sys,prompt,afterTool)=>{
    if (sys.includes('需求助手')) return reading(['入口',{kind:'diff',target:'app.js'}],['检查',{kind:'command',command}]);
    if (sys.includes('独立设计')) return {commands:[command]};
    if (sys.includes('执行工程师')) {
      const i=sys.includes('围绕主要瓶颈')?0:1;
      const n=++stages[i];
      if(n>6)return '完成';
      if(!changed && n>1)return {tool_calls:[{index:0,id:'retest'+n,function:{
        name:'run_check',arguments:JSON.stringify({command})}}]};
      return {tool_calls:[{index:0,id:'write'+n,function:{name:'write_file',arguments:JSON.stringify({
        path:'app.js',content:'const n = '+n})}}]};
    }
    if (sys.includes('独立盲审')) return {passed:true,score:85,blockers:[],
      checks:[{id:'C1',status:'passed',evidence:['E1']},{id:'C2',status:'passed',evidence:['E2']}]};
    return initial(sys,prompt,afterTool);
  };
  const task=await start();
  expect(task.delivery?.published).toBe(changed);
  expect(stages).toEqual(changed?[5,5]:[3,3]);
  expect([...new Set(versions)]).toEqual(changed?[1,2,3,4,5]:[1]);
  if(changed)expect(fs.readFileSync(path.join(workspace,'app.js'),'utf8')).toBe('const n = 5');
});

it.each(['corrected','still invalid','rejected'] as const)(
  'requires a strict blind decision before promoting a measured entry (%s)', async outcome=>{
    mode='compete';
    const initial=reply;
    const command='node --check app.js';
    const check=vi.fn(async (command:string)=>({command,exitCode:0,durationMs:7,lines:['ok']}));
    Object.assign(server.orchestrator,{isolatedCommand:check});
    objective={id:'blind-v1',command,samples:2,files:['app.js'],label:'points',direction:'max',maxWaves:1,
      measure:async ({dir,revision})=>({id:'blind-v1',revision,samples:2,feedback:'ok',
        value:fs.readFileSync(path.join(dir,'app.js'),'utf8').endsWith('1')?2:1})};
    const result={passed:true,score:65,blockers:[],checks:[{id:'C1',status:'passed',evidence:['E1']},
      {id:'C2',status:'passed',evidence:['E2']}]};
    const prompts:string[]=[];
    reply=(sys,prompt,afterTool)=>{
      if(sys.includes('需求助手'))return reading(['入口',{kind:'diff',target:'app.js'}],['检查',{kind:'command',command}]);
      if(sys.includes('独立设计'))return {commands:[command]};
      if(sys.includes('独立盲审')){
        if(!prompt.includes('const n = 1'))return result;
        prompts.push(prompt);
        if(outcome==='rejected')return {...result,passed:false,blockers:['not satisfied']};
        if(outcome==='corrected'&&prompts.length===2)return result;
        return '\u0060\u0060\u0060json\n'+JSON.stringify(result)+'\n\u0060\u0060\u0060\nOutside commentary';
      }
      return initial(sys,prompt,afterTool);
    };
    const task=await start();
    expect(task.runtime?.state).toBe('Completed');
    expect(prompts).toHaveLength(outcome==='rejected'?1:2);
    if(prompts.length===2)expect(prompts[0]).toEqual(prompts[1]);
    expect(attempts).toBe(2);
    expect(task.delivery?.candidates[0].passed).toBe(outcome==='corrected');
    expect(fs.readFileSync(path.join(workspace,'app.js'),'utf8')).toBe(outcome==='corrected'?'const n = 1':'const n = 2');
  });

it('compares two measured routes under one fully pinned rig without a third model', async () => {
  mode='standard';
  const {db}=server;
  const [model]=db.getModels();
  db.saveModels([model]);
  const slots=createEmptyRig();
  for(const seat of Object.values(slots))Object.assign(seat,{modelId:model.id,locked:true});
  db.saveRigSlots(slots);
  const command='node --check app.js';
  Object.assign(server.orchestrator,{isolatedCommand:async (command:string,dir:string)=>({
    command,exitCode:0,durationMs:fs.readFileSync(path.join(dir,'app.js'),'utf8').endsWith('1')?18:75,lines:['checked']
  })});
  const base=reply;
  reply=(sys,prompt,afterTool)=>{
    if(sys.includes('需求助手'))return reading(['入口',{kind:'diff',target:'app.js'}],
      ['计时',{kind:'assertion',probe:{file:'app.js',kind:'performance',command,maxMs:200}}]);
    if(sys.includes('独立设计'))return {commands:[command]};
    if(sys.includes('独立盲审'))return {passed:true,score:++reviews===1?55:95,blockers:[],
      checks:[{id:'C1',status:'passed',evidence:['E1']},{id:'C2',status:'passed',evidence:['E2','E3']}]};
    return base(sys,prompt,afterTool);
  };
  const d=await send('创建 app.js 文件。请选择耗时最短的方案');
  const result=await send({itemId:d.alignment!.itemId,optionId:'confirm'});
  expect(result.delivery?.mode,JSON.stringify(result.runtime?.errors)).toBe('compete');
  expect(result.delivery?.published,result.delivery?.stop).toBe(true);
  expect(result.delivery?.candidates.map(c=>c.evidence.find(e=>e.measurement)?.measurement?.value)).toEqual([18,75]);
  expect(fs.readFileSync(path.join(workspace,'app.js'),'utf8')).toBe('const n = 1');
  expect(new Set(requests.map(r=>r.model))).toEqual(new Set([model.modelId]));
  expect(requests.filter(r=>r.sys.includes('独立盲审')).every(r=>!r.prompt.includes('PRIVATE_THOUGHT'))).toBe(true);
});
