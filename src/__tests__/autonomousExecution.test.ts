// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { documentedCases, parseModuleCases, runModuleCases } from '../../server/moduleChecks';
import { planCommands } from '../../server/planning';
import { nodeChecksFor } from '../../server/agentChecks';
import { FrankensteinDatabase } from '../../server/db';
import { SecretVault } from '../../server/keychain';
import { FrankensteinOrchestrator } from '../../server/orchestrator';
import { createEmptyRig, DEFAULT_RIG, DIRECT_FLASH_ID } from '../data/anatomicalSlots';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';
import { fileReading, reading } from './reading';
import { qualifies } from '../../server/evidence';
import { requirementIntegrityOk } from '../../server/requirementHistory';
import type { TaskRecord } from '../types/domain';

type Call = { name: string; args: Record<string, unknown>; wire?: string };
type ToolSchema = { name: string; parameters: { properties: Record<string, { enum?: string[] }> } };
type Query = {
  checks: string[];
  writes: Record<string, string[] | undefined>;
  model: string;
  messages: { role: string; content: string }[];
  tools: string[];
};
const write = (file: string, content: string): Call => ({
  name: 'write_file',
  args: { path: file, content },
});
const fixed = 'module.exports = n => Math.max(0, n);\n';
const testCode =
  "const assert = require('node:assert/strict'); const clamp=require('./clamp'); assert.equal(clamp(-3),0); assert.equal(clamp(5),5);";
const prompt = '按本地文档修复负数处理。';
let root: string, ws: string, db: FrankensteinDatabase, runtime: FrankensteinOrchestrator;
let server: http.Server;
let calls: Query[], commands: string[];
let respond: (q: Query) => Call[] | string;
let rejectRequest: ((q: Query) => boolean) | undefined;
function put(name: string, content: string) {
  const target = path.join(ws, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}
function seed(text = prompt, preferences?: TaskRecord['preferences']) {
  const model = db.getModels()[0];
  db.saveTask({
    ...structuredClone(INITIAL_TASKS[0]),
    id: 'local',
    workspacePath: ws,
    state: '新建',
    turnCount: 0,
    brief: { goal: text, scope: ws, acceptanceCriteria: [], openQuestions: [], confirmedDecisions: [] },
    budgetCny: 100,
    diffFiles: [],
    running: false,
    preferences,
    stream: [],
    ledger: [],
    spentCny: 0,
    coordinatorModelId: model.id,
  });
}
function run(text = prompt, preferences?: TaskRecord['preferences']) {
  seed(text, preferences);
  return runtime.runTaskTurn('local', text, { policy: 'turbo' });
}
beforeEach(async () => {
  vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'autonomous-'));
  ws = path.join(root, 'project');
  put('docs/guide.md', '负数返回零，正数不变。保留 CommonJS。补充 Node 内置测试。');
  put('clamp.js', 'module.exports = n => n;\n');
  calls = [];
  commands = [];
  rejectRequest = undefined;
  respond = (query) =>
    query.tools.includes('write_file')
      ? [write('clamp.js', fixed), write('clamp.test.js', testCode)]
      : JSON.stringify(fileReading('clamp.js', '修改负数处理'));
  server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const { model, messages, tools = [] } = JSON.parse(body);
      const schemas = tools.map((tool: { function: ToolSchema }) => tool.function) as ToolSchema[];
      const checks = schemas.find((t) => t.name === 'run_check')?.parameters.properties.command.enum ?? [];
      const q = {
        model,
        messages,
        checks,
        writes: Object.fromEntries(
          schemas
            .filter((t) => ['write_file', 'edit_file'].includes(t.name))
            .map((t) => [t.name, t.parameters.properties.path.enum]),
        ),
        tools: schemas.map((t) => t.name),
      };
      calls.push(q);
      if (rejectRequest?.(q)) {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify({error:{message:'billing'}}));
        return;
      }
      const reply = respond(q);
      const delta =
        typeof reply === 'string'
          ? { content: reply }
          : {
              tool_calls: reply.map(({ name, args, wire }, index) => ({
                id: 'tool-' + index,
                index,
                type: 'function',
                function: { name, arguments: wire ?? JSON.stringify(args) },
              })),
            };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: ' +
          JSON.stringify({
            model,
            choices: [{ delta }],
            usage: { prompt_tokens: 200, completion_tokens: 70 },
          }) +
          '\n\ndata: [DONE]\n\n',
      );
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  db = new FrankensteinDatabase(path.join(root, 'db'), ws);
  const vault = new SecretVault(db.dataDir);
  vault.setSecret('MOCK', 'test-only');
  db.saveProviders([
    {
      ...db.getProviders()[0],
      id: 'mock',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1',
      apiKeyRef: 'MOCK',
      status: 'connected',
    },
  ]);
  const models = INITIAL_MODELS.slice(0, 3).map((m) => ({ ...m, providerId: 'mock' }));
  db.saveModels(models);
  const slots = createEmptyRig();
  for (const slot of Object.values(slots)) slot.modelId = models[0].id;
  slots.throat.modelId = slots.left_arm.modelId = models[1].id;
  slots.torso.modelId = models[2].id;
  db.saveRigSlots(slots);
  runtime = new FrankensteinOrchestrator(db, vault, async (command, cwd) => {
    commands.push(command);
    const ok = fs.readFileSync(path.join(cwd, 'clamp.js'), 'utf8') === fixed;
    fs.writeFileSync(path.join(cwd, 'test-output.log'), 'disposable');
    return {
      command,
      exitCode: ok ? 0 : 1,
      durationMs: 1,
      lines: ok ? ['# tests 2', '# pass 2'] : ['AssertionError: expected zero for -3'],
    };
  });
});
afterEach(async () => {
  await runtime.stopAll();
  server.close();
  await once(server, 'close');
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

it('ships a bounded document-driven edit with one inference and real verification evidence', async () => {
  const task = (await run())!;
  expect(task.state, JSON.stringify(task.runtime?.errors)).toBe('已完成');
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls[0].messages)).toContain('负数返回零');
  expect(calls[0].writes).toEqual({
    edit_file: ['clamp.js', 'clamp.test.js'],
    write_file: ['clamp.js', 'clamp.test.js'],
  });
  expect(calls[0].messages[0].content).toContain('新增测试');
  expect(commands).toEqual(['node --test clamp.test.js', 'node --test clamp.test.js']);
  expect(task.delivery?.candidates[0].evidence.some((e) => e.label === '测试有效性' && e.ok)).toBe(true);
  expect(task.stream.filter((s) => s.kind === 'user')).toHaveLength(1);
  expect(task.stream.some((s) => s.interview)).toBe(false);
  expect(task.delivery?.published).toBe(true);
  expect(task.delivery?.candidates[0].reviewer).toBeUndefined();
  const spec = task.runtime!.requirement!;
  expect(requirementIntegrityOk(spec)).toBe(true);
  expect(qualifies(task.delivery!.candidates[0], spec.acceptance, spec.version)).toBe(true);
  expect(fs.existsSync(path.join(ws, 'test-output.log'))).toBe(false);
  expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe(fixed);
});

it('preserves existing tests even when the task asks to convert to lowercase', async () => {
  put('clamp.test.js', testCode);
  respond = () => [write('clamp.js', fixed)];
  const t = (await run('修复 clamp.js，让它转小写，跑现有测试。'))!;
  expect(t.runtime?.executionPath).toBe('solo');
  expect(t.delivery?.published).toBe(true);
  expect(
    t.runtime?.requirement?.acceptance[0].checks?.filter((k) => k.kind === 'diff').map((k) => k.target),
  ).toEqual(['clamp.js']);
});

it('repairs a failed implementation against the isolated result and never publishes the first attempt', async () => {
  put('clamp.test.js', testCode);
  let originalDuringRework = '';
  respond = () => {
    originalDuringRework = fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8');
    return [write('clamp.js', calls.length === 1 ? 'module.exports = n => -n;\n' : fixed)];
  };
  const t = (await run('修复 clamp.js 的负数处理，跑现有测试。'))!;
  expect(t.delivery?.published).toBe(true);
  expect(calls).toHaveLength(2);
  expect(JSON.stringify(calls[1].messages)).toContain('expected zero for -3');
  expect(originalDuringRework).toBe('module.exports = n => n;\n');
  expect(t.delivery?.candidates.map((c) => c.passed)).toEqual([false, true]);
  expect(commands).toEqual(['node --test clamp.test.js', 'node --test clamp.test.js']);
});

it('does not choose an unrelated file when the explicitly named file is missing', async () => {
  put('clamp.test.js', testCode);
  const t = (await run('修复 missing.js 的负数处理，跑现有测试。'))!;
  expect(t.runtime?.executionPath).toBe('team');
  expect(t.delivery?.published).toBeFalsy();
  expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe('module.exports = n => n;\n');
});

it('refuses an ambiguous edit and accepts a unique snippet while preserving Windows line endings', async () => {
  put('clamp.js', '// demo\r\n// demo\r\nmodule.exports = n => n;\r\n');
  put('clamp.test.js', testCode);
  const edit = (target: string, replacement: string): Call => ({
    name: 'edit_file',
    args: { path: 'clamp.js', target, replacement },
  });
  respond = () =>
    calls.length === 1
      ? [edit('demo', 'bad')]
      : [edit('// demo\nmodule.exports = n => n;', '// demo\n' + fixed.trim())];
  const t = (await run('修复 clamp.js 的负数处理。'))!;
  expect(JSON.stringify(calls[1]?.messages)).toContain('多处匹配');
  expect(
    t.stream
      .flatMap((s) => s.toolCalls ?? [])
      .filter((c) => c.label.includes('修改文件'))
      .map((c) => c.status)
      .slice(0, 2),
  ).toEqual(['error', 'done']);
  expect(t.diffFiles[0]?.hunks.some((h) => h.type === 'add' && h.line.includes('bad'))).toBe(false);
});

it.each([true, false])(
  'gives parallel owners isolated test feedback and retests after merge (planner supplied graph %s)',
  async (graph) => {
    put('mirror.js', 'module.exports = 0;\n');
    put('clamp.test.js', testCode);
    const mainFix = fixed;
    const otherFix = 'module.exports = 42;\n';
    const trace: string[] = [];
    runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command, cwd) => {
      const main = fs.readFileSync(path.join(cwd, 'clamp.js'), 'utf8');
      const other = fs.readFileSync(path.join(cwd, 'mirror.js'), 'utf8');
      trace.push([main === mainFix, other === otherFix].join('/'));
      fs.writeFileSync(path.join(cwd, 'junk.log'), 'should never leak');
      const ok = main === mainFix && other === otherFix;
      return {
        command,
        exitCode: ok ? 0 : 1,
        durationMs: 3,
        lines: [ok ? 'all modules passed' : 'other module not integrated'],
      };
    });
    respond = (q) => {
      const sys = q.messages[0].content;
      if (sys.includes('需求助手'))
        return JSON.stringify({
          ...reading(
            ['负数处理', { kind: 'diff', target: 'clamp.js' }],
            ['常量', { kind: 'diff', target: 'mirror.js' }],
            ['回归测试', { kind: 'command', command: 'node --test', exitCode: 0 }],
          ),
          routing: graph ? { mode: 'cooperate' } : {},
        });
      if (sys.includes('工作台的主控'))
        return JSON.stringify({
          message: '并行处理',
          continueTask: true,
          adjustmentRequested: false,
          assignments: [],
          executionMode: graph ? 'cooperate' : 'fast',
          verificationCommands: ['node --test'],
          nodes: !graph
            ? []
            : ['clamp', 'mirror'].map((name, index) => ({
                id: name,
                owner: index ? 'left_arm' : 'right_arm',
                input: name,
                output: name,
                dependencies: [],
                contract: name,
                files: [name + '.js'],
                acceptance: ['C' + (index + 1)],
                budgetCny: 5,
                timeoutMs: 10000,
                retries: 0,
              })),
        });
      if (sys.includes('独立决策审查员')) return JSON.stringify({ approved: true, issues: [] });
      if (sys.includes('独立设计验证')) return JSON.stringify({ cases: [] });
      if (sys.includes('执行工程师')) {
        if (q.messages.some((m) => m.role === 'tool')) return '已完成当前文件，等待合并。';
        return [
          sys.includes('"files":["mirror.js"]') ? write('mirror.js', otherFix) : write('clamp.js', mainFix),
          { name: 'run_check', args: { command: q.checks[0] } },
        ];
      }
      if (sys.includes('独立盲审'))
        return JSON.stringify({
          passed: true,
          score: 100,
          blockers: [],
          checks: ['C1', 'C2', 'C3'].map((id) => ({ id, status: 'passed', evidence: ['E1', 'E2', 'E3'] })),
        });
      return '完成';
    };
    const task = (await run('按本地文档协作修复 clamp.js 和 mirror.js，运行 node --test。'))!;
    expect(task.delivery?.published, JSON.stringify(task.runtime?.errors)).toBe(true);
    expect(task.stream.filter((s) => s.kind === 'user')).toHaveLength(1);
    expect(task.turnCount).toBe(1);
    expect(task.runtime?.executionPath).toBe('team');
    expect(task.runtime?.nodes.map((n) => n.status)).toEqual(['done', 'done']);
    expect(calls.filter((q) => q.messages[0].content.includes('独立决策审查员'))).toHaveLength(1);
    expect(
      calls
        .filter((q) => q.messages[0].content.includes('需求助手'))
        .every((q) => !q.messages.at(-1)?.content.includes('模型目录')),
    ).toBe(true);
    expect(task.runtime?.nodes.every((n) => n.acceptance.includes('C3'))).toBe(true);
    const authors = calls.filter((c) => c.tools.includes('write_file'));
    expect(new Set(authors.map((c) => c.model)).size).toBe(2);
    for (const q of authors) {
      expect(q.tools).toContain('run_check');
      expect(q.tools).not.toContain('run_command');
    }
    expect(
      authors.filter((c) => JSON.stringify(c.messages).includes('other module not integrated')),
    ).toHaveLength(2);
    const previews = task.runtime!.roleRequests!.filter((r) =>
      r.sources.some((s) => s.startsWith('tool/run_check/')),
    );
    expect(previews).toHaveLength(2);
    const sources = previews.flatMap((r) => r.sources.filter((s) => s.startsWith('tool/run_check/')));
    expect(sources.sort()).toEqual([
      expect.stringMatching(/^tool\/run_check\/node --test clamp\.test\.js\/error\/ledger-\d+$/),
      expect.stringMatching(/^tool\/run_check\/node --test\/error\/ledger-\d+$/),
    ]);
    expect(task.terminalOutput.command).toBe('node --test');
    expect(trace.slice(0, 2).sort()).toEqual(['false/true', 'true/false']);
    expect(trace[2]).toBe('true/true');
    expect(task.delivery?.candidates[0].reviewer).toBeTruthy();
    expect(fs.existsSync(path.join(ws, 'junk.log'))).toBe(false);
  },
);

it.each([
  '先别动文件，分析一下怎么修复 clamp.js。',
  '不修改 clamp.js，说明负数处理。',
  '解释如何修改 clamp.js？',
  'Do not edit clamp.js. Explain the fix.',
  '先确认方案再修改 clamp.js。',
  '修改 clamp.js，禁止执行命令。',
  '请修复 clamp.js，提交并推送。',
  '按不存在的 other.md 修复 clamp.js。',
])('keeps requirements that cannot be safely auto-dispatched pending: %s', async (text) => {
  put('clamp.test.js', testCode);
  respond = (q) =>
    q.tools.includes('read_file') && q.messages.length === 2
      ? [{ name: 'read_file', args: { path: 'clamp.js' } }]
      : JSON.stringify(fileReading('clamp.js', '修改负数处理'));
  const t = (await run(text))!;
  expect(t.runtime?.executionPath).toBe('team');
  expect(t.runtime?.state).toBe('AwaitingConfirmation');
  expect(calls.some((q) => q.tools.includes('write_file'))).toBe(false);
  expect(commands).toEqual([]);
  expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe('module.exports = n => n;\n');
});

it.each(['standard', 'cooperate', 'compete'] as const)(
  'honors manual %s mode even on a tiny project',
  async (mode) => {
    const t = (await run(prompt, { mode }))!;
    expect(t.runtime?.executionPath).toBe('team');
    expect(t.stream.some((s) => s.roleTitle === '提取需求')).toBe(true);
    expect(t.stream.some((s) => s.roleTitle === '独立核对')).toBe(true);
  },
);

it('does not accept an empty test run even if the runner exits zero', async () => {
  put('clamp.test.js', testCode);
  runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command) => ({
    command,
    exitCode: 0,
    lines: ['# tests 0', '# pass 0'],
    durationMs: 1,
  }));
  respond = () => [write('clamp.js', fixed)];
  const t = (await run('修复 clamp.js 并运行测试。'))!;
  expect(t.delivery?.published).toBeFalsy();
  expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe('module.exports = n => n;\n');
});

it('rejects new tests which pass against the buggy baseline and reports the gap', async () => {
  runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command) => ({
    command,
    exitCode: 0,
    lines: ['# tests 1', '# pass 1'],
    durationMs: 1,
  }));
  const t = (await run())!;
  expect(t.delivery?.published).toBeFalsy();
  expect(t.delivery?.candidates[0].evidence.some((e) => !e.ok && e.log.includes('旧实现'))).toBe(true);
  expect(fs.existsSync(path.join(ws, 'clamp.test.js'))).toBe(false);
});

it('creates a named new implementation with matching tests from an empty project', async () => {
  fs.rmSync(ws, { recursive: true });
  fs.mkdirSync(ws);
  runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command, cwd) => {
    const text = fs.readFileSync(path.join(cwd, 'clamp.js'), 'utf8');
    const ok = text === fixed;
    return { command, exitCode: ok ? 0 : 1, lines: ok ? ['# pass 1'] : [text], durationMs: 1 };
  });
  const task = (await run('新建 clamp.js，实现负数归零，正数不变，补充 Node 内置测试。'))!;
  expect(task.runtime?.executionPath).toBe('solo');
  expect(task.delivery?.published).toBe(true);
  expect(task.diffFiles.map((f) => f.path).sort()).toEqual(['clamp.js', 'clamp.test.js']);
});

it('protects unrelated fields of a JSON edit and checks the requested value without shell access', async () => {
  const json = '{"ui":{"theme":"light"},"locale":"zh-CN"}\n';
  put('settings.json', json);
  respond = () => [
    write('settings.json', calls.length === 1 ? '{"ui":{"theme":"dark"}}' : json.replace('light', 'dark')),
  ];
  const t = (await run('把 settings.json 的 ui.theme 改为 "dark"，其他字段保持不变。'))!;
  expect(t.runtime?.executionPath).toBe('solo');
  expect(t.delivery?.published).toBe(true);
  expect(t.delivery?.candidates.map((c) => c.passed)).toEqual([false, true]);
  expect(t.delivery?.candidates[1].evidence.some((e) => e.validator === 'data' && e.ok)).toBe(true);
  expect(commands).toEqual([]);
  expect(fs.readFileSync(path.join(ws, 'settings.json'), 'utf8')).toBe(json.replace('light', 'dark'));
});

it.runIf(process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1')(
  'replays a local button, fixes a measured failure, then verifies a fresh independent screen',
  async () => {
    const html = (label: string) =>
      '<!doctype html><style>body{background:#eff7ff}button{padding:18px;color:blue}</style>' +
      '<button id="save">Save</button><output id="notice">Ready</output><script>' +
      'document.querySelector("#save").onclick=()=>document.querySelector("#notice").textContent="' +
      label +
      '"</script>';
    put('index.html', html('Broken'));
    const page = {
      kind: 'interaction' as const,
      file: 'index.html',
      target: '#notice',
      click: '#save',
      width: 390,
      height: 844,
      beforeText: 'Ready',
      text: 'Saved',
    };
    const preview = { name: 'preview_page', args: { checkId: 'K2' } };
    let attempt = 0;
    respond = (q) => {
      const sys = q.messages[0].content;
      if (sys.includes('需求助手'))
        return JSON.stringify({
          ...reading([
            '保存按钮',
            { kind: 'diff', target: 'index.html' },
            { kind: 'assertion', probe: page },
          ]),
          constraints: { browser: 'permitted', commands: 'forbidden', network: 'forbidden' },
        });
      if (sys.includes('工作台的主控'))
        return JSON.stringify({
          message: '检查交互',
          continueTask: true,
          adjustmentRequested: false,
          assignments: [],
          executionMode: 'standard',
        });
      if (sys.includes('执行工程师')) {
        attempt++;
        if (attempt === 1) return [preview];
        if (attempt === 2) return [write('index.html', html('Saved')), preview];
        return '已试跑。';
      }
      if (sys.includes('独立盲审'))
        return JSON.stringify({
          passed: true,
          score: 100,
          blockers: [],
          checks: [{ id: 'C1', status: 'passed', evidence: ['E1', 'E2'] }],
        });
      return '完成';
    };
    const task = (await run(
      '修复 index.html 保存按钮，在本地浏览器点击 #save 后 #notice 应从 Ready 变成 Saved。',
    ))!;
    expect(task.delivery?.published, JSON.stringify(task.runtime?.errors)).toBe(true);
    const steps = calls.filter((c) => c.tools.includes('preview_page'));
    expect(steps.length).toBe(3);
    expect(steps[0].tools).not.toContain('run_check');
    expect(steps[0].tools).not.toContain('inspect_webpage');
    expect(steps[1].messages.some((m) => m.role === 'tool' && m.content.includes('"match":false'))).toBe(
      true,
    );
    expect(
      task.runtime!.roleRequests!.some((r) =>
        r.sources.some((s) => /^tool\/preview_page\/[^/]+\/error\/ledger-\d+$/.test(s)),
      ),
    ).toBe(true);
    expect(steps[2].messages.some((m) => m.role === 'tool' && m.content.includes('"match":true'))).toBe(true);
    expect(
      task.delivery?.candidates[0].evidence.find((e) => e.validator === 'interaction')?.observation?.changed,
    ).toBe(true);
    expect(fs.readdirSync(ws).filter((f) => f.endsWith('.png'))).toEqual([]);
    expect(commands).toEqual([]);
  },
  90000,
);

it.each([0, 1])(
  'runs an explicitly requested check exactly once without paid inference, exit %s',
  async (exitCode) => {
    runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command, cwd) => {
      commands.push(command);
      fs.writeFileSync(path.join(cwd, 'from-test.log'), 'discard this');
      return { command, exitCode, lines: ['# tests 1', exitCode ? '# pass 0' : '# pass 1'], durationMs: 2 };
    });
    const task = (await run('运行 node --test。'))!;
    expect(commands).toEqual(['node --test']);
    expect(calls).toHaveLength(0);
    expect(task.runtime?.executionPath).toBe('local');
    expect(task.terminalOutput.exitCode).toBe(exitCode);
    expect(task.runtime?.state === 'Completed').toBe(exitCode === 0);
    expect(task.diffFiles).toEqual([]);
    expect(fs.existsSync(path.join(ws, 'from-test.log'))).toBe(false);
  },
);

it('resolves a relevant guide by filename and a unique module named inside the guide', async () => {
  fs.renameSync(path.join(ws, 'docs/guide.md'), path.join(ws, 'docs/负数处理规则.md'));
  put('docs/负数处理规则.md', '使用 clamp.js。负数返回零，正数不变。补充 Node 内置测试。');
  put('docs/颜色配置.md', 'irrelevant');
  put('README.md', 'unrelated project readme');
  put('other.js', 'exports.other = 1;');
  const t = (await run(prompt))!;
  expect(t.runtime?.executionPath).toBe('solo');
  expect(t.delivery?.published).toBe(true);
  expect(JSON.stringify(calls[0].messages)).not.toContain('unrelated project readme');
  expect(t.diffFiles.map((f) => f.path)).not.toContain('other.js');
});

it('locates a unique deep guide beyond the shallow preview without sending the directory to a model', async () => {
  for (let i = 0; i < 125; i++) put('unrelated-' + i + '.js', 'void 0;');
  put(
    'handbook/changes/archive/active/负数处理.md',
    '修改 clamp.js。负数返回零，正数不变。补充 Node 内置测试。',
  );
  put('dist/负数处理.md', '生成物不能参与文档定位。');
  const task = (await run('按本地文件改一下负数处理。'))!;
  expect(task.runtime?.executionPath).toBe('solo');
  expect(task.delivery?.published).toBe(true);
  expect(calls).toHaveLength(1);
  const input = JSON.stringify(calls[0].messages);
  expect(input).toContain('负数返回零');
  expect(input).not.toMatch(/unrelated-|生成物不能参与文档定位/);
  expect(calls[0].writes).toEqual({
    edit_file: ['clamp.js', 'clamp.test.js'],
    write_file: ['clamp.js', 'clamp.test.js'],
  });
});

it('does not infer a single source from the preview when another one is nested more deeply', async () => {
  put('lib/components/views/shared/clamp.js', 'exports.value = 7;');
  respond = (q) =>
    q.tools.includes('write_file')
      ? [write('clamp.js', fixed), write('clamp.test.js', testCode)]
      : JSON.stringify({ ...fileReading('clamp.js', '修改负数处理'), question: '应修改哪个实现？' });
  const task = (await run())!;
  expect(task.runtime?.executionPath).not.toBe('solo');
  expect(task.runtime?.state).toBe('AwaitingConfirmation');
  expect(tasksWithWrites(task)).toBe(false);
});

it('can select a fully qualified module and its test beyond the directory preview', async () => {
  for (let n = 0; n < 85; n++) put('sibling' + n + '.js', 'void 0;');
  put('src/components/child/lib/component.js', 'exports.a=0;');
  put(
    'src/components/child/lib/component.test.js',
    'const assert=require("node:assert/strict");assert.equal(require("./component").a,1);',
  );
  runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command, cwd) => ({
    command,
    exitCode:
      fs.readFileSync(path.join(cwd, 'src/components/child/lib/component.js'), 'utf8') === 'exports.a=1;'
        ? 0
        : 1,
    lines: ['# tests 1', '# pass 1'],
    durationMs: 2,
  }));
  respond = () => [write('src/components/child/lib/component.js', 'exports.a=1;')];
  const t = (await run('把 src/components/child/lib/component.js 的 a 改为 1，跑现有测试。'))!;
  expect(t.runtime?.executionPath).toBe('solo');
  expect(t.delivery?.published).toBe(true);
  expect(t.diffFiles.map((f) => f.path)).toEqual(['src/components/child/lib/component.js']);
});

it('does not grant write access to tests that must remain unchanged', async () => {
  put('clamp.test.js', testCode);
  put('docs/guide.md', '负数改为零。不要写测试，保留原有测试。');
  respond = (q) =>
    q.tools.includes('write_file')
      ? [write('clamp.js', fixed), write('clamp.test.js', '// empty')]
      : JSON.stringify(fileReading('clamp.js', '修改负数'));
  const task = (await run(prompt))!;
  expect(
    task.runtime?.requirement?.acceptance
      .flatMap((c) => c.checks ?? [])
      .some((c) => c.kind === 'diff' && c.target === 'clamp.test.js'),
  ).not.toBe(true);
  expect(fs.readFileSync(path.join(ws, 'clamp.test.js'), 'utf8')).toBe(testCode);
});

it('does not fall back to a host command when the configured isolation image is invalid', async () => {
  vi.stubEnv('FRANKENSTEIN_VERIFY_IMAGE', 'invalid image name');
  runtime = new FrankensteinOrchestrator(db, runtime.vault);
  put('clamp.test.js', testCode);
  respond = () => [write('clamp.js', fixed)];
  const task = (await run('修复 clamp.js 的负数问题，跑现有测试。'))!;
  expect(task.delivery?.published).toBeFalsy();
  expect(task.terminalOutput.exitCode).toBe(126);
  expect(task.delivery?.candidates).toHaveLength(1);
});

it.runIf(process.env.FRANKENSTEIN_REAL_DOCKER === '1')(
  'executes the same command inside an offline Docker snapshot, without publishing its output',
  async () => {
    vi.stubEnv('FRANKENSTEIN_VERIFY_IMAGE', process.env.FRANKENSTEIN_TEST_IMAGE || 'node:22-alpine');
    runtime = new FrankensteinOrchestrator(db, runtime.vault);
    put(
      'clamp.test.js',
      testCode +
        'assert.equal(process.platform,"linux");assert.equal(process.cwd(),"/app");' +
        'require("node:fs").writeFileSync("artifact.log","temporary");',
    );
    respond = () => [write('clamp.js', fixed)];
    const task = (await run('修复 clamp.js 的负数问题，跑现有测试。'))!;
    expect(task.delivery?.published, JSON.stringify(task.terminalOutput)).toBe(true);
    expect(fs.existsSync(path.join(ws, 'artifact.log'))).toBe(false);
    expect(task.terminalOutput.exitCode).toBe(0);
  },
  60000,
);

it('does not treat a partly covered multi-file request as an approved implementation', async () => {
  put('mirror.js', 'module.exports=0;');
  respond = () => JSON.stringify(fileReading('clamp.js', '负数归零'));
  const task = (await run('协作修复 clamp.js 和 mirror.js。'))!;
  expect(task.runtime?.state).toBe('AwaitingConfirmation');
  expect(task.alignment?.confirmed).toBe(false);
  expect(calls.some((c) => c.tools.includes('write_file'))).toBe(false);
});

it('keeps a test file read-only when neither the prompt nor the reference asks for a test edit', async () => {
  put('clamp.test.js', testCode);
  put('docs/guide.md', '负数归零，正数不变。保留现有测试。');
  respond = () =>
    JSON.stringify(
      reading(
        ['实现', { kind: 'diff', target: 'clamp.js' }],
        ['重写测试', { kind: 'diff', target: 'clamp.test.js' }],
      ),
    );
  const task = (await run('按文档协作修复 clamp.js。'))!;
  expect(task.runtime?.state).toBe('AwaitingConfirmation');
  expect(task.alignment?.confirmed).toBe(false);
});

it('retains both original readings when a separate unresolved question requires confirmation', async () => {
  put('clamp.test.js', testCode);
  respond = () =>
    JSON.stringify({
      ...reading(
        ['实现', { kind: 'diff', target: 'clamp.js' }],
        ['clamp.test.js 保持不变', { kind: 'diff', target: 'clamp.test.js' }],
      ),
      question: '负数是多少？',
    });
  const task = (await run('协作修复 clamp.js。'))!;
  expect(task.runtime?.state).toBe('AwaitingConfirmation');
  expect(task.brief.acceptanceCriteria.map((c) => c.text)).toContain('clamp.test.js 保持不变');
  expect(task.runtime?.requirement).toBeUndefined();
});

it('runs the full explicit test command and excludes unrelated symbols from a bounded edit', async () => {
  put('clamp.test.js', testCode);
  put('unrelated.js', 'const UnrelatedBusinessLogic=42;');
  respond = () => [write('clamp.js', fixed)];
  const task = (await run('修复 clamp.js 的负数处理，运行 node --test。'))!;
  expect(task.runtime?.state).toBe('Completed');
  expect(commands).toEqual(['node --test']);
  expect(JSON.stringify(calls[0].messages)).not.toContain('UnrelatedBusinessLogic');
});

it('gives an executor a chance to complete an omitted test without rerunning a completed edit', async () => {
  respond = () =>
    calls.length === 1
      ? [write('clamp.js', fixed)]
      : calls.length === 2
        ? '已经改完了。'
        : [write('clamp.test.js', testCode)];
  const task = (await run())!;
  expect(task.delivery?.published).toBe(true);
  expect(task.delivery?.candidates).toHaveLength(1);
  expect(calls[2].messages.at(-1)?.content).toContain('clamp.test.js');
  expect(commands).toHaveLength(2);
});

it('breaks a loop of identical failed edits and does not publish partial work', async () => {
  respond = () => [
    { name: 'edit_file', args: { path: 'clamp.js', target: 'no such text', replacement: 'new' } },
  ];
  const task = (await run())!;
  expect(task.delivery?.published).toBeFalsy();
  expect(calls.length).toBeLessThanOrEqual(6);
  expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe('module.exports = n => n;\n');
});

it('does not count a generic process error as a regression assertion', async () => {
  runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command, cwd) => {
    const ok = fs.readFileSync(path.join(cwd, 'clamp.js'), 'utf8') === fixed;
    return {
      command,
      exitCode: ok ? 0 : 1,
      lines: ok ? ['# tests 1', '# pass 1'] : ['expected tool to be present'],
      durationMs: 2,
    };
  });
  const task = (await run())!;
  expect(task.delivery?.published).toBeFalsy();
  expect(task.delivery?.candidates[0].checks[0].met).toBe(false);
});

it('does not mistake an absent Windows path for a same-named file in the root', async () => {
  put('clamp.test.js', testCode);
  respond = () => JSON.stringify(fileReading('clamp.js', '负数归零'));
  const task = (await run('修复 missing\\clamp.js 中的负数处理。'))!;
  expect(task.runtime?.state).toBe('AwaitingConfirmation');
  expect(calls.some((c) => c.tools.includes('write_file'))).toBe(false);
});

function missingDirectChannel() {
  const [mock] = db.getProviders();
  const [model] = db.getModels();
  db.saveProviders([
    mock,
    {
      ...mock,
      id: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKeyRef: 'ENV://UNSET_TEST_DIRECT_CHANNEL',
    },
  ]);
  db.saveModels([
    ...db.getModels(),
    { ...model, id: DIRECT_FLASH_ID, providerId: 'deepseek', modelId: 'deepseek-flash' },
  ]);
  const slots = db.getRigSlots();
  slots.head.modelId = DIRECT_FLASH_ID;
  db.saveRigSlots(slots);
  db.saveSettings({ activePresetId: DEFAULT_RIG.id, mode: 'frankenstein', activePermissionTier: 'turbo' });
}

it('refuses to silently choose a different CLI coordinator if direct Flash is offline', async () => {
  const { spawn } = await import('node:child_process');
  missingDirectChannel();
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'bin/frankenstein.ts', 'run', prompt, '--workspace', ws],
    {
      env: {
        FRANKENSTEIN_DATA_DIR: db.dataDir,
        FRANKENSTEIN_DISABLE_KEYCHAIN: '1',
        HOME: root,
        PATH: process.env.PATH,
        TMPDIR: os.tmpdir(),
        NO_COLOR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 14000,
    },
  );
  let output = '';
  child.stderr.on('data', (chunk) => {
    output += chunk.toString();
  });
  const [code] = await once(child, 'close');
  expect(output).toContain('独立渠道');
  expect(code).toBe(1);
  expect(calls).toHaveLength(0);
  expect(db.getTasks()).toHaveLength(0);
}, 18000);

it('stops a saved direct coordinator with no connection before any other role can infer', async () => {
  missingDirectChannel();
  seed();
  db.saveTask({ ...db.getTask('local')!, coordinatorModelId: DIRECT_FLASH_ID });
  const task = await runtime.runTaskTurn('local', prompt, { policy: 'turbo' });
  expect(task?.runtime?.errors.at(-1)?.message).toContain('独立渠道');
  expect(calls).toHaveLength(0);
});

it.runIf(process.platform === 'darwin').each([0, 1])(
  'reports the real isolated test result and exit status in the CLI (%s)',
  async (expected) => {
    const { spawn } = await import('node:child_process');
    db.saveSettings({ mode: 'frankenstein', activePermissionTier: 'turbo' });
    put(
      'cli.test.js',
      `const test=require('node:test'), assert=require('node:assert/strict');
test('isolated-cli-check',()=>assert.equal(0,${expected}));`,
    );
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'bin/frankenstein.ts', 'run', '运行 node --test。', '--workspace', ws],
      {
        env: {
          FRANKENSTEIN_DATA_DIR: db.dataDir,
          FRANKENSTEIN_DISABLE_KEYCHAIN: '1',
          HOME: root,
          PATH: process.env.PATH,
          TMPDIR: os.tmpdir(),
          NO_COLOR: '1',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 14000,
      },
    );
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      output += chunk.toString();
    });
    const [code] = await once(child, 'close');
    expect(code, output).toBe(expected);
    expect(output).toContain('isolated-cli-check');
    expect(calls).toHaveLength(0);
    expect(fs.readdirSync(ws)).toEqual(['clamp.js', 'cli.test.js', 'docs']);
  },
  18000,
);

it.runIf(process.platform === 'darwin')(
  'diagnoses a failing unnamed unit in a multi-module project, then verifies the entire suite',
  async () => {
    runtime = new FrankensteinOrchestrator(db, runtime.vault);
    put(
      'clamp.test.js',
      `const {test}=require('node:test');
test('negative input regression',()=>{ ${testCode} });`,
    );
    put('lib/healthy.js', 'module.exports = n => n * 2;');
    put(
      'lib/healthy.test.js',
      `const {test}=require('node:test');
test('sibling',()=>require('node:assert/strict').equal(require('./healthy')(3),6));`,
    );
    respond = () => [write('clamp.js', fixed)];
    const task = (await run('跑一下 node --test，修复失败的测试对应的实现。'))!;
    expect(task.runtime?.executionPath).toBe('solo');
    expect(task.delivery?.published).toBe(true);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0].messages)).toContain('ERR_ASSERTION');
    expect(task.terminalOutput.command).toBe('node --test');
    expect(task.terminalOutput.lines.join('\n')).toContain('sibling');
    expect(task.diffFiles.map((f) => f.path)).toEqual(['clamp.js']);
  },
  15000,
);

it('never replaces an existing suite with an easier one while asked to add tests', async () => {
  put('clamp.test.js', testCode + '\n// preserved original test');
  const task = (await run())!;
  expect(task.delivery?.published).toBeFalsy();
  expect(fs.readFileSync(path.join(ws, 'clamp.test.js'), 'utf8')).toContain('preserved original test');
});

it.each([[false,false], [true,false], [true,true]])('rejects a conflicting split, requests one correction and uses both completed parents for integration (all pinned %s, module tool %s)', async (pinned,native) => {
  const primary = db.getModels()[0];
  if (pinned) {
    const slots = db.getRigSlots();
    for (const slot of Object.values(slots)) {
      slot.modelId = primary.id;
      slot.locked = true;
      slot.backupModelId = null;
    }
    db.saveRigSlots(slots);
  }
  put('fee.js', 'exports.fee = () => 0;');
  put('total.js', "const clamp=require('./clamp'), {fee}=require('./fee'); module.exports=n=>n;");
  put('order.test.js', "const assert=require('node:assert/strict'); assert.equal(require('./total')(-5),3);");
  const fee = 'exports.fee = () => 3;';
  const total = "const clamp=require('./clamp'), {fee}=require('./fee'); module.exports=n=>clamp(n)+fee();";
  const sources = ['clamp.js', 'fee.js', 'total.js'];
  let planCount = 0,
    hasBoth = false;
  const readAt = (dir: string, name: string) => fs.readFileSync(path.join(dir, name), 'utf8');
  runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command, cwd) => {
    const ok =
      readAt(cwd, 'clamp.js') === fixed && readAt(cwd, 'fee.js') === fee && readAt(cwd, 'total.js') === total;
    if (ok) hasBoth = true;
    return {
      command,
      exitCode: ok ? 0 : 1,
      durationMs: 3,
      lines: [ok ? '# pass 1' : 'awaiting other modules'],
    };
  });
  respond = (q) => {
    const sys = q.messages[0].content;
    if (sys.includes('需求助手'))
      return JSON.stringify(
        reading(
          ['非负', { kind: 'diff', target: 'clamp.js' }],
          ['附加费', { kind: 'diff', target: 'fee.js' }],
          ['总价合并', { kind: 'diff', target: 'total.js' }],
          ['验证', { kind: 'command', command: 'node --test', exitCode: 0 }],
        ),
      );
    if (sys.includes('工作台的主控')) {
      planCount++;
      if(native) {
        return [{name:'submit_module_plan',args:{
          executionBrief:'所有结果同步返回。',
          modules:sources.map((file,i)=>({file,contract:file,dependencies:i===2?sources.slice(0,2):
            planCount===1&&i===0?['total.js']:[]})),
        }}];
      }
      return JSON.stringify({
        message: '分阶段执行',
        continueTask: true,
        adjustmentRequested: false,
        assignments: [],
        executionMode: 'cooperate',
        verificationCommands: [{ command: 'node --test', exitCode: 0 }],
        nodes: sources.map((file, i) => ({
          id: 'n' + i,
          owner: i === 1 ? 'left_arm' : 'right_arm',
          input: file,
          output: file,
          contract: file,
          files: [planCount === 1 ? 'clamp.js' : file],
          acceptance: ['C' + (i + 1)],
          dependencies: i === 2 ? ['n0', 'n1'] : [],
          budgetCny: 1,
          timeoutMs: 10000,
          retries: 0,
        })),
      });
    }
    if (sys.includes('独立决策审查员')) return JSON.stringify({ approved: true, issues: [] });
    if (sys.includes('独立设计验证')) return JSON.stringify({ commands: [] });
    if (sys.includes('执行工程师')) {
      if (q.messages.some((m) => m.role === 'tool')) return '已完成';
      const i = sources.findIndex((f) => sys.includes('"files":["' + f + '"]'));
      return [
        write(sources[i], [fixed, fee, total][i]),
        { name: 'run_check', args: { command: 'node --test' } },
      ];
    }
    if (sys.includes('独立盲审'))
      return JSON.stringify({
        passed: true,
        score: 100,
        blockers: [],
        checks: ['C1', 'C2', 'C3', 'C4'].map((id) => ({
          id,
          status: 'passed',
          evidence: ['E1', 'E2', 'E3', 'E4'],
        })),
      });
    return '完成';
  };
  const task = (await run('协作修复 clamp.js、fee.js 和 total.js，运行 node --test。'))!;
  expect(planCount).toBe(2);
  const plans = calls.filter((c) => c.messages[0].content.includes('工作台的主控'));
  if(native)expect(plans[0].tools).toContain('submit_module_plan');
  expect(plans[1].messages.at(-1)?.content).toContain(native?'循环依赖':'文件范围冲突');
  expect(task.delivery?.published, JSON.stringify(task.runtime?.errors)).toBe(true);
  expect(hasBoth).toBe(true);
  if (pinned) {
    expect(calls.every(q => q.model === primary.modelId)).toBe(true);
    expect(task.runtime?.warnings.some(w=>w.includes('独立上下文'))).toBe(true);
    expect(calls.filter(q=>q.messages[0].content.includes('独立决策审查员'))).toHaveLength(1);
    const blind = calls.filter(q=>q.messages[0].content.includes('独立盲审模型'));
    expect(blind).toHaveLength(1);
    expect(blind[0].messages.some(m=>m.role==='tool'||m.role==='assistant')).toBe(false);
  }
  expect(task.runtime?.nodes.map((n) => n.dependencies)).toEqual([[], [], native?['module-1','module-2']:['n0','n1']]);
  expect(
    calls.filter((c) => c.tools.includes('write_file') && !c.messages.some((m) => m.role === 'tool')),
  ).toHaveLength(3);
  expect(task.stream.filter((s) => s.kind === 'user')).toHaveLength(1);
});

it('retains actionable assertion details in the middle of verbose logs for the repair attempt', async () => {
  put('clamp.test.js', testCode);
  runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command, cwd) => {
    const ok = fs.readFileSync(path.join(cwd, 'clamp.js'), 'utf8') === fixed;
    return {
      command,
      exitCode: ok ? 0 : 1,
      lines: ok
        ? ['# pass 1']
        : [
            'ok '.repeat(800),
            'not ok 7 - negative input',
            'AssertionError: unique-negative-failure-message',
            'ok '.repeat(800),
          ],
      durationMs: 2,
    };
  });
  respond = () => [write('clamp.js', calls.length === 1 ? 'module.exports=n=>5;' : fixed)];
  const task = (await run('修复 clamp.js，跑现有测试。'))!;
  expect(task.delivery?.published).toBe(true);
  expect(JSON.stringify(calls[1].messages)).toContain('unique-negative-failure-message');
});

it('keeps the same direct Flash mode across tool calls, restoring reasoning only for a new repair conversation', async () => {
  put('clamp.test.js', testCode);
  const provider = {
    ...db.getProviders()[0],
    id: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKeyRef: 'MOCK',
  };
  const model = {
    ...db.getModels()[0],
    id: 'deepseek:deepseek-flash',
    providerId: 'deepseek',
    modelId: 'deepseek-flash',
  };
  db.saveProviders([provider]);
  db.saveModels([model]);
  const slots = createEmptyRig();
  for (const slot of Object.values(slots)) slot.modelId = model.id;
  db.saveRigSlots(slots);
  const payloads: { thinking?: { type: string }; messages: { role: string }[] }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url, init) => {
      const body = JSON.parse(init.body);
      payloads.push(body);
      const call =
        payloads.length === 1
          ? { name: 'list_files', args: { path: '.' } }
          : write('clamp.js', payloads.length === 2 ? 'module.exports=n=>5;' : fixed);
      const delta = {
        tool_calls: [
          {
            id: 'tc' + payloads.length,
            index: 0,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          },
        ],
      };
      return new Response(
        'data: ' +
          JSON.stringify({
            model: model.modelId,
            choices: [{ delta }],
            usage: { prompt_tokens: 200, completion_tokens: 30 },
          }) +
          '\n\ndata: [DONE]\n\n',
      );
    }),
  );
  try {
    const task = (await run('修复 clamp.js，跑现有测试。'))!;
    expect(task.delivery?.published, JSON.stringify(task.runtime?.errors)).toBe(true);
    expect(payloads.map((p) => p.thinking?.type)).toEqual(['disabled', 'disabled', undefined]);
    expect(payloads[1].messages.some((m) => m.role === 'tool')).toBe(true);
    expect(payloads[2].messages.some((m) => m.role === 'tool')).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.runIf(process.platform === 'darwin').each([true, false])(
  'checks whether a fresh test really exercises its implementation (%s)',
  async (linked) => {
    runtime = new FrankensteinOrchestrator(db, runtime.vault);
    const implementation = 'exports.double = n => n * 2;\n';
    const body = linked ? "require('./math').double(2)" : '4';
    respond = () => [
      write('math.js', implementation),
      write('math.test.js', "const assert = require('node:assert/strict');assert.equal(" + body + ',4);'),
    ];
    const t = (await run('新建 math.js 实现 double(n)，补充 Node 内置测试。'))!;
    expect(t.delivery?.published === true).toBe(linked);
    expect(fs.existsSync(path.join(ws, 'math.js'))).toBe(linked);
    expect(fs.existsSync(path.join(ws, 'math.test.js'))).toBe(linked);
  },
  15000,
);

it('matches one quoted edit to a Chinese text path and checks all other characters, including CRLF', async () => {
  const file = 'docs/启动说明.md';
  const original = '# 操作手册\r\n\r\n按“开始”按钮。\r\n';
  put(file, original);
  respond = () => [write(file, calls.length === 1 ? '按“启动”按钮。' : original.replace('开始', '启动'))];
  const t = (await run('把 docs/启动说明.md 中的「开始」改成「启动」。'))!;
  expect(t.runtime?.executionPath).toBe('solo');
  expect(t.delivery?.candidates.map((c) => c.passed)).toEqual([false, true]);
  expect(fs.readFileSync(path.join(ws, file), 'utf8')).toBe(original.replace('开始', '启动'));
  expect(commands).toEqual([]);
});

it('will not auto-apply an ambiguous quoted replacement or let a second reading promote it', async () => {
  put('notes.md', 'first first');
  respond = () => JSON.stringify(fileReading('notes.md', '调整'));
  const t = (await run('把 notes.md 中的「first」改成「second」。'))!;
  expect(t.runtime?.state).toBe('AwaitingConfirmation');
  expect(fs.readFileSync(path.join(ws, 'notes.md'), 'utf8')).toBe('first first');
});

it('preserves the executor’s own verified preferences without including a sibling’s private notes', async () => {
  db.knowledge.edit(
    ws,
    { action: 'save', role: 'right_arm', text: 'SINGLE_RIGHT_PREFERENCE' },
    runtime.vault,
  );
  db.knowledge.edit(ws, { action: 'save', role: 'left_arm', text: 'SIBLING_ONLY_PREFERENCE' }, runtime.vault);
  const t = (await run())!;
  expect(t.runtime?.executionPath).toBe('solo');
  expect(t.delivery?.published).toBe(true);
  expect(JSON.stringify(calls[0].messages)).toContain('SINGLE_RIGHT_PREFERENCE');
  expect(JSON.stringify(calls[0].messages)).not.toContain('SIBLING_ONLY_PREFERENCE');
});

it.each([
  '用指定模型修复 clamp.js。',
  '按说明把 clamp.js 修好，但先不要实际写入。',
  '只提供修改 clamp.js 的示例代码。',
])('does not silently ignore routing instructions or a request for examples: %s', async (text) => {
  put('clamp.test.js', testCode);
  respond = () => JSON.stringify(fileReading('clamp.js', '负数归零'));
  const t = (await run(text))!;
  expect(t.runtime?.state).toBe('AwaitingConfirmation');
  expect(calls.some((q) => q.tools.includes('write_file'))).toBe(false);
});

it('reads the local rules when asked to use local files without an extension', async () => {
  fs.renameSync(path.join(ws, 'docs/guide.md'), path.join(ws, '规则.md'));
  put('规则.md', '只在负数时返回零，保留原有测试。');
  put('clamp.test.js', testCode);
  respond = () => [write('clamp.js', fixed)];
  const task = (await run('按本地文件改一下负数处理。'))!;
  expect(task.delivery?.published).toBe(true);
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls[0].messages)).toContain('只在负数时返回零');
  expect(task.runtime!.roleRequests![0].sources).toContain('tool/read_file/规则.md');
});

it('does not substitute the only source file for an explicitly named test', async () => {
  put('clamp.test.js', testCode);
  respond = () => JSON.stringify(fileReading('clamp.test.js', '修改断言'));
  const task = (await run('修改 clamp.test.js 的断言。'))!;
  expect(task.runtime?.state).toBe('AwaitingConfirmation');
  expect(task.runtime?.requirement).toBeUndefined();
  expect(calls.every((q) => !q.tools.includes('write_file'))).toBe(true);
  expect(commands).toEqual([]);
});

it.each([
  ['运行 node --test。', 'AGENTS.md', '禁止运行项目命令。'],
  ['运行 node --test。', 'lib/deep/module/spec/AGENTS.md', '禁止运行项目命令。'],
  ['运行 node --test lib/more.test.js。', 'lib/AGENTS.md', 'Never run tests here.'],
  ['跑一下 node --test，修复失败的测试对应的实现。', 'AGENTS.md', '不要运行测试。'],
  ['把 lib/options.json 的 count 改为 5。', 'lib/AGENTS.md', '禁止修改任何文件。'],
  ['把 docs/guide.md 中的「负数」改成「负值」。', 'docs/AGENTS.md', 'Do not edit this directory.'],
  ['修改 clamp.js 的负数处理。', 'AGENTS.md', '禁止运行命令。'],
])('loads applicable project restrictions before dispatching %s', async (text, file, policy) => {
  put('clamp.test.js', testCode);
  put('lib/options.json', '{"count":3}');
  put('lib/more.test.js', '');
  put(file, policy);
  respond = (q) =>
    q.tools.includes('read_file') && q.messages.length === 2
      ? [{ name: 'read_file', args: { path: 'clamp.js' } }]
      : JSON.stringify(
          reading(
            ['改动', { kind: 'diff', target: 'clamp.js' }],
            ['命令', { kind: 'command', command: 'node --test', exitCode: 0 }],
          ),
        );
  const task = (await run(text))!;
  expect(task.runtime?.state).toBe('AwaitingConfirmation');
  expect(calls.every((q) => !q.tools.includes('write_file'))).toBe(true);
  expect(commands).toEqual([]);
  expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe('module.exports = n => n;\n');
});

it('keeps independent later turns fast while preserving version lineage and context for follow-ups', async () => {
  const first = (await run())!;
  const next = (await runtime.runTaskTurn('local', '运行 node --test。', { policy: 'turbo' }))!;
  expect(next.runtime?.executionPath).toBe('local');
  expect(next.runtime?.basedOnVersion).toBe(first.runtime?.requirementVersion);
  expect(next.runtime?.state).toBe('Completed');
  expect(calls).toHaveLength(1);
  put('settings.json', '{"count":1}');
  respond = () => [write('settings.json', '{"count":2}')];
  const last = (await runtime.runTaskTurn('local', '把 settings.json 的 count 改为 2。', {
    policy: 'turbo',
  }))!;
  expect(last.runtime?.state).toBe('Completed');
  expect(last.runtime?.executionPath).toBe('solo');
  expect(calls).toHaveLength(2);
  respond = () => JSON.stringify(fileReading('clamp.js', '根据上一轮调整'));
  const continuation = (await runtime.runTaskTurn('local', '继续按之前的要求修改 clamp.js。', {
    policy: 'turbo',
  }))!;
  expect(continuation.runtime?.executionPath).toBe('team');
  expect(continuation.runtime?.state).toBe('AwaitingConfirmation');
});

it('keeps disagreeing write sets visible instead of approving their union', async () => {
  put('other.js', 'module.exports=0;');
  respond = (q) => {
    if (q.tools.includes('list_files') && q.messages.length === 2)
      return ['clamp.js', 'other.js'].map((path) => ({ name: 'read_file', args: { path } }));
    return q.tools.length
      ? '定位完成'
      : JSON.stringify(
          fileReading(q.model === db.getModels()[0].modelId ? 'clamp.js' : 'other.js', '修复计算'),
        );
  };
  const task = (await run('协作修复项目里的计算。'))!;
  expect(task.runtime?.state).toBe('AwaitingConfirmation');
  expect(task.alignment?.confirmed).toBe(false);
  expect(task.stream.find((s) => s.id === task.alignment?.itemId)?.interview).toBeTruthy();
  const files = task.brief.acceptanceCriteria.flatMap(
    (c) => c.checks?.flatMap((k) => (k.kind === 'diff' ? [k.target] : [])) ?? [],
  );
  expect(files.sort()).toEqual(['clamp.js', 'other.js']);
  expect(calls.some((c) => c.tools.includes('write_file'))).toBe(false);
});

it('stops on a pinned planner that cannot independently review the coordinator', async () => {
  put('other.js', 'module.exports=0;');
  const slots = db.getRigSlots();
  slots.chest.locked = true;
  slots.chest.modelId = slots.head.modelId;
  db.saveRigSlots(slots);
  respond = (q) => {
    if (q.messages[0].content.includes('需求助手'))
      return JSON.stringify(
        reading(
          ['负数', { kind: 'diff', target: 'clamp.js' }],
          ['其他', { kind: 'diff', target: 'other.js' }],
        ),
      );
    if (q.messages[0].content.includes('工作台的主控'))
      return JSON.stringify({
        message: '双路',
        continueTask: true,
        adjustmentRequested: false,
        assignments: [],
        executionMode: 'cooperate',
        nodes: [],
      });
    return JSON.stringify({ approved: true, issues: [] });
  };
  const task = (await run('协作修复 clamp.js 和 other.js。'))!;
  expect(task.delivery?.published).toBeFalsy();
  expect(
    calls.some((q) => q.messages[0].content.includes('独立决策审查员') || q.tools.includes('write_file')),
  ).toBe(false);
  expect(JSON.stringify(task.runtime?.errors)).toMatch(/锁定|独立/);
});

it('resumes after the first tool write without billing its inference or publishing twice', async () => {
  const { spawn } = await import('node:child_process');
  seed();
  db.saveSettings({ mode: 'frankenstein', activePermissionTier: 'turbo' });
  respond = () => (calls.length === 1 ? [write('clamp.js', fixed)] : [write('clamp.test.js', testCode)]);
  const script = [
    "import { FrankensteinDatabase } from './server/db.ts'",
    "import { SecretVault } from './server/keychain.ts'",
    "import { FrankensteinOrchestrator } from './server/orchestrator.ts'",
    'const db=new FrankensteinDatabase(' + JSON.stringify(db.dataDir) + ')',
    'const runtime=new FrankensteinOrchestrator(db,new SecretVault(db.dataDir))',
    "runtime.events.on('sse', e=>{if(e.type==='task_updated'&&e.payload.ledger.some(row=>row.type==='tool'&&row.detail.startsWith('write_file')))process.exit(87)})",
    "const t=await runtime.runTaskTurn('local'," + JSON.stringify(prompt) + ')',
    'console.error(JSON.stringify(t?.runtime?.errors))',
    'process.exit(1)',
  ].join('\n');
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    timeout: 15000,
    env: {
      PATH: process.env.PATH,
      TMPDIR: root,
      TEMP: root,
      TMP: root,
      HOME: root,
      FRANKENSTEIN_DISABLE_KEYCHAIN: '1',
    },
  });
  let log = '';
  child.stderr.on('data', (data) => {
    log += data;
  });
  const [code] = await once(child, 'close');
  expect(code, log).toBe(87);
  db.runs.interruptAbandoned();
  const paused = db.getTask('local')!;
  expect(paused.runtime!.state).toBe('Paused');
  expect(paused.runtime!.recovery?.unresolved).toEqual([]);
  expect(calls).toHaveLength(1);
  expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe('module.exports = n => n;\n');
  const recovery = { runId: paused.runtime!.runId, seq: paused.runtime!.seq, turnCount: paused.turnCount };
  let error = '';
  const resumed = await runtime.runTaskTurn('local', '', {
    recovery,
    confirm: (why) => {
      error = why ?? '';
    },
  });
  expect(resumed?.runtime?.state, error + JSON.stringify(resumed?.runtime?.errors)).toBe('Completed');
  expect(calls).toHaveLength(2);
  expect(calls[1].messages.some((m) => m.role === 'tool')).toBe(true);
  expect(resumed?.ledger.filter((row) => row.type === 'usage')).toHaveLength(2);
  expect(
    resumed?.ledger.filter((row) => row.type === 'tool' && row.detail.startsWith('write_file')),
  ).toHaveLength(2);
  expect(resumed?.stream.filter((m) => m.kind === 'user')).toHaveLength(1);
  expect(resumed?.turnCount).toBe(1);
  expect(resumed?.delivery?.published).toBe(true);
  expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe(fixed);
  expect(fs.readFileSync(path.join(ws, 'clamp.test.js'), 'utf8')).toBe(testCode);
  expect(await runtime.runTaskTurn('local', '', { recovery })).toBeNull();
  expect(calls).toHaveLength(2);
}, 20000);

it('discards an outdated solo candidate when the user edits the original during execution', async () => {
  const userEdit = '// concurrent edit\nmodule.exports = n => n;\n';
  respond = () => {
    put('clamp.js', userEdit);
    return [write('clamp.js', fixed), write('clamp.test.js', testCode)];
  };
  const t = (await run())!;
  expect(t.runtime?.state).not.toBe('Completed');
  expect(t.delivery?.published).toBeFalsy();
  expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe(userEdit);
  expect(fs.existsSync(path.join(ws, 'clamp.test.js'))).toBe(false);
});

it('gives each independent worker only the relevant test while retaining checks explicitly scoped by the user', () => {
  const refs = ['lib/a.test.js', 'lib/b.test.js', 'x.py', 'tests/test_x.py'];
  expect(nodeChecksFor(['node --test'], ['lib/a.js'], refs)).toEqual(['node --test lib/a.test.js']);
  expect(nodeChecksFor(['node --test lib/b.test.js'], ['lib/a.js'], refs)).toEqual([
    'node --test lib/b.test.js',
  ]);
  expect(nodeChecksFor(['node --test'], ['lib/a.js', 'lib/c.js'], refs)).toEqual(['node --test']);
  expect(nodeChecksFor(['python3 -m unittest'], ['x.py'], refs)).toEqual([
    'python3 -m unittest tests/test_x.py',
  ]);
});

it('accepts only bounded data examples of approved public module exports', () => {
  const sample = { file: 'lib/fn.js', fn: 'inc', args: [1], equals: 2 };
  const files = ['lib/fn.js'];
  expect(parseModuleCases([sample], files)).toEqual([sample]);
  for (const row of [
    { file: '../lib/fn.js' },
    { file: 'lib/other.js' },
    { fn: '__proto__' },
    { fn: 'constructor' },
    { args: '1' },
    { throws: 'RangeError' },
    { command: 'echo test' },
    { args: ['a'.repeat(14000)] },
  ]) {
    expect(parseModuleCases([sample, { ...sample, ...row }], files)).toBeUndefined();
  }
  expect(parseModuleCases(Array(100).fill(sample), files)).toBeUndefined();
});

it('takes only distinct literal examples from the full numbered guide', () => {
  const parse = (examples: string[]) =>
    documentedCases(
      'clamp.js',
      ['文件 guide.md', ...examples.map((line, i) => i + 1 + ': ' + line)].join('\n'),
    );
  const valid = ['clamp(-1) => 0', 'clamp(2) → 2', 'clamp(null) => throws RangeError'];
  expect(parse(valid)).toEqual([
    { file: 'clamp.js', fn: 'clamp', args: [-1], equals: 0 },
    { file: 'clamp.js', fn: 'clamp', args: [2], equals: 2 },
    { file: 'clamp.js', fn: 'clamp', args: [null], throws: 'RangeError' },
  ]);
  expect(parse([valid[0], valid[0]])).toBeUndefined();
  for (const bad of [
    'clamp(2) => 5',
    'clamp(input) => 1',
    'clamp(0) => getValue()',
    'clamp(1e400) => 2',
    'clamp(4) => throws Anything',
    'clamp(1) => 9; alter()',
    'other(2) => 2',
  ])
    expect(parse([...valid, bad])).toBeUndefined();
});

it.runIf(process.platform === 'darwin')(
  'uses documented examples on both revisions without adding a test to the project',
  async () => {
    runtime = new FrankensteinOrchestrator(db, runtime.vault);
    put('clamp.js', 'exports.clamp=n=>n;');
    put('docs/guide.md', '修改 clamp.js。负数返回零，保留正数。\nclamp(-7) => 0\nclamp(5) => 5');
    respond = (q) =>
      q.tools.includes('write_file')
        ? [write('clamp.js', 'exports.clamp=n=>Math.max(0,n);')]
        : JSON.stringify(fileReading('clamp.js', '负数归零'));
    const t = (await run())!;
    expect(t.runtime?.executionPath).toBe('solo');
    expect(t.delivery?.published, JSON.stringify(t.runtime?.errors)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].writes.edit_file).toEqual(['clamp.js']);
    const evidence = t.delivery!.candidates[0].evidence;
    expect(evidence.some((e) => e.ok && e.kind === 'command' && e.label.includes('文档示例'))).toBe(true);
    expect(evidence.some((e) => e.ok && e.log.includes('旧实现触发断言'))).toBe(true);
    expect(fs.readdirSync(ws).sort()).toEqual(['clamp.js', 'docs']);
    expect(t.diffFiles.map((f) => f.path)).toEqual(['clamp.js']);
  },
  15_000,
);

it.runIf(process.platform === 'darwin')(
  'repairs a failing example using the same temporary checks on the next attempt',
  async () => {
    runtime = new FrankensteinOrchestrator(db, runtime.vault);
    put('docs/guide.md', '修改 clamp.js。负数返回零，正数不变。\ndefault(-7) => 0\ndefault(5) => 5');
    respond = () => [write('clamp.js', calls.length === 1 ? 'module.exports=n=>0;' : fixed)];
    const t = (await run())!;
    expect(t.delivery?.published).toBe(true);
    expect(t.delivery?.candidates).toHaveLength(2);
    const commands = t.delivery!.candidates.map((c) => c.evidence.find((e) => e.kind === 'command'));
    expect(commands.map((e) => e?.ok)).toEqual([false, true]);
    expect(commands[0]?.command).toBe(commands[1]?.command);
    expect(calls).toHaveLength(2);
    expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe(fixed);
  },
  15_000,
);

it.runIf(process.platform === 'darwin')(
  'rejects a change if the guide examples also pass against the old implementation',
  async () => {
    runtime = new FrankensteinOrchestrator(db, runtime.vault);
    put('docs/guide.md', '修改 clamp.js。负数返回零。\ndefault(1) => 1\ndefault(5) => 5');
    respond = (q) =>
      q.tools.includes('write_file')
        ? [write('clamp.js', 'module.exports=n=>n<0?42:n;')]
        : JSON.stringify(fileReading('clamp.js', '负数归零'));
    const t = (await run())!;
    expect(t.runtime?.executionPath).toBe('solo');
    expect(t.delivery?.published).toBe(false);
    expect(t.delivery?.candidates[0].evidence.some((e) => !e.ok && e.log.includes('旧实现'))).toBe(true);
    expect(t.delivery?.stop).toContain('示例');
    expect(calls).toHaveLength(1);
    expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe('module.exports = n => n;\n');
  },
  15_000,
);

it.runIf(process.platform === 'darwin')(
  'rejects wrong public behavior passing the original suite with independent examples on a fresh copy',
  async () => {
    const { Snapshots } = await import('../../server/snapshots');
    const args = ['a ` " \\ $literal'];
    put('clamp.js', fixed);
    put(
      'lib/sample.mjs',
      'export const echo=async x=>x; export const invalid=()=>{throw new RangeError("invalid")};',
    );
    const pool = new Snapshots(ws);
    const ctx = {
      workspacePath: ws,
      mode: 'frankenstein' as const,
      activeTier: 'turbo' as const,
      vault: runtime.vault,
      rules: [],
      roleTitle: 'test',
      modelName: 'test',
      taskApprovedResources: new Set<string>(),
      signal: new AbortController().signal,
      requestPermission: async () => false,
      touchedFiles: new Set<string>(),
    };
    const rows = [
      { file: 'clamp.js', fn: 'default', args: [-1], equals: 0 },
      { file: 'lib/sample.mjs', fn: 'echo', args, equals: args[0] },
      { file: 'lib/sample.mjs', fn: 'invalid', args: [], throws: 'RangeError' },
    ];
    try {
      const dir = pool.fork();
      const result = await runModuleCases(rows, pool, dir, ctx);
      expect(result.ok, result.log).toBe(true);
      expect(result.log).toContain('3');
      fs.writeFileSync(path.join(dir, 'clamp.js'), 'module.exports = n => n;');
      const failed = await runModuleCases(rows, pool, dir, ctx);
      expect(failed.ok).toBe(false);
      expect(failed.log).toContain('clamp.js');
      fs.writeFileSync(path.join(dir, 'clamp.js'), 'process.exit(0);');
      const incomplete = await runModuleCases(rows, pool, dir, ctx);
      expect(incomplete.ok).toBe(false);
      const denied = await runModuleCases(rows, pool, dir, { ...ctx, activeTier: 'review' });
      expect(denied.blocked).toBe(true);
      expect(fs.readdirSync(dir).sort()).toEqual(['clamp.js', 'docs', 'lib']);
    } finally {
      pool.close();
    }
  },
  15000,
);

it.runIf(process.platform === 'darwin')(
  'repairs a hidden edge case without repeating the passing sibling or changing user tests',
  async () => {
    runtime = new FrankensteinOrchestrator(db, runtime.vault);
    put('docs/guide.md', 'clamp.js 默认导出，负数归零，非负数原样返回。mirror.js 默认导出，返回原始输入。');
    put('clamp.test.js', "require('node:assert/strict').equal(require('./clamp')(-5),0);\n");
    put('mirror.js', 'module.exports = n=>0;');
    put('mirror.test.js', "require('node:assert/strict').equal(require('./mirror')(6),6);\n");
    const assigned: string[] = [];
    let duringRepair = '';
    respond = (q) => {
      const sys = q.messages[0].content;
      if (sys.includes('需求助手'))
        return JSON.stringify(
          reading(
            ['非负', { kind: 'diff', target: 'clamp.js' }],
            ['返回原值', { kind: 'diff', target: 'mirror.js' }],
            ['验证', { kind: 'command', command: 'node --test', exitCode: 0 }],
          ),
        );
      if (sys.includes('工作台的主控'))
        return JSON.stringify({
          message: '双路',
          continueTask: true,
          adjustmentRequested: false,
          assignments: [],
          executionMode: 'cooperate',
          nodes: [],
          verificationCommands: ['node --test'],
        });
      if (sys.includes('独立决策审查员')) return JSON.stringify({ approved: true, issues: [] });
      if (sys.includes('独立设计验证'))
        return JSON.stringify({ cases: [{ file: 'clamp.js', fn: 'default', args: [7], equals: 7 }] });
      if (sys.includes('执行工程师')) {
        if (q.messages.some((m) => m.role === 'tool')) return '完成。';
        const file = sys.includes('"files":["mirror.js"]') ? 'mirror.js' : 'clamp.js';
        assigned.push(file);
        const again = assigned.length > 2;
        if (again) duringRepair = fs.readFileSync(path.join(ws, 'mirror.js'), 'utf8');
        const content =
          file === 'mirror.js' ? 'module.exports = x=>x;' : again ? fixed : 'module.exports = n => 0;';
        return [write(file, content), { name: 'run_check', args: { command: q.checks[0] } }];
      }
      if (sys.includes('独立盲审'))
        return JSON.stringify({
          passed: true,
          score: 100,
          blockers: [],
          checks: ['C1', 'C2', 'C3'].map((id) => ({ id, status: 'passed', evidence: ['E1', 'E2', 'E3'] })),
        });
      if (sys.includes('重排修复')) return JSON.stringify({ instruction: '修复正数', commands: [] });
      return JSON.stringify({ resolved: true, blockers: [] });
    };
    const t = (await run('按文档协作修复 clamp.js 和 mirror.js，运行 node --test。'))!;
    expect(t.delivery?.candidates[0].evidence.some((e) => e.label.includes('独立模块验证') && !e.ok)).toBe(
      true,
    );
    expect(assigned.filter((f) => f === 'mirror.js')).toHaveLength(1);
    expect(
      assigned.filter((f) => f === 'clamp.js'),
      JSON.stringify([
        t.delivery?.stop,
        t.runtime?.errors,
        t.delivery?.candidates.map((c) => [
          c.failureCause,
          c.blockers,
          c.retryable,
          c.checks.map((k) => k.status),
        ]),
      ]),
    ).toHaveLength(2);
    expect(duringRepair).toBe('module.exports = n=>0;');
    expect(t.delivery?.published, JSON.stringify(t.runtime?.errors)).toBe(true);
    expect(t.delivery?.candidates.map((c) => c.passed)).toEqual([false, true]);
    expect(t.delivery?.candidates[1].evidence.some((e) => e.label.includes('独立模块验证') && e.ok)).toBe(
      true,
    );
    expect(fs.readFileSync(path.join(ws, 'clamp.js'), 'utf8')).toBe(fixed);
    expect(t.diffFiles.map((f) => f.path).sort()).toEqual(['clamp.js', 'mirror.js']);
    expect(fs.readdirSync(ws).some((f) => f.includes('frank-examples'))).toBe(false);
  },
  25000,
);

it.each([
  '按本地文档修复 lib/page.js 和 lib/tags.js，运行 node --test。',
  '按本地文档修复所有模块，运行 node --test。',
])(
  'binds both readings to the original rules and corrects the actual dependency graph for %s',
  async (request) => {
    put('lib/page.js', 'exports.page = (items,n,size)=>items.slice(n*size,n*size+size);');
    put('lib/tags.js', 'exports.tags = list=>list;');
    put(
      'docs/guide.md',
      '保持现有测试，输入不可修改。\nlib/page.js 页码从 1 开始，越界返回空数组。\nlib/tags.js 过滤标签并保留首次出现。',
    );
    put('lib/page.test.js', '// existing');
    put('lib/tags.test.js', '// existing');
    runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command, cwd) => {
      commands.push(command);
      const failure =
        command === 'node --test lib/page.test.js' &&
        fs.readFileSync(path.join(cwd, 'lib/page.js'), 'utf8') === 'exports.page=()=>[];';
      return {
        command,
        exitCode: failure ? 1 : 0,
        durationMs: 1,
        lines: failure ? ['AssertionError: first page missing'] : ['# pass 2'],
      };
    });
    let initialReview = '',
      secondReview = '';
    const out = ['exports.page = (a,n,s)=>a.slice((n-1)*s,n*s);', 'exports.tags = a=>[...new Set(a)];'];
    respond = (q) => {
      const sys = q.messages[0].content;
      const input = q.messages.at(-1)!.content;
      if (sys.includes('需求助手')) {
        const second = q.model === db.getModels()[0].modelId;
        return JSON.stringify(
          reading(
            [second ? '从 n*size 开始' : '按页切片', { kind: 'diff', target: 'lib/page.js' }],
            [second ? '过滤并去重' : '过滤标签', { kind: 'diff', target: 'lib/tags.js' }],
            [second ? '全量单测' : '测试', { kind: 'command', command: 'node --test', exitCode: 0 }],
          ),
        );
      }
      if (sys.includes('工作台的主控'))
        return JSON.stringify({
          message: '双路',
          continueTask: true,
          adjustmentRequested: false,
          assignments: [],
          executionMode: 'cooperate',
          nodes: ['page', 'tags'].map((id, i) => ({
            id,
            owner: i ? 'left_arm' : 'right_arm',
            input: id,
            output: id,
            dependencies: [],
            contract: id,
            files: ['lib/' + id + '.js'],
            acceptance: ['C1', 'C2', 'C3'],
            budgetCny: 10,
            timeoutMs: 10000,
            retries: 0,
          })),
        });
      if (sys.includes('独立决策审查员')) {
        initialReview = input;
        return JSON.stringify({ approved: false, issues: ['先整理标签再处理分页，核对接口'] });
      }
      if (sys.includes('修订执行说明'))
        return JSON.stringify({
          instruction: '先整理标签再计算分页',
          revisions: [{ id: 'page', dependencies: ['tags'], input: '使用已有的标签接口完成分页' }],
        });
      if (sys.includes('独立复核修订')) {
        secondReview = input;
        return JSON.stringify({ approved: true, issues: [] });
      }
      if (sys.includes('独立设计验证')) return JSON.stringify({ cases: [] });
      if (sys.includes('执行工程师')) {
        const page = sys.includes('"files":["lib/page.js"]');
        if (q.messages.some((m) => m.role === 'tool')) {
          if (page && input.includes('AssertionError: first page missing'))
            return [write('lib/page.js', out[0]), { name: 'run_check', args: { command: q.checks[0] } }];
          return '完成';
        }
        return [page ? write('lib/page.js', 'exports.page=()=>[];') : write('lib/tags.js', out[1])];
      }
      if (sys.includes('独立盲审'))
        return JSON.stringify({
          passed: true,
          score: 100,
          blockers: [],
          checks: ['C1', 'C2', 'C3'].map((id) => ({ id, status: 'passed', evidence: ['E1', 'E2', 'E3'] })),
        });
      return '完成';
    };
    const t = (await run(request))!;
    const readers = calls.filter((q) => q.messages[0].content.includes('需求助手'));
    expect(calls.some((q) => q.messages[0].content.includes('只读探索当前项目'))).toBe(false);
    expect(readers).toHaveLength(2);
    expect(readers[0].messages.at(-1)!.content).toContain('项目文件快照');
    expect(readers.every((q) => !q.messages.at(-1)?.content.includes('工作区只读资料'))).toBe(true);
    const rows = t.runtime!.requirement!.acceptance;
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.readings?.length === 2)).toBe(true);
    expect(rows[0].text).toContain('页码从 1 开始');
    expect(rows[0].text).toContain('输入不可修改');
    expect(initialReview).not.toContain('从 n*size 开始');
    expect(JSON.parse(initialReview).nodes.map((n: { acceptance: string[] }) => n.acceptance)).toEqual([
      ['C1', 'C3'],
      ['C2', 'C3'],
    ]);
    expect(JSON.parse(secondReview).nodes[0].dependencies).toEqual(['tags']);
    expect(t.runtime!.nodes[0].dependencies).toEqual(['tags']);
    expect(t.delivery?.published, JSON.stringify(t.runtime?.errors)).toBe(true);
    const executors = calls.filter((q) => q.tools.includes('write_file'));
    expect(executors).toHaveLength(3);
    const consumer = executors.find((q) => q.messages[0].content.includes('"files":["lib/page.js"]'))!;
    expect(consumer.writes).toEqual({ edit_file: ['lib/page.js'], write_file: ['lib/page.js'] });
    expect(consumer.messages[0].content).toContain('无需重复读取');
    expect(JSON.stringify(consumer.messages)).toContain(out[1]);
    expect(JSON.stringify(consumer.messages)).not.toContain('exports.tags = list=>list;');
    expect(
      t.runtime?.roleRequests?.some((r) =>
        r.sources.some((s) => s.startsWith('dependency/tags/lib/tags.js')),
      ),
    ).toBe(true);
    expect(
      t.ledger.filter((e) => e.type === 'tool' && e.actor === '本地验证' && e.detail.startsWith('run_check')),
    ).toHaveLength(2);
    expect(commands).toEqual([
      'node --test lib/tags.test.js',
      'node --test lib/page.test.js',
      'node --test lib/page.test.js',
      'node --test',
    ]);
    expect(fs.readFileSync(path.join(ws, 'lib/page.js'), 'utf8')).toBe(out[0]);
  },
);

it.each(['omitted', 'extra', 'ambiguous', 'conflicting'])(
  'stops before writing an %s document-wide module set',
  async (kind) => {
    const full = 'clamp.js 将负数归零。\nlib/mirror.js 返回相反数。';
    put('docs/guide.md', kind === 'ambiguous' ? full.replace('。\n', '，') : full);
    if (kind === 'conflicting') put('docs/another.md', 'clamp.js 返回绝对值。\nlib/mirror.js 返回原值。');
    put('lib/mirror.js', 'exports.mirror=n=>n;');
    put('lib/mirror.test.js', '// original');
    put('clamp.test.js', testCode);
    put('other.js', 'exports.other=0;');
    const targets = kind === 'omitted' ? ['clamp.js'] : ['clamp.js', 'lib/mirror.js'];
    if (kind === 'extra') targets.push('other.js');
    respond = (q) =>
      q.tools.includes('read_file') && q.messages.length === 2
        ? ['docs/guide.md', ...targets].map((file) => ({ name: 'read_file', args: { path: file } }))
        : JSON.stringify(
            reading(
              ...targets.map(
                (target) => [target, { kind: 'diff', target }] as [string, { kind: 'diff'; target: string }],
              ),
              ['验证', { kind: 'command', command: 'node --test', exitCode: 0 }],
            ),
          );
    const t = (await run('按本地文档修复所有模块，运行 node --test。'))!;
    expect(t.runtime?.state).toBe('AwaitingConfirmation');
    expect(commands).toEqual([]);
    expect(tasksWithWrites(t)).toBe(false);
    expect(calls.some((q) => q.tools.includes('write_file'))).toBe(false);
  },
);

it.each([
  ['跑一下项目测试。', 'node --test', { 'clamp.test.js': testCode }],
  ['帮我跑下测试', 'python3 -m unittest', { 'test_sum.py': 'import unittest\n' }],
  [
    '运行测试',
    process.platform === 'darwin' ? 'pnpm test --pool=threads --no-cache' : 'pnpm test',
    { 'package.json': '{"scripts":{"test":"vitest run"}}', 'pnpm-lock.yaml': 'lockfileVersion: 9' },
  ],
  [
    '运行测试',
    'npm test',
    { 'package.json': '{"scripts":{"test":"node --test"}}', 'package-lock.json': '{}' },
  ],
  ['运行项目测试', 'yarn test', { 'package.json': '{"scripts":{"test":"jest"}}', 'yarn.lock': '# lock' }],
  ['Run the tests', 'python3 -m pytest', { 'test_sum.py': 'import pytest\n' }],
  ['运行 tsc --noEmit。', 'tsc --noEmit', {}],
  ['pnpm test', 'pnpm test', {}],
] as const)(
  'selects an unambiguous project check without inference (%s => %s)',
  async (text, expected, files) => {
    for (const [file, content] of Object.entries(files)) put(file, content);
    runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command) => {
      commands.push(command);
      return { command, exitCode: 0, lines: ['ok'], durationMs: 2 };
    });
    const task = (await run(text))!;
    expect(task.runtime?.executionPath).toBe('local');
    expect(task.runtime?.state).toBe('Completed');
    expect(tasksWithWrites(task)).toBe(false);
    expect(commands).toEqual([expected]);
    expect(calls).toHaveLength(0);
  },
);

function tasksWithWrites(t: TaskRecord) {
  return (
    t.diffFiles.length > 0 || t.ledger.some((e) => e.type === 'tool' && /^(?:write|edit)_file/.test(e.detail))
  );
}

it.each([
  { 'package.json': '{"scripts":{"test":"vitest run"}}', 'pnpm-lock.yaml': '', 'yarn.lock': '' },
  { 'clamp.test.js': testCode, 'test_other.py': 'import unittest' },
  { 'clamp.test.js': testCode, 'lib/deep/module/spec/test_other.py': 'import pytest' },
  { 'package.json': '{"scripts":{"test":"node --test","pretest":"echo prepare"}}' },
  { 'package.json': '{"scripts":{"test":"echo hello"}}' },
  { 'package.json': '{"scripts":{"test":"node --test"}}', 'AGENTS.md': '不要执行任何命令。' },
  { 'clamp.test.js': '// unknown framework' },
] as const)('does not guess a command for an ambiguous, blocked or custom project', async (files) => {
  for (const [file, content] of Object.entries(files)) put(file, content);
  respond = () =>
    JSON.stringify({
      ...reading(['核对测试入口', { kind: 'command', command: 'node --test', exitCode: 0 }]),
      question: '请指定项目测试入口。',
    });
  const task = (await run('跑一下项目测试。'))!;
  expect(commands).toEqual([]);
  expect(task.runtime?.state).toBe('AwaitingConfirmation');
  expect(tasksWithWrites(task)).toBe(false);
});

it.each([
  ['运行 node --test。', ['# tests 0', '# pass 0', '# fail 0']],
  ['运行 node --test。', ['# tests 2', '# pass 0', '# skipped 2']],
  ['运行 python3 -m unittest。', ['Ran 0 tests in 0.002s', 'OK']],
  ['运行 python3 -m unittest。', ['Ran 2 tests in 0.002s', 'OK (skipped=2)']],
  ['npm test', ['No tests found, exiting with code 0']],
] as const)('keeps the actual exit code without claiming an empty suite passed (%s)', async (text, lines) => {
  runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command) => {
    commands.push(command);
    return { command, exitCode: 0, lines: [...lines], durationMs: 2 };
  });
  const task = (await run(text))!;
  expect(commands).toHaveLength(1);
  expect(calls).toHaveLength(0);
  expect(task.terminalOutput.exitCode).toBe(0);
  expect(task.runtime?.state).not.toBe('Completed');
  expect(
    task.delivery?.candidates[0].evidence.some((e) => !e.ok && e.log.includes('未发现实际通过的测试')),
  ).toBe(true);
});

it('keeps the test summary at the end of a long verification log for a real repair', async () => {
  put('clamp.test.js', testCode);
  respond = () => [write('clamp.js', fixed)];
  runtime = new FrankensteinOrchestrator(db, runtime.vault, async (command) => ({
    command,
    exitCode: 0,
    durationMs: 5,
    lines: ['TAP version 13', 'x'.repeat(10000), '# tests 1', '# pass 1'],
  }));
  const task = (await run('修复 clamp.js 的负数处理，运行 node --test。'))!;
  expect(task.runtime?.state).toBe('Completed');
  const proof = task.delivery?.candidates[0].evidence.find((e) => e.kind === 'command');
  expect(proof?.truncated).toBe(false);
  expect(proof?.log).toContain('TAP version 13');
  expect(proof?.log).toContain('x'.repeat(10000));
  expect(proof?.log).toContain('# pass 1');
});

it.each([
  '按本地文件改负数处理。',
  '请按 docs/guide.md 改 clamp.js，不要改测试。',
  '按照docs/guide.md改clamp.js',
  '修复 clamp.js，别动现有测试。',
])('recognizes a brief local imperative and preserves the existing test: %s', async (text) => {
  put('docs/guide.md', '负数归零，非负数保持不变。');
  put('clamp.test.js', testCode);
  respond = (q) =>
    q.tools.includes('write_file')
      ? [write('clamp.js', fixed)]
      : JSON.stringify(fileReading('clamp.js', '负数归零'));
  const t = (await run(text))!;
  expect(t.runtime?.executionPath).toBe('solo');
  expect(t.delivery?.published).toBe(true);
  expect(calls).toHaveLength(1);
  expect(t.diffFiles.map((f) => f.path)).toEqual(['clamp.js']);
  if (text.includes('按')) expect(JSON.stringify(calls[0].messages)).toContain('非负数保持不变');
  expect(calls[0].writes).toEqual({ edit_file: ['clamp.js'], write_file: ['clamp.js'] });
  expect(calls[0].messages[0].content).not.toMatch(/追加用例|新增测试/);
  expect(fs.readFileSync(path.join(ws, 'clamp.test.js'), 'utf8')).toBe(testCode);
});

it.each([
  '按本地文件改了什么',
  '按本地文件改哪些地方',
  '先别按本地文件改负数处理',
  '不要修改 clamp.js，别改测试。',
  '按本地文件改负数处理，不要运行测试。',
])('keeps questions and forbidden edits out of a short imperative: %s', async (text) => {
  put('docs/guide.md', '负数归零，非负数保持不变。');
  put('clamp.test.js', testCode);
  respond = () => JSON.stringify(fileReading('clamp.js', '负数归零'));
  const t = (await run(text))!;
  expect(t.runtime?.executionPath).not.toBe('solo');
  expect(calls.some((q) => q.tools.includes('write_file'))).toBe(false);
  expect(commands).toEqual([]);
});

it.each(['按 @docs/more/rules.md 修复 clamp.js 的负数处理。', '按 docs/more/rules.md 修复负数处理。'])(
  'reads exactly the named reference and its target past the directory preview: %s',
  async (text) => {
    for (let n = 0; n < 85; n++) put('a' + n + '.js', 'void 0;');
    put('docs/more/rules.md', 'clamp.js 负数归零，这次只改实现。');
    put('docs/guide.md', 'UNRELATED_REFERENCE');
    put('clamp.test.js', testCode);
    respond = (q) =>
      q.tools.includes('write_file')
        ? [write('clamp.js', fixed)]
        : JSON.stringify(fileReading('clamp.js', '负数归零'));
    const t = (await run(text))!;
    expect(t.runtime?.executionPath).toBe('solo');
    expect(t.delivery?.published).toBe(true);
    expect(calls).toHaveLength(1);
    expect(JSON.stringify(calls[0].messages)).toContain('这次只改实现');
    expect(JSON.stringify(calls[0].messages)).not.toContain('UNRELATED_REFERENCE');
  },
);

it.runIf(process.platform === 'darwin')(
  'runs the local Vitest binary against a matching __tests__ module, under isolation',
  async () => {
    runtime = new FrankensteinOrchestrator(db, runtime.vault);
    fs.symlinkSync(path.resolve('node_modules'), path.join(ws, 'node_modules'), 'dir');
    put('src/limit.ts', 'export const limit = (n:number) => n;');
    put(
      'src/__tests__/limit.test.ts',
      `import {test,expect} from 'vitest';
import {limit} from '../limit';
test('negative values become zero',()=>{ expect(limit(-4)).toBe(0); expect(limit(9)).toBe(9); });`,
    );
    respond = (q) =>
      q.tools.includes('write_file')
        ? [write('src/limit.ts', 'export const limit = (n:number) => Math.max(0,n);')]
        : JSON.stringify(fileReading('src/limit.ts', '负数归零'));
    const t = (await run('修复 src/limit.ts 的负数处理，跑现有测试。'))!;
    expect(t.runtime?.executionPath).toBe('solo');
    expect(t.terminalOutput.command).toBe('vitest run --pool=threads --no-cache src/__tests__/limit.test.ts');
    expect(t.delivery?.published, t.terminalOutput.lines.join('\n')).toBe(true);
    expect(t.terminalOutput.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(t.diffFiles.map((f) => f.path)).toEqual(['src/limit.ts']);
  },
  30000,
);

it.runIf(process.env.FRANKENSTEIN_REAL_PYTEST === '1' && process.platform === 'darwin')(
  'repairs a pytest failure using the existing Python test runner',
  async () => {
    runtime = new FrankensteinOrchestrator(db, runtime.vault);
    put('limit.py', 'def limit(n): return n\n');
    put(
      'tests/test_limit.py',
      `import pytest
from limit import limit
@pytest.mark.parametrize('n, expected', [(-2,0),(5,5)])
def test_limit(n,expected):
    assert limit(n)==expected
`,
    );
    respond = (q) =>
      q.tools.includes('write_file')
        ? [
            write(
              'limit.py',
              calls.length === 1 ? 'def limit(n): return 0\n' : 'def limit(n): return max(0,n)\n',
            ),
          ]
        : JSON.stringify(fileReading('limit.py', '负数归零'));
    const t = (await run('修复 limit.py 的负数处理，跑现有测试。'))!;
    expect(t.runtime?.executionPath).toBe('solo');
    expect(t.terminalOutput.command).toBe('python3 -m pytest tests/test_limit.py');
    expect(t.delivery?.published, t.terminalOutput.lines.join('\n')).toBe(true);
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[1].messages)).toContain('assert 0 == 5');
    expect(t.diffFiles.map((f) => f.path)).toEqual(['limit.py']);
    expect(fs.existsSync(path.join(ws, '.pytest_cache'))).toBe(false);
  },
  30000,
);

it.runIf(process.platform === 'darwin' && process.env.FRANKENSTEIN_REAL_PNPM === '1')(
  'runs the actual pnpm test script with local Vitest while leaving the project untouched',
  async () => {
    runtime = new FrankensteinOrchestrator(db, runtime.vault);
    fs.symlinkSync(path.resolve('node_modules'), path.join(ws, 'node_modules'), 'dir');
    put(
      'package.json',
      JSON.stringify({ name: 'sample', version: '1.0.0', scripts: { test: 'vitest run' } }),
    );
    put('pnpm-lock.yaml', 'lockfileVersion: "9.0"\n');
    put(
      'src/__tests__/sample.test.ts',
      `import {test,expect} from "vitest";
test('works',()=>expect(2+2).toBe(4));`,
    );
    const before = fs.readdirSync(ws);
    const t = (await run('跑一下项目测试。'))!;
    expect(t.runtime?.executionPath).toBe('local');
    expect(t.terminalOutput.command).toBe('pnpm test --pool=threads --no-cache');
    expect(t.terminalOutput.exitCode, t.terminalOutput.lines.join('\n')).toBe(0);
    expect(t.terminalOutput.lines.join('\n')).toContain('sample.test.ts');
    expect(t.runtime?.state).toBe('Completed');
    expect(calls).toHaveLength(0);
    expect(fs.readdirSync(ws)).toEqual(before);
  },
  30000,
);

it.each([
  ['修复 clamp.js 负数问题，运行 pnpm test。', 'node --test', 'pnpm test'],
  [
    '修复 clamp.js 负数问题，运行 pnpm test。',
    'vitest run',
    process.platform === 'darwin' ? 'pnpm test --pool=threads --no-cache' : 'pnpm test',
  ],
  ['修复 clamp.js 负数问题，运行 npm test。', 'node --test', undefined],
  ['修复 clamp.js 负数问题，运行 pnpm test --filter foo。', 'node --test', undefined],
  ['修复 clamp.js 负数问题，运行 pnpm test。', 'echo skip', undefined],
  ['修复 clamp.js 负数问题，运行 pnpm test。', 'node --test other.test.js', undefined],
  ['修复 clamp.js 负数问题，运行 pnpm test。', 'vitest run && echo hello', undefined],
])('only selects a matching declared package runner for a repair: %s, %s', async (text, script, expected) => {
  put('clamp.test.js', script === 'vitest run' ? 'import {test,expect} from "vitest";' : testCode);
  put('package.json', JSON.stringify({ packageManager: 'pnpm@10.0.0', scripts: { test: script } }));
  respond = (q) =>
    q.tools.includes('write_file')
      ? [write('clamp.js', fixed)]
      : JSON.stringify(fileReading('clamp.js', '负数归零'));
  const t = (await run(text!))!;
  expect(t.runtime?.executionPath === 'solo').toBe(!!expected);
  expect(commands).toEqual(expected ? [expected] : []);
  if (expected) expect(t.delivery?.published).toBe(true);
});

it.each([
  [
    'vitest run src/a.test.ts',
    'src/a.test.ts',
    process.platform === 'darwin'
      ? 'vitest run --pool=threads --no-cache src/a.test.ts'
      : 'vitest run src/a.test.ts',
  ],
  ['运行 pytest tests/test_x.py', 'tests/test_x.py', 'pytest tests/test_x.py'],
  [
    '运行 pnpm test',
    'package.json',
    process.platform === 'darwin' ? 'pnpm test --pool=threads --no-cache' : 'pnpm test',
  ],
])(
  'runs the explicitly selected vitest and pytest command without inference: %s',
  async (text, file, expected) => {
    put(file, file === 'package.json' ? JSON.stringify({ scripts: { test: 'vitest run' } }) : '');
    const t = (await run(text))!;
    expect(t.runtime?.executionPath).toBe('local');
    expect(commands).toEqual([expected]);
    expect(calls).toHaveLength(0);
  },
);

it('accepts a structured echo of an approved command without accepting new instructions or a changed exit code', () => {
  const known = [{ kind: 'command' as const, id: 'K5', command: 'node --test', exitCode: 0 }];
  const echo = { command: 'node --test', exitCode: 0 };
  expect(planCommands([echo], known)).toEqual(['node --test']);
  expect(planCommands([echo], [])).toBeUndefined();
  expect(planCommands([{ ...echo, exitCode: 1 }], known)).toBeUndefined();
  expect(planCommands([{ ...echo, command: 'node --test other.js' }], known)).toBeUndefined();
  expect(planCommands([{ ...echo, cwd: 'other' }], known)).toBeUndefined();
  expect(planCommands([{ ...echo, exitCode: null }], known)).toBeUndefined();
  expect(planCommands(Array(13).fill(echo), known)).toBeUndefined();
});

it('keeps the one-request path for a scoped change with every agent explicitly using the same model', async()=>{
  const slots=db.getRigSlots();
  for(const slot of Object.values(slots)){
    slot.modelId=db.getModels()[0].id;
    slot.backupModelId=null;
    slot.locked=true;
  }
  db.saveRigSlots(slots);
  const result=await run();
  expect(result?.runtime?.executionPath).toBe('solo');
  expect(result?.delivery?.published).toBe(true);
  expect(calls).toHaveLength(1);
  expect(calls[0].model).toBe(db.getModels()[0].modelId);
});

it.each([
  [false,false,false,false,false,undefined],[true,false,false,false,false,undefined],[false,true,false,false,false,undefined],
  [false,false,true,false,false,undefined],[false,true,false,true,false,undefined],[false,true,false,false,true,undefined],
  [false,false,false,false,false,'read'],[false,true,false,true,false,'permissions'],[false,true,false,true,false,'locate'],
  [false,false,false,false,false,'review'],[false,true,false,false,false,'measurement'],
  [false,true,false,true,false,'mixed'],[false,true,false,false,false,'mixed-open'],
  [false,true,false,true,false,'conflicting-edit'],[false,true,false,true,false,'unspecified-edit'],
  [false,true,false,false,false,'revision-checks'],
  [false,false,false,false,false,'diagnostic-frame'],
] as const)('runs a pinned single-model engineering team through failed integration and a clean blind review, resume=%s edit=%s parallel=%s scoped=%s semantic=%s scenario=%s',async(restart,edit,parallel,scoped,semantic,scenario)=>{
  const trials=scenario==='revision-checks';
  const located=scenario==='diagnostic-frame';
  const measured=scenario==='measurement'||trials;
  const veto=scenario==='conflicting-edit'||scenario==='unspecified-edit';
  const mixed=scenario==='mixed'||scenario==='mixed-open'||veto;
  const outage=measured||mixed||located?undefined:scenario;
  const {buildProjectVerifier}=await import('../../server/projectVerifier');
  const [m]=db.getModels();
  db.saveModels([{...m,inputPricePer1M:0,outputPricePer1M:0,maxConcurrency:4}]);
  const rig=createEmptyRig();
  for(const slot of Object.values(rig)){
    slot.modelId=m.id;
    slot.locked=true;
  }
  db.saveRigSlots(rig);
  fs.rmSync(ws,{recursive:true,force:true});
  fs.mkdirSync(ws);
  db.saveSettings({mode:'frankenstein',activePermissionTier:'turbo'});
  if(edit){
    fs.writeFileSync(path.join(ws,'units.js'),'module.exports = n => -1;');
    if(!mixed)fs.writeFileSync(path.join(ws,'convert.js'),'console.log("todo");');
    fs.writeFileSync(path.join(ws,'guide.md'),'# 操作\n转换负数时输出 0。\n# 输入\n'+
      '单位转换保持整数精度。'.repeat(90)+'\n# 输出\n'+'不要额外打印文字。'.repeat(90));
  }
  if(scoped)put('untouched.js','function NEVER_EXPOSE_UNRELATED(){}');
  const text=(mixed?'按 guide.md 更新 units.js 并新建 convert.js，做成完整命令行程序。'+(scoped?'只能读取点名文件。':''):
    semantic?'请把完整命令行程序的单位规则更新到 guide.md 规定的版本，两个原有入口 convert.js 与 units.js 同步处理。':scoped?'guide.md 是依据，convert.js 跟 units.js 一起对齐，只能读取点名文件。':edit?'按照 guide.md 改 convert.js 和 units.js。':'从零开发完整命令行程序，创建 convert.js 和 units.js，')+
    '负数输出零，其他输入保持原值。必须运行已登记的离线项目检查 project-check，禁用网络与浏览器。';
  const objective={id:'speed',samples:5,label:'per call',direction:'min' as const};
  const checker=buildProjectVerifier('stable-test',async(command,cwd)=>{
    const src=fs.readFileSync(path.join(cwd,'units.js'),'utf8');
    const entry=fs.readFileSync(path.join(cwd,'convert.js'),'utf8');
    const before=measured && entry.includes('todo');
    const ok=before||entry.includes('units')&&(src===fixed||parallel);
    const lines=[ok?'verified':located?'units.js:1:19: negative case failed':'negative case failed'];
    if(parallel){
      const {execFileSync}=await import('node:child_process');
      const output=execFileSync(process.execPath,['convert.js','-7'],{cwd,env:{},encoding:'utf8',timeout:3000});
      lines.push('convert(-7)='+output.trim());
    }
    commands.push(before?'initial':ok?'pass':'fail');
    return {command,exitCode:ok?0:1,durationMs:1,lines,
      ...(measured && {measurement:{...objective,value:before?305:21,feedback:before?'initial run sample':'fresh run sample'}})};
  },measured?{objective,reuse:true,timeoutMs:1000}:{});
  runtime=new FrankensteinOrchestrator(db,runtime.vault,checker);
  const original='module.exports = n => n;\n';
  const entry="console.log(require('./units')(Number(process.argv[2])));\n";
  const privateFinding='diagnostic-private-note';
  const reviewOutage=outage==='review';
  let checkAttempts=0;
  let malformed=0;
  const exhaustReads=edit&&!scoped;
  let submitted=0;
  respond=q=>{
    const sys=q.messages[0]?.content??'';
    if(q.tools.includes('open_workspace')&&(scoped||semantic||mixed))return [workspaceChoice({
      action:semantic||mixed?'project':'edit',readRestriction:scoped?'user_bans_other_files':'no_restriction',inputs:['guide.md'],
      targets:mixed?['units.js']:['convert.js','units.js'],...(mixed&&{creates:['convert.js']}),
      verify:'command_literal',
    })];
    if(q.tools.includes('clarify_permissions'))return [{name:'clarify_permissions',args:{
      commands:'permitted',browser:'forbidden',network:'forbidden',
    }}];
    if(sys.includes('需求助手') && ((!edit && !restart) || scoped || mixed)){
      expect(q.tools).toEqual(['submit_requirements']);
      const create=veto&&sys.includes('重点检查遗漏')?(scenario==='conflicting-edit'?'modify':undefined):'create';
      return [{name:'submit_requirements',args:{
        what:'命令行转换',why:'处理输入',question:'',
        requirements:[
          {kind:'diff',target:'convert.js',text:'入口',...(mixed&&create&&{operation:create})},
          {kind:'diff',target:'units.js',text:'转换',...(mixed&&{operation:'modify'})},
          {kind:'command',command:'project-check',text:'通过项目检查'},
        ],
        ...(!scoped&&{constraints:{commands:'permitted',browser:'forbidden',network:'forbidden'}}),
      }}];
    }
    if(sys.includes('需求助手'))return JSON.stringify({
      ...reading(['入口',{kind:'diff',target:'convert.js'}],['转换',{kind:'diff',target:'units.js'}],
        ['通过项目检查',{kind:'command',command:'project-check'}]),
      constraints:{commands:'permitted',browser:'forbidden',network:'forbidden'},
    });
    if(sys.includes('软件工程主控')){
      const base={message:'准备开工',executionBrief:'用 CommonJS 模块',
        nodes:['convert','units'].map((id,i)=>({id,owner:i?'left_arm':'right_arm',files:[id+'.js'],input:id,output:id,
          contract:'units(n)',dependencies:[],acceptance:['C'+(i+1),'C3']}))};
      if(exhaustReads){
        if(q.tools.includes('read_file'))return [{name:'read_file',args:{path:'guide.md'}}];
        if(!q.tools.includes('submit_project_plan'))return '<tool_call>{"name":"read_file"}</tool_call>';
        submitted++;
        // One invalid graph must get precisely one tool response and a fresh
        // submission, without reopening the read phase or writing new files.
        if(submitted===1)base.nodes[1].files=['wrong.js'];
        return [{name:'submit_project_plan',args:base}];
      }
      return JSON.stringify({...base,executionMode:'cooperate',adjustmentRequested:false,
        assignments:[],continueTask:true,verificationCommands:[]});
    }
    if(sys.includes('独立决策审查员'))return JSON.stringify({approved:true,issues:[]});
    if(sys.includes('集成的资深工程师')){
      if(trials&&checkAttempts<5){
        checkAttempts++;
        const source=checkAttempts<5?original+'// revision '+checkAttempts+'\n':fixed;
        return [write('units.js',source),{name:'run_check',args:{command:'project-check'}}];
      }
      if(q.messages.some(x=>x.role==='tool'))return '修复完毕';
      if(parallel&&q.writes.write_file?.includes('convert.js'))return [write('convert.js',entry+'// checked entry\n')];
      return [write('units.js',fixed)];
    }
    if(q.tools.includes('write_file'))return q.writes.write_file?.includes('units.js')
      ?[write('units.js',original)]:[write('convert.js',entry)];
    if(sys.includes('独立盲审'))return JSON.stringify({passed:true,score:95,blockers:[],
      checks:['C1','C2','C3'].map(id=>({id,status:'passed',reason:'ok',evidence:['E1','E2','E3']}))});
    if(reviewOutage&&sys.includes('独立技术验收')&&q.tools.includes('submit_findings')&&
       q.messages.at(-1)?.content.includes('negative case failed')&&!sys.includes('重新提交')){
      malformed++;
      return [{name:'submit_findings',args:{},wire:'{"issues":[BAD_PRIVATE_REPORT'}];
    }
    if(parallel&&sys.includes('独立技术验收')&&!q.messages.at(-1)?.content.includes('checked entry'))
      return JSON.stringify({issues:['units.js','convert.js'].map(file=>({
        files:[file],level:'important',evidence:privateFinding+' '+file,action:'review',test:'run',
        recheck:{command:'project-check',before:'convert(-7)=-7',after:'convert(-7)=0'}
      }))});
    if(mixed&&sys.includes('独立技术验收')&&!q.messages.at(-1)?.content.includes('negative case failed'))
      return JSON.stringify({issues:[{files:['units.js'],level:'polish',evidence:'rename local for clarity',
        action:'reconsider local name',test:'run'}]});
    return JSON.stringify({issues:sys.includes('独立技术验收')&&q.messages.at(-1)?.content.includes('negative case failed')
      ?[{files:['units.js'],level:'blocking',evidence:privateFinding,action:'negative',test:'run'}]:[]});
  };
  const preferences={mode:'auto' as const,timeoutMs:900000};
  seed(text,preferences);
  if(restart){
    const {spawn}=await import('node:child_process');
    const script=[
      "import {FrankensteinDatabase} from './server/db.ts'",
      "import {FrankensteinOrchestrator} from './server/orchestrator.ts'",
      "import {SecretVault} from './server/keychain.ts'",
      "import {buildProjectVerifier} from './server/projectVerifier.ts'",
      'const db=new FrankensteinDatabase('+JSON.stringify(db.dataDir)+')',
      "const check=buildProjectVerifier('stable-test',async command=>({command,exitCode:1,durationMs:1,lines:['negative case failed']}))",
      'const runtime=new FrankensteinOrchestrator(db,new SecretVault(db.dataDir),check)',
      "runtime.events.on('sse',e=>{if(e.type==='task_updated'&&e.payload.runtime?.checkpoints.some(x=>x.lane.startsWith('integration/')))process.exit(87)})",
      "const t=await runtime.runTaskTurn('local',"+JSON.stringify(text)+')',
      'console.error(JSON.stringify(t?.runtime?.errors))',
      'process.exit(1)',
    ].join('\n');
    const child=spawn(process.execPath,['--import','tsx','--input-type=module','-e',script],{
      timeout:15000,env:{PATH:process.env.PATH,TMPDIR:root,TEMP:root,TMP:root,HOME:root,FRANKENSTEIN_DISABLE_KEYCHAIN:'1'}});
    let log='';child.stderr.on('data',x=>{log+=x;});
    const [code]=await once(child,'close');
    expect(code,log).toBe(87);
    db.runs.interruptAbandoned();
    expect(db.getTask('local')!.runtime!.recovery?.unresolved).toEqual([]);
    expect(fs.readdirSync(ws)).toEqual([]);
  }
  if(outage){
    const refused=outage==='read'?'submit_requirements':outage==='locate'?'open_workspace':'clarify_permissions';
    let refusedCalls=0;
    rejectRequest=q=>(reviewOutage?q.tools.includes('submit_findings')&&q.messages[0].content.includes('重新提交'):
      q.tools.includes(refused))&&refusedCalls++===0;
    const pending=await runtime.runTaskTurn('local',text);
    expect(pending?.runtime?.state).toBe('Paused');
    expect(pending?.runtime?.recovery?.unresolved).toEqual([]);
    if(reviewOutage){
      expect(malformed).toBe(1);
      expect(commands).toEqual(['fail']);
      expect(pending?.runtime?.requirement).toBeDefined();
    }else{
      expect(pending?.runtime?.recovery?.previousState).toBe('Understanding');
      expect(pending?.runtime?.requirement).toBeUndefined();
      expect(commands).toEqual([]);
      expect(calls.some(q=>q.tools.includes('write_file'))).toBe(false);
    }
    rejectRequest=undefined;
  }
  const prev=db.getTask('local')!;
  const done=restart||outage?await runtime.runTaskTurn('local','',{recovery:{
    runId:prev.runtime!.runId,seq:prev.runtime!.seq,turnCount:prev.turnCount}}):await runtime.runTaskTurn('local',text);
  if(veto){
    expect(calls.filter(q=>q.tools.includes('submit_requirements'))).toHaveLength(2);
    expect(done?.runtime?.state).toBe('AwaitingConfirmation');
    expect(commands).toHaveLength(0);
    expect(calls.some(q=>q.tools.includes('write_file'))).toBe(false);
    expect(fs.existsSync(path.join(ws,'convert.js'))).toBe(false);
    expect(fs.readFileSync(path.join(ws,'units.js'),'utf8')).toBe('module.exports = n => -1;');
    return;
  }
  expect(done?.delivery?.published,JSON.stringify({state:done?.runtime?.state,errors:done?.runtime?.errors,
    trace:calls.map(q=>q.messages[0].content.slice(0,20)),
    request:done?.alignment?.request,questions:done?.brief.openQuestions,checks:done?.brief.acceptanceCriteria.map(c=>c.checks),
    constraints:done?.alignment?.constraints,inputs:done?.runtime?.roleRequests?.[0]?.sources})).toBe(true);
  expect(done?.turnCount).toBe(1);
  expect(done?.runtime!.executionPath).toBe('team');
  if(semantic)expect(calls[0].tools).toEqual(['open_workspace']);
  expect(calls.filter(q=>q.messages[0].content.includes('需求助手'))).toHaveLength((scoped?4:2)+(outage&&!reviewOutage&&outage!=='locate'?1:0));
  if(reviewOutage){
    expect(malformed).toBe(1);
    const repairs=calls.filter(q=>q.tools.includes('submit_findings')&&q.messages[0].content.includes('重新提交'));
    expect(repairs).toHaveLength(2);
    expect(repairs[0].tools).toEqual(['submit_findings']);
    expect(repairs[0].messages.at(-1)?.content).toContain('negative case failed');
    expect(repairs[1].messages).toEqual(repairs[0].messages);
    expect(JSON.stringify(calls)).not.toContain('BAD_PRIVATE_REPORT');
    expect(done?.delivery?.candidates).toHaveLength(1);
    expect(done?.ledger.filter(e=>e.type==='usage'&&e.operation?.endsWith('/0/behavior'))).toHaveLength(1);
  }
  expect(calls.filter(q=>q.tools.includes('clarify_permissions'))).toHaveLength((scoped?2:0)+(outage==='permissions'?1:0));
  if(outage){
    expect(done?.stream.filter(e=>e.kind==='user')).toHaveLength(1);
    if(scoped)expect(calls.filter(q=>q.tools.includes('open_workspace'))).toHaveLength(outage==='locate'?2:1);
  }
  expect(new Set(calls.map(q=>q.model))).toEqual(new Set([m.modelId]));
  expect(calls.filter(q=>q.tools.includes('write_file')&&!q.messages.some(m=>m.role==='tool'))).toHaveLength(parallel?4:3);
  if(exhaustReads){
    expect(submitted).toBe(2);
    const closing=calls.filter(c=>c.tools.includes('submit_project_plan')&&!c.tools.includes('read_file'));
    expect(closing).toHaveLength(2);
    expect(closing[1].messages.some(m=>m.role==='tool'&&m.content.includes('交付文件'))).toBe(true);
    expect(fs.existsSync(path.join(ws,'wrong.js'))).toBe(false);
  }
  if(trials){
    expect(checkAttempts).toBe(5);
    const feedback=JSON.stringify(calls.filter(q=>q.messages[0].content.includes('集成的资深工程师')).at(-1)?.messages);
    expect(feedback).not.toContain('本轮已试跑四次');
    expect(feedback).toContain('fresh run sample');
  }
  expect(commands).toEqual(measured?['initial','fail',...Array(trials?4:0).fill('fail'),'pass']:restart?['pass','pass']:[parallel?'pass':'fail','pass','pass']);
  if(located){
    const repair=calls.findIndex(q=>q.messages[0].content.includes('集成的资深工程师'));
    const inspection=calls.findIndex(q=>q.messages[0].content.includes('独立技术验收'));
    expect(repair).toBeGreaterThan(0);
    expect(inspection).toBeGreaterThan(repair);
    const team=done?.runtime?.team;
    expect(team?.tasks.filter(t=>t.state==='submitted')).toHaveLength(2);
    expect(team?.tasks.every(t=>!!t.revision&&!!t.base&&!!t.patch)).toBe(true);
    expect(calls.some(c=>c.tools.includes('team_message')&&c.tools.includes('team_status'))).toBe(true);
    const issue=done?.runtime?.defects?.find(d=>d.file==='units.js');
    expect(issue).toMatchObject({line:1,owner:'units',status:'verified',scenario:'project-check'});
    expect(issue?.firstRevision).not.toBe(issue?.verifiedRevision);
    expect(issue?.verifiedRevision).toBe(done?.runtime?.publishedRevision);
    expect(issue?.attempts.filter(t=>t.outcome==='failed')).toHaveLength(1);
    expect(JSON.stringify(calls[repair].messages)).toContain('units.js:1:19: negative case failed');
    expect(calls.filter(q=>q.messages[0].content.includes('独立技术验收'))).toHaveLength(1);
  }
  if(parallel){
    expect(done?.runtime?.refinements?.at(-1)).toMatchObject({selected:true,added:1,lost:0});
    expect(fs.readFileSync(path.join(ws,'convert.js'),'utf8')).toContain('checked entry');
    expect(done?.runtime?.checkpoints.filter(c=>c.lane.includes('/part/'))).toHaveLength(2);
    for(const file of ['units.js','convert.js']){
      const edit=calls.find(q=>q.writes.write_file?.includes(file)&&JSON.stringify(q.messages).includes(privateFinding));
      expect(edit?.writes.write_file).toEqual([file]);
    }
  }
  if(edit){
    expect(fs.readFileSync(path.join(ws,'guide.md'),'utf8')).toContain('# 操作\n转换负数时输出 0。');
    expect(db.runs.get(done!.runtime!.runId,'codingProject')).toMatchObject(mixed
      ?{newOnly:false,mixed:{modify:['units.js'],create:['convert.js']}}:{editOnly:true});
    if(mixed){
      expect(calls.filter(q=>q.tools.includes('open_workspace'))).toHaveLength(1);
      expect(calls.filter(q=>q.messages[0].content.includes('独立技术验收'))).toHaveLength(2);
      expect(fs.readFileSync(path.join(ws,'convert.js'),'utf8')).toBe(entry);
      expect(fs.readdirSync(ws).sort()).toEqual(['convert.js','guide.md','units.js',...(scoped?['untouched.js']:[])]);
    }
    if(scoped){
      expect(JSON.stringify(calls)).not.toMatch(/NEVER_EXPOSE_UNRELATED|untouched\.js/);
      expect(calls.every(c=>!c.tools.includes('list_files')&&!c.tools.includes('search_files'))).toBe(true);
    }
  }
  expect(fs.readFileSync(path.join(ws,'units.js'),'utf8')).toBe(fixed);
  const blind=calls.filter(q=>q.messages[0].content.includes('独立盲审'));
  expect(blind).toHaveLength(1);
  expect(JSON.stringify(blind[0])).not.toContain(privateFinding);
  expect(JSON.stringify(blind[0])).not.toContain('negative case failed');
  if(measured){
    expect(calls.filter(q=>q.tools.includes('write_file')).every(q=>JSON.stringify(q.messages).includes('initial run sample'))).toBe(true);
    expect(JSON.stringify(blind[0])).toContain('initial run sample');
    expect(JSON.stringify(blind[0])).toContain('fresh run sample');
  }
  // An actionable check comes before any reviewer has produced a finding.
  expect(calls.some(q=>q.tools.includes('write_file')&&JSON.stringify(q.messages).includes(privateFinding))).toBe(!located);
},25000);

it('delivers local project references to both readers without paying for directory discovery or an unused summary',async()=>{
  fs.rmSync(ws,{recursive:true,force:true});
  put('spec.md','palette = lava');
  put('public/shapes.json','{"sides":7}');
  respond=q=>q.messages[0].content.includes('需求助手')?JSON.stringify({
    ...fileReading('index.html','入口'),question:'请选择导出格式',
  }):'done';
  const t=await run('从零开发完整网页应用。交付入口 index.html，参考 spec.md 和 public/shapes.json 的配色与形状。');
  expect(t?.runtime?.state).toBe('AwaitingConfirmation');
  expect(calls.map(q=>q.messages[0].content.slice(0,30))).toHaveLength(2);
  for(const q of calls){
    expect(q.messages[0].content).toContain('需求助手');
    expect(q.messages[1].content).toContain('palette = lava');
    expect(q.messages[1].content).toContain('sides');
    // A report form is the only tool. No directory search or workspace access.
    expect(q.tools).toEqual(['submit_requirements']);
  }
});

it.each([
  ['禁止访问外网。不得读取其他目录。',true],
  ['禁止外部网络访问。所有项目资料仅限当前工作区，禁止访问其他任何文件路径。',true],
  ['请勿读取本地资料。禁止联网。',false],
  ['不要读 spec.md 或其他文件。',false],
  ['不许查看项目内容。',false],
  ['Do not read the workspace.',false],
] as const)('handles scoped read restrictions while collecting only the named inputs · %s',async(ban,read)=>{
  fs.rmSync(ws,{recursive:true,force:true});
  put('spec.md','design-color-lime');
  put('source/format.h','struct WorkSpecMarker {};');
  put('source/other.h','struct UnrelatedMarker {};');
  put('tests/other.test.js','unrelated-private-check');
  put('unrelated.md','unrelated-private-data');
  const request='根据 spec.md 与 source/format.h 实现完整程序，新建 main.cpp。'+ban;
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    action:'project',readRestriction:read?'user_bans_other_files':'user_bans_all_files',inputs:read?['spec.md','source/format.h']:[],
    targets:[],verify:'none',
  })]:q.messages[0].content.includes('需求助手')?JSON.stringify({
    ...fileReading('main.cpp','接口'),question:'目标平台未指定',
  }):'done';
  const t=await run(request);
  expect(t?.runtime?.state).toBe('AwaitingConfirmation');
  expect(calls).toHaveLength(3);
  expect(calls[0].tools).toEqual(['open_workspace']);
  expect(JSON.stringify(calls[0].messages)).not.toMatch(/design-color-lime|WorkSpecMarker|unrelated-private/);
  for(const q of calls.slice(1)){
    expect(q.messages[0].content).toContain('需求助手');
    const msg=q.messages[1].content;
    expect(msg.includes('design-color-lime')).toBe(read);
    expect(msg.includes('WorkSpecMarker')).toBe(read);
    expect(msg).not.toMatch(/UnrelatedMarker|unrelated-private/);
  }
});

function workspaceChoice(fields:Record<string,unknown>):Call {
  return {name:'open_workspace',args:{
    action:'edit',readRestriction:'no_restriction',inputs:['rules.md'],targets:['clamp.js'],verify:'related',
    sourceLines:[1],...fields,
  }};
}

it.each([
  '负数这块儿，clamp.js 跟 rules.md 对齐就行，网就别上了。',
  'Let’s bring clamp.js in line with rules.md. Keep the tests intact.',
  'clamp.js 和 rules.md 写的对不上，帮我把前者捋顺。',
  'rules.md の通りに clamp.js を直してください。',
  'clamp.js 的结果与 rules.md 统一，测试别动。',
  'clamp.js 跟 rules.md 对齐，文档不允许改动。',
])('uses a workspace tool for unfamiliar local instructions without a second classifier · %s',async text=>{
  put('rules.md','bounded_behavior: negative input yields 0');
  put('clamp.test.js',testCode);
  put('unrelated.js','unrelated_behavior_never_requested');
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({})]:
    q.tools.includes('write_file')?[write('clamp.js',fixed)]:JSON.stringify(fileReading('clamp.js','修改负数处理'));
  const t=await run(text);
  expect(t?.runtime?.state).toBe('Completed');
  expect(t?.runtime?.executionPath).toBe('solo');
  expect(calls).toHaveLength(2);
  expect(calls[0].tools).toEqual(['open_workspace']);
  expect(JSON.stringify(calls[0].messages)).not.toMatch(/bounded_behavior|unrelated_behavior|module.exports/);
  expect(calls[1].writes.write_file).toEqual(['clamp.js']);
  expect(JSON.stringify(calls[1].messages)).toContain('bounded_behavior');
  expect(JSON.stringify(calls)).not.toContain('unrelated_behavior');
  expect(commands).toContain('node --test clamp.test.js');
  expect(t?.delivery?.published).toBe(true);
  expect(fs.readFileSync(path.join(ws,'clamp.test.js'),'utf8')).toBe(testCode);
});

it.each([
  ['ask', {action:'ask',readRestriction:'user_bans_all_files',inputs:[],targets:[],verify:'none'}],
  ['inspect',{action:'inspect',targets:[],verify:'none'}],
  ['unmentioned target',{targets:['other.js']}],
  ['unmentioned source',{inputs:['private.md']}],
  ['made-up approval',{evidence:'permission granted'}],
  ['extra command',{command:'node custom.js'}],
  ['named scope cannot implicitly read a sibling test',{readRestriction:'user_bans_other_files'}],
  ['unknown verification',{verify:'trust_me'}],
] as const)('never promotes an invalid or non-edit workspace proposal into a write · %s',async(_,fields)=>{
  put('rules.md','policy note');
  put('private.md','not-referenced-content');
  put('other.js','private-module');
  put('clamp.test.js',testCode);
  const text='clamp.js 跟 rules.md 对齐一下。';
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({...fields})]:
    JSON.stringify(fileReading('clamp.js','修改负数处理'));
  const t=await run(text);
  expect(calls[0].tools).toEqual(['open_workspace']);
  expect(t?.runtime?.state).toBe('AwaitingConfirmation');
  expect(calls.some(c=>c.tools.includes('write_file'))).toBe(false);
  expect(JSON.stringify(calls)).not.toMatch(/not-referenced-content|private-module/);
  expect(commands).toEqual([]);
  expect(fs.readFileSync(path.join(ws,'clamp.js'),'utf8')).toBe('module.exports = n => n;\n');
});

it('lets the coordinator discover an unstated guide from file names without disclosing unrelated contents',async()=>{
  put('docs/returns.md','UNRELATED_RETURNS_CONTENT');
  put('clamp.test.js',testCode);
  const text='让 clamp.js 里的数值处理符合咱们项目里的约定，测试保留。';
  respond=q=>{
    if(q.tools.includes('open_workspace'))return [workspaceChoice({inputs:[],discoverGuide:true})];
    if(q.tools.includes('select_references'))return [{name:'select_references',args:{paths:['docs/guide.md']}}];
    if(q.tools.includes('write_file'))return [write('clamp.js',fixed)];
    return JSON.stringify(fileReading('clamp.js','核对规则'));
  };
  put('docs/guide.md','数值约定。负数归零，其他不变。');
  const t=await run(text);
  expect(t?.delivery?.published).toBe(true);
  expect(calls).toHaveLength(3);
  expect(JSON.stringify(calls[0])).not.toContain('docs/returns.md');
  expect(JSON.stringify(calls[1].messages)).not.toContain('数值约定');
  expect(JSON.stringify(calls[2].messages)).toContain('数值约定');
  expect(JSON.stringify(calls)).not.toContain('UNRELATED_RETURNS_CONTENT');
  expect(calls[2].writes.write_file).toEqual(['clamp.js']);
});

it('does not let project discovery override an explicit local read restriction',async()=>{
  put('clamp.test.js',testCode);
  const text='让 clamp.js 和指导文档对齐，只能读取 clamp.js。';
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    readRestriction:'user_bans_other_files',inputs:[],discoverGuide:true,
  })]:JSON.stringify(fileReading('clamp.js','核对规则'));
  const t=await run(text);
  expect(t?.runtime?.state).toBe('AwaitingConfirmation');
  expect(JSON.stringify(calls)).not.toContain('保持 CommonJS');
  expect(calls.some(q=>q.tools.includes('select_references')||q.tools.includes('write_file'))).toBe(false);
  expect(commands).toEqual([]);
});

it.each([
  ['在 ui.json 的 view 部分把 frame 里的 scale 调到 3。', 'view.frame.scale', '3', true],
  ['In ui.json adjust view.frame, setting scale to 3.', 'view.frame.scale', '3', true],
  ['In ui.json set the scale in view.frame to 3.', 'view.frame.scale', '3', false],
  ['ui.json 中 view 下 frame 的 scale 用 3。', 'scale', '3', false],
  ['ui.json 的 view.frame.scale 从 2 调到 30。', 'view.frame.scale', '3', false],
  ['ui.json 的 view.frame.scale 换成 "3"。', 'view.frame.scale', '3', false],
  ['ui.json 里只调整 view 中 frame 的 scale，改为 -3。', 'view.frame.scale', '3', false],
  ['ui.json 的 view.frame.scale 请调至 3.25。', 'view.frame.scale', '3', false],
  ['ui.json 的 view.frame.scale 改成 3，scale 改到 8。', 'view.frame.scale', '3', false],
  ['ui.json 的 view.frame.scale 或 other.frame.scale 改成 3。', 'view.frame.scale', '3', false],
  ['ui.json 的 overview 里的 frame.scale 改成 3。', 'view.frame.scale', '3', false],
  ['ui.json 的 view 下的 frame.scale 改成 3 或 4。', 'view.frame.scale', '3', false],
] as const)('binds a scalar to one existing path across prose · %s',async(text,name,value,ok)=>{
  const file='ui.json';
  const raw='{"scale":0,"view":{"frame":{"scale":2}},"other":{"frame":{"scale":0}}}\n';
  const intended=raw.replace('2','3');
  put(file,raw);
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    targets:[file],inputs:[],verify:'none',field:{name,value},
  })]:q.tools.includes('write_file')?[write(file,intended)]:JSON.stringify(fileReading(file,'改动'));
  const t=await run(text);
  expect(calls.some(q=>q.tools.includes('write_file'))).toBe(ok);
  expect(!!t?.delivery?.published).toBe(ok);
  expect(fs.readFileSync(path.join(ws,file),'utf8')).toBe(ok?intended:raw);
  if(ok) expect(t?.runtime?.executionPath).toBe('solo');
  expect(commands).toEqual([]);
});

it.each(['json','text'])('binds a semantic %s edit to an independent exact proof, then repairs accidental changes',async kind=>{
  const json=kind==='json';
  const file=json?'ui.json':'start.md';
  const raw=json?'{"view":{"scale":2},"x":10}\n':'# Welcome\r\nTap Start\r\n';
  const text=json?'ui.json 的 view.scale 以后用 3 就行。':'In start.md I would like "Begin" instead of "Start".';
  const intended=json?raw.replace('2','3'):raw.replace('Start','Begin');
  put(file,raw);
  let attempt=0;
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    targets:[file],inputs:[],verify:'none',
    ...(json?{field:{name:'view.scale',value:'3'}}:{substitution:{before:'Start',after:'Begin'}}),
  })]:q.tools.includes('write_file')?[write(file,++attempt===1?(
    json?intended.replace('10','9'):intended.replaceAll('\r\n','\n')):intended)]:
    JSON.stringify(fileReading(file,'改动'));
  const t=await run(text);
  expect(t?.delivery?.published).toBe(true);
  expect(attempt).toBe(2);
  expect(t?.runtime?.executionPath).toBe('solo');
  expect(fs.readFileSync(path.join(ws,file),'utf8')).toBe(intended);
  expect(commands).toEqual([]);
});

it.each([
  ['readme.md','readme.md 里用「本周」取代「今日」。',{substitution:{before:'今日',after:'unrequested'}}],
  ['readme.md','readme.md 里用「本周」取代「今日」。',{substitution:{before:'今日',after:'本周'}}],
  ['labels.json','labels.json 的 scale 设为 3',{field:{name:'scale',value:'35'}}],
  ['labels.json','labels.json 的 scale 设为 30',{field:{name:'scale',value:'3'}}],
  ['labels.json','labels.json 的 zoom.scale 设为 3',{field:{name:'scale',value:'3'}}],
] as const)('does not let a model invent an exact proof · %s %s',async(file,text,extra)=>{
  put(file,file.endsWith('.json')?'{"scale":1}':'今日 今日');
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    targets:[file],inputs:[],verify:'none',...extra,
  })]:JSON.stringify(fileReading(file,'改动'));
  const t=await run(text);
  expect(t?.delivery?.published).toBeFalsy();
  expect(calls.some(q=>q.tools.includes('write_file'))).toBe(false);
});

it('asks only for omitted operation arguments without rereading the user or widening file access',async()=>{
  const text='In start.md I would like "Begin" instead of "Start".';
  put('start.md','Tap Start\r\nPRIVATE_MARKER\r\n');
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    inputs:['start.md'],targets:['start.md'],verify:'related',
  })]:q.tools.includes('bind_change')?[{name:'bind_change',args:{substitution:{before:'Start',after:'Begin'}}}]:
    q.tools.includes('write_file')?[write('start.md','Tap Begin\r\nPRIVATE_MARKER\r\n')]:
      JSON.stringify(fileReading('start.md','替换'));
  const t=await run(text);
  expect(t?.delivery?.published).toBe(true);
  expect(calls).toHaveLength(3);
  expect(calls[1].tools).toEqual(['bind_change']);
  expect(JSON.stringify(calls[1])).not.toContain('PRIVATE_MARKER');
  expect(calls[2].writes.write_file).toEqual(['start.md']);
  expect(t?.stream.filter(m=>m.kind==='user')).toHaveLength(1);
});

it('can recognize an unfamiliar request to create a named entry in an empty workspace',async()=>{
  fs.rmSync(ws,{recursive:true,force:true});
  fs.mkdirSync(ws);
  const text='index.html に、貸出状況を確認できるページを用意してください。';
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    action:'project',inputs:[],targets:[],creates:['index.html'],
  })]:JSON.stringify({...fileReading('index.html','入口'),question:'需指定数据来源'});
  const t=await run(text);
  expect(t?.runtime?.state).toBe('AwaitingConfirmation');
  expect(calls[0].tools).toEqual(['open_workspace']);
  expect(db.runs.get(t!.runtime!.runId,'projectProtocol')).toBe(1);
  expect(fs.readdirSync(ws)).toEqual([]);
});

it.runIf(process.platform==='darwin').each(['js','py'])(
  'checks a prose-only contract with frozen temporary examples for %s on both versions',
  async ext=>{
    runtime=new FrankensteinOrchestrator(db,runtime.vault);
    const file='fee.'+ext,py=ext==='py';
    put('fee.md','fee(quantity) 按整件计费。前两件免收，其余每件 3 元，参数为非负整数。');
    put(file,py?'def fee(quantity): return quantity*3\n':'exports.fee = n => n*3;\n');
    const text='把 '+file+' 的计费逻辑跟 fee.md 对齐，其他文件原样保留。';
    respond=q=>{
      if(q.tools.includes('open_workspace'))return [workspaceChoice({inputs:['fee.md'],targets:[file]})];
      if(q.tools.includes('predict_values'))return [{name:'predict_values',args:{values:[0,0,3,30]}}];
      if(q.tools.includes('plan_examples'))return [{name:'plan_examples',args:{scope:'standalone',fn:'fee',cases:[
        {args:'[0]',equals:'0'},{args:'[2]',equals:'0'},{args:'[3]',equals:'3'},{args:'[12]',equals:'30'}]}}];
      if(q.tools.includes('write_file'))return [write(file,py?'def fee(quantity): return max(0,quantity-2)*3\n':'exports.fee = n => Math.max(0,n-2)*3;\n')];
      return JSON.stringify(fileReading(file,'计费规则'));
    };
    const t=(await run(text))!;
    expect(t.runtime?.executionPath).toBe('solo');
    expect(t.delivery?.published,JSON.stringify(t.runtime?.errors)).toBe(true);
    const design=calls.findIndex(q=>q.tools.includes('plan_examples'));
    expect(design).toBeGreaterThanOrEqual(0);
    expect(calls[design].tools).toEqual(['plan_examples']);
    expect(calls[design+1].tools).toEqual(['predict_values']);
    expect(calls[design+2].writes.write_file).toEqual([file]);
    expect(JSON.stringify(calls[design].messages)).not.toContain('负数返回零');
    const evidence=t.delivery!.candidates[0].evidence;
    expect(evidence.some(e=>e.ok&&e.label.includes('需求推导'))).toBe(true);
    expect(evidence.some(e=>e.ok&&e.log.includes('旧实现触发断言'))).toBe(true);
    expect(t.diffFiles.map(f=>f.path)).toEqual([file]);
    expect(fs.readdirSync(ws).some(f=>f.includes('frank'))).toBe(false);
  },20000);

it.runIf(process.platform==='darwin').each([
  ['data constraint','整理后的结果保持稳定次序；禁止修改参数对象。','standalone',true],
  ['runtime constraint','结果必须同步返回；不得执行外部命令。','standalone',true],
  ['conflicting authorization','此模块正在冻结，不准修改该源文件。','not_authorized',false],
] as const)('distinguishes contract requirements from work permissions · %s',async(_kind,clause,scope,ok)=>{
  runtime=new FrankensteinOrchestrator(db,runtime.vault);
  put('rules.md','CommonJS 导出函数 cap(n)，整数 n 大于 9 返回 9，其余原样返回。'+clause);
  put('cap.js','exports.cap=n=>n;\n');
  respond=q=>{
    if(q.tools.includes('predict_values'))return [{name:'predict_values',args:{values:[9,8,9]}}];
    if(q.tools.includes('plan_examples'))return [{name:'plan_examples',args:{scope,fn:'cap',cases:[
      {args:'[30]',equals:'9'},{args:'[8]',equals:'8'},{args:'[9]',equals:'9'}]}}];
    if(q.tools.includes('write_file'))return [write('cap.js','exports.cap=n=>Math.min(9,n);\n')];
    return JSON.stringify(fileReading('cap.js','实现上限规则'));
  };
  const t=(await run('根据 rules.md 修复 cap.js。'))!;
  expect(calls[0].tools).toEqual(['plan_examples']);
  expect(!!t.delivery?.published).toBe(ok);
  if(ok)expect(t.runtime?.executionPath).toBe('solo');
  else {
    expect(calls.some(c=>c.tools.includes('write_file'))).toBe(false);
    expect(fs.readFileSync(path.join(ws,'cap.js'),'utf8')).toEqual('exports.cap=n=>n;\n');
  }
},15000);

it.each([true,false])('fixes only invalid citation numbers on an otherwise bound edit · valid %s',async okay=>{
  put('rules.md','clamp below zero only');
  put('clamp.test.js',testCode);
  put('secret.txt','privateMarker_049');
  const text='clamp.js 按 rules.md 看齐。\n\n测试别动。';
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({sourceLines:[1,2,3]})]:
    q.tools.includes('check_workspace_refs')?[{name:'check_workspace_refs',args:{
      sourceLines:[1,3],decision:'confirm',...(okay?{}:{targets:['secret.txt']})}}]:
    q.tools.includes('write_file')?[write('clamp.js',fixed)]:JSON.stringify(fileReading('clamp.js','负数'));
  const t=await run(text);
  expect(calls[1].tools).toEqual(['check_workspace_refs']);
  expect(JSON.stringify(calls.slice(0,2))).not.toMatch(/clamp below zero|privateMarker_049|module.exports/);
  expect(calls.filter(c=>c.tools.includes('check_workspace_refs'))).toHaveLength(1);
  expect(t?.runtime?.state).toBe(okay?'Completed':'AwaitingConfirmation');
  expect(calls.some(c=>c.tools.includes('write_file'))).toBe(okay);
  expect(t?.stream.filter(m=>m.kind==='user')).toHaveLength(1);
});

it.each(['confirm','unresolved'] as const)('distinguishes an optional unbound asset from a required project input · %s',async decision=>{
  put('lib/render.js','library_contents_040');
  const text='新建 scene.html 展示数据。不得读取其他目录。lib/ 下可选用 render.js。';
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    action:'project',inputs:['lib/render.js'],targets:[],creates:['scene.html'],
  })]:q.tools.includes('check_workspace_refs')?[{name:'check_workspace_refs',args:{sourceLines:[1],decision}}]:
    JSON.stringify({...fileReading('scene.html','入口'),question:'需要明确接口'});
  const t=await run(text);
  const seen=db.runs.get<{action:string;inputs:string[]}>(t!.runtime!.runId,'workspaceAction');
  expect(calls[1].tools).toEqual(['check_workspace_refs']);
  expect(seen?.action).toBe(decision==='confirm'?'project':'ask');
  expect(seen?.inputs).toEqual([]);
  expect(JSON.stringify(calls)).not.toContain('library_contents_040');
  expect(fs.existsSync(path.join(ws,'scene.html'))).toBe(false);
});

it('keeps an explicitly missing project reference unresolved even when no local file matches',async()=>{
  const text='新建 scene.html，严格按缺失的 brief.md 来。不得读取其他目录。';
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    action:'project',inputs:['brief.md'],targets:[],creates:['scene.html'],
  })]:JSON.stringify({...fileReading('scene.html','入口')});
  const t=await run(text);
  expect(calls.some(c=>c.tools.includes('check_workspace_refs'))).toBe(false);
  expect(t?.runtime?.state).toBe('AwaitingConfirmation');
  expect(fs.existsSync(path.join(ws,'scene.html'))).toBe(false);
});

it.runIf(process.platform==='darwin').each([
  ['new js','fold.cjs','创建 fold.cjs。导出 fold(n) 返回正整数 n 的十位数字。',true],
  ['new ts','fold.ts','创建 fold.ts。导出 fold(n: number): number 返回正整数 n 的十位数字。',true],
  ['edit ts','fold.ts','修复 fold.ts 里的 fold(n: number)，返回正整数的十位数字。',false],
  ['new py','fold.py','创建 fold.py。提供 fold(n) 返回正整数 n 的十位数字。',true],
  ['inferred creation','fold.py','In fold.py, add a function fold(n) returning the tens digit of a positive integer n.',true],
  ['edit js','fold.cjs','把 fold.cjs 的 fold(n) 修改为取正整数 n 的十位数字。',false],
  ['scoped edit','fold.cjs','fold.cjs 里 fold(n) 得取正整数 n 的十位数字才对，帮我弄好。',false],
  ['scoped create','fold.cjs','给我一份 fold.cjs，导出 fold(n) 返回正整数 n 的十位数字。',true],
] as const)('verifies a function named in the user request with no tests or reference files · %s',
  async(_,file,text,creating)=>{
    runtime=new FrankensteinOrchestrator(db,runtime.vault);
    const py=file.endsWith('.py');
    const ts=file.endsWith('.ts');
    if(!creating)put(file,ts?'export const fold = (n: number) => n % 10;\n':'exports.fold = n => n % 10;\n');
    put('other.md','unrelatedText913');
    respond=q=>{
      if(q.tools.includes('open_workspace'))return [workspaceChoice(creating?
        {action:'project',inputs:[],targets:[],creates:[file]}:{inputs:[],targets:[file]})];
      if(q.tools.includes('predict_values'))return [{name:'predict_values',args:{values:[0,9,6]}}];
      if(q.tools.includes('plan_examples'))return [{name:'plan_examples',args:{scope:'standalone',fn:'fold',
        ...(_==='inferred creation'?{disposition:'new_module'}:{}),cases:[
        {args:'[1]',equals:'0'},{args:'[99]',equals:'9'},{args:'[167]',equals:'6'}]}}];
      if(q.tools.includes('write_file'))return [write(file,py?'def fold(n): return (n//10)%10\n':ts?'export function fold(n: number): number { return Math.floor(n/10)%10 }\n':'exports.fold = n => Math.floor(n/10)%10;\n')];
      return JSON.stringify({...fileReading(file,'确认接口'),question:'确认接口'});
    };
    const t=(await run(text))!;
    expect(t.runtime?.executionPath).toBe('solo');
    expect(t.delivery?.published,JSON.stringify(t.runtime?.errors)).toBe(true);
    const before=calls.findIndex(q=>q.tools.includes('plan_examples'));
    expect(before).toBeGreaterThanOrEqual(0);
    if(_==='inferred creation')expect(before).toBe(0);
    expect(calls[before+1].tools).toEqual(['predict_values']);
    expect(calls[before+2].writes.write_file).toEqual([file]);
    expect(JSON.stringify(calls)).not.toContain('unrelatedText913');
    const proof=t.delivery!.candidates[0].evidence;
    expect(proof.some(e=>e.ok&&e.log.includes(creating?'加载了新模块':'旧实现触发断言'))).toBe(true);
    expect(t.diffFiles.map(f=>f.path)).toEqual([file]);
    expect(fs.readdirSync(ws).some(f=>f.includes('frank'))).toBe(false);
  },20000);

it.each(['not_authorized','needs_project','other_name'])('does not create an unbound new module for %s',async mode=>{
  const file='invoice.js';
  respond=q=>q.tools.includes('plan_examples')?[{name:'plan_examples',args:{
    scope:mode==='other_name'?'standalone':mode,fn:'tax',cases:[
      {args:'[0]',equals:'0'},{args:'[1]',equals:'1'},{args:'[2]',equals:'2'}]}}]:
    JSON.stringify({...fileReading(file,'确认接口'),question:'确认接口'});
  const t=(await run('创建 invoice.js。导出 total(n) 计算合计。'))!;
  expect(calls.some(q=>q.tools.includes('plan_examples'))).toBe(true);
  expect(t.delivery?.published).not.toBe(true);
  expect(calls.some(q=>q.tools.includes('write_file'))).toBe(false);
  expect(fs.existsSync(path.join(ws,file))).toBe(false);
});

it.each(['product_only','development','unclear','invalid'])('separates guide restrictions from existing test permissions · %s',async meaning=>{
  put('rules.md',meaning==='product_only'?'负数取零。不能修改输入参数。':'负数取零。禁止写入源代码。');
  put('clamp.test.js',testCode);
  put('untouched.js','unrelated_private_file');
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({})]:
    q.tools.includes('interpret_constraints')?[{name:'interpret_constraints',args:{r1:meaning==='product_only'?'input':meaning}}]:
    q.tools.includes('write_file')?[write('clamp.js',fixed)]:JSON.stringify({...fileReading('clamp.js','确认范围'),question:'确认范围'});
  const t=await run('clamp.js 应该跟 rules.md 一样，用现成的测试。');
  const checks=calls.filter(q=>q.tools.includes('interpret_constraints'));
  expect(checks).toHaveLength(1);
  expect(JSON.stringify(checks)).not.toMatch(/module.exports|unrelated_private_file|用现成的测试/);
  expect(calls.some(q=>q.tools.includes('write_file'))).toBe(meaning==='product_only');
  expect(commands.length>0).toBe(meaning==='product_only');
  if(meaning==='product_only'){
    expect(t?.runtime?.executionPath).toBe('solo');
    expect(t?.delivery?.published).toBe(true);
    expect(fs.readFileSync(path.join(ws,'clamp.test.js'),'utf8')).toBe(testCode);
  }
});

it.each(['existing_required','unsure','missing','other'])('does not infer a fresh module from an instruction that needs an existing one · %s',async disposition=>{
  const file='packing.py';
  respond=q=>q.tools.includes('plan_examples')?[{name:'plan_examples',args:{
    scope:'standalone',fn:'size',...(disposition==='missing'?{}:{disposition}),cases:[
      {args:'[1]',equals:'0'},{args:'[2]',equals:'1'},{args:'[8]',equals:'2'}]}}]:
    JSON.stringify({...fileReading(file,'需要旧实现'),question:'需要旧实现'});
  const t=await run('In packing.py, update size(x) to preserve the previous behavior for all old inputs.');
  expect(calls[0].tools).toEqual(['plan_examples']);
  expect(calls.filter(c=>c.tools.includes('open_workspace'))).toHaveLength(0);
  expect(calls.some(c=>c.tools.includes('write_file'))).toBe(false);
  expect(fs.existsSync(path.join(ws,file))).toBe(false);
  expect(t?.delivery?.published).not.toBe(true);
});

it('passes the end of a long authorized specification to both readers without exposing neighboring files',async()=>{
  put('source.md',Array(1300).fill('rule data reference 11112222').join('\n')+'\nexplicit_rule_ending');
  put('ignored.md','ignored_policy_from_neighbor');
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    action:'inspect',inputs:['source.md'],targets:[],verify:'none',readRestriction:'user_bans_other_files',
  })]:JSON.stringify({...fileReading('clamp.js','确认输入'),question:'确认输入'});
  await run('请只读 source.md 并归纳规则。不要打开其他文件。');
  const readings=calls.filter(c=>c.messages[0].content.includes('需求助手'));
  expect(readings).toHaveLength(2);
  for(const reader of readings){
    expect(JSON.stringify(reader.messages)).toContain('explicit_rule_ending');
    expect(JSON.stringify(reader.messages)).not.toContain('ignored_policy_from_neighbor');
  }
  expect(calls.some(c=>c.tools.includes('write_file'))).toBe(false);
});

it.runIf(process.platform==='darwin').each(['paired', 'inferred'] as const)('routes one fully readable module by scope and real context capacity · %s',async kind=>{
  const pad=Array.from({length:830},(_,i)=>'// documented field '+i+'\n').join('');
  const text='修复 clamp.js 的 clamp(n)，负数返回零，正数和零不变。';
  put('clamp.js',pad+'// MODULE_END_NOTICE\nexports.clamp = n => n;\n');
  if(kind==='paired')put('clamp.test.js',pad+"// TEST_END_NOTICE\nconst {clamp}=require('./clamp.js');require('node:assert/strict').equal(clamp(-3),0);");
  runtime=new FrankensteinOrchestrator(db,runtime.vault);
  respond=q=>{
    if(q.tools.includes('predict_values'))return [{name:'predict_values',args:{values:[0,0,11]}}];
    if(q.tools.includes('plan_examples'))return [{name:'plan_examples',args:{scope:'standalone',fn:'clamp',
      cases:[{args:'[-3]',equals:'0'},{args:'[0]',equals:'0'},{args:'[11]',equals:'11'}]}}];
    if(q.tools.includes('write_file'))return [write('clamp.js',pad+'// MODULE_END_NOTICE\nexports.clamp = n => Math.max(0,n);\n')];
    return JSON.stringify({...fileReading('clamp.js','确认接口'),question:'确认接口'});
  };
  const t=(await run(text))!;
  expect(t.runtime?.executionPath).toBe('solo');
  expect(calls).toHaveLength(kind==='paired'?1:3);
  for (const q of calls) expect(q.messages.some(m=>m.content.includes('MODULE_END_NOTICE'))).toBe(!q.tools.includes('predict_values'));
  if(kind==='paired')expect(JSON.stringify(calls)).toContain('TEST_END_NOTICE');
  expect(t.delivery?.published).toBe(true);
  expect(calls.at(-1)?.writes.write_file).toEqual(['clamp.js']);
});

it('will not authorize an edit using only the start of a large module',async()=>{
  put('clamp.js','// start\n'.repeat(2001)+'// END\nmodule.exports = n => n;\n');
  put('clamp.test.js',testCode);
  respond=()=>JSON.stringify({...fileReading('clamp.js','明确需求'),question:'明确需求'});
  const t=await run('修复 clamp.js 里的负数处理。');
  expect(t?.runtime?.executionPath).not.toBe('solo');
  expect(calls.some(q=>q.tools.includes('write_file'))).toBe(false);
  expect(t?.delivery?.published).not.toBe(true);
});

it.runIf(process.platform === 'darwin').each([
  ['js', 'preserve'], ['py', 'preserve'], ['ts', 'change'], ['js', 'invented'], ['py', 'unclear'],
] as const)('independently resolves a public return type conflict before writing · %s %s', async (ext, decision) => {
  runtime = new FrankensteinOrchestrator(db, runtime.vault);
  const file = 'terms.' + ext;
  const py = ext === 'py';
  const code = (value: string) => py ? 'def terms(x): return ' + value + '\n'
    : (ext === 'ts' ? 'export const terms=(x: number)' : 'exports.terms=x') + '=>' + value + ';\n';
  const original = code('[x]');
  put(file, original);
  put('other.md', 'DO_NOT_SEND_THIS');
  const change = decision === 'change';
  const basis = '返回一个整数';
  const text = '修改 ' + file + ' 中的 terms(x)，' + (change ? basis + '，值为 x 的两倍。' : '返回 x 和其两倍构成的序列。');
  const answers = [0, 2, 5].map(x => JSON.stringify(change ? x * 2 : [x, x * 2]));
  respond = q => {
    if (q.tools.includes('open_workspace')) return [workspaceChoice({inputs: [], targets: [file]})];
    if (q.tools.includes('plan_examples')) return [{name: 'plan_examples', args: { scope: 'standalone', fn: 'terms',
      cases: [0, 2, 5].map((x, i) => ({args: JSON.stringify([x]), equals: change ? answers[i] : '9001'})),
    }}];
    if (q.tools.includes('verify_returns')) return [{name: 'verify_returns', args: {
      policy: decision === 'invented' ? 'change' : decision,
      sourceLines: decision === 'invented' ? [2] : change ? [1] : [],
      results: decision === 'invented' ? ['9001','9001','9001'] : answers,
    }}];
    if (q.tools.includes('write_file')) return [write(file, code(change ? 'x*2' :
      calls.some(c => c.tools.includes('verify_returns')) ? '[x,x*2]' : '9001'))];
    return JSON.stringify({...fileReading(file, '确认范围'),question: '确认范围'});
  };
  const task = (await run(text))!;
  const reread = calls.filter(q => q.tools.includes('verify_returns'));
  expect(reread).toHaveLength(1);
  expect(reread[0].tools).toEqual(['verify_returns']);
  expect(JSON.stringify(reread)).toContain('array');
  expect(JSON.stringify(reread)).not.toMatch(/9001|DO_NOT_SEND_THIS/);
  const valid = change || decision === 'preserve';
  expect(calls.some(q => q.tools.includes('write_file'))).toBe(valid);
  expect(!!task.delivery?.published).toBe(valid);
  expect(fs.readFileSync(path.join(ws, file), 'utf8')).toBe(valid ? code(change ? 'x*2' : '[x,x*2]') : original);
  if (valid) {
    const writeIndex = calls.findIndex(c => c.tools.includes('write_file'));
    expect(writeIndex).toBeGreaterThan(calls.indexOf(reread[0]));
    expect(JSON.stringify(calls[writeIndex].messages)).not.toContain('9001');
    expect(task.delivery?.candidates[0].evidence.some(e => e.ok && e.log.includes('旧实现触发断言'))).toBe(true);
  }
}, 20000);

it.runIf(process.platform === 'darwin').each(['js','py'])(
  'detects changes to input structures separately from return values in %s', async ext => {
    const { Snapshots } = await import('../../server/snapshots');
    const file = 'order.' + ext;
    const src = (body: string) => ext === 'js' ? 'exports.order = xs => {' + body + '};\n' : 'def order(xs): ' + body + '\n';
    put(file, src('xs.sort(); return xs'));
    const pool = new Snapshots(ws);
    const ctx = {
      workspacePath: ws, mode: 'frankenstein' as const, activeTier: 'turbo' as const,
      vault: runtime.vault, rules: [], roleTitle: 'test', modelName: 'test',
      taskApprovedResources: new Set<string>(), signal: new AbortController().signal,
      requestPermission: async () => false, touchedFiles: new Set<string>(),
    };
    const sample = {file, fn: 'order', args: [[3,1,2]], equals: [1,2,3]};
    try {
      const rows = [{...sample, unchangedInputs: true as const}];
      expect((await runModuleCases([sample], pool, undefined, ctx)).ok).toBe(true);
      const baseline = await runModuleCases(rows, pool, undefined, ctx, 'baseline');
      expect(baseline.ok).toBe(false);
      expect(baseline).toMatchObject({baseline:{kinds:['array'], differs:true,revision: pool.revision}});
      const candidate = pool.fork();
      fs.writeFileSync(path.join(candidate,file), src(ext === 'js' ? 'return xs.slice().sort()' : 'return sorted(xs)'));
      const green = await runModuleCases(rows, pool, candidate, ctx, 'derived');
      expect(green.ok).toBe(true);
      expect(green).not.toHaveProperty('baseline');
      expect(parseModuleCases([{...sample, unchangedInputs:'yes'}],[file])).toBeUndefined();
      expect(rows[0].args).toEqual([[3,1,2]]);
    } finally {
      pool.close();
    }
  }, 15000);

it.runIf(process.platform === 'darwin').each([
  ['不要修改 xs。', true,true], ['Do not modify xs.',true,true],
  ['不要修改 xs。',false,false], ['不要修改 sort.js。',true,false], ['Do not modify xs. Do not change files.',true,false]
] as const)('honors a named non-mutation clause only with an independent executable input guard · %s %s',
  async(clause,guard,allowed)=>{
    runtime=new FrankensteinOrchestrator(db,runtime.vault);
    const file='sort.js';
    const src='exports.order = xs => xs.sort();\n';
    const code='exports.order = xs => xs.slice().sort();\n';
    put(file,src);
    respond=q=>{
      if(q.tools.includes('open_workspace'))return [workspaceChoice({inputs:[],targets:[file]})];
      if(q.tools.includes('predict_values'))return [{name:'predict_values',args:{values:[[2,4],[],[0,1,1]]}}];
      if(q.tools.includes('plan_examples'))return [{name:'plan_examples',args:{
        scope:'standalone',fn:'order',unchangedInputs:guard,
        cases:[[4,2],[],[1,1,0]].map(a=>({args:JSON.stringify([a]),equals:JSON.stringify(a.slice().sort())})),
      }}];
      if(q.tools.includes('write_file'))return [write(file,code)];
      return JSON.stringify({...fileReading(file,'核对范围'),question:'核对范围'});
    };
    const t=await run('修改 sort.js 中的 order(xs)，返回按升序排列的全新数组。'+clause);
    expect(calls.some(q=>q.tools.includes('write_file'))).toBe(allowed);
    expect(!!t?.delivery?.published).toBe(allowed);
    if(allowed) expect(t?.runtime?.executionPath).toBe('solo');
    expect(fs.readFileSync(path.join(ws,file),'utf8')).toBe(allowed?code:src);
  },15000);

it.runIf(process.platform === 'darwin').each([false,true])('uses the complete request to scope a single public interface regardless of prose length · hold %s',async hold=>{
  runtime=new FrankensteinOrchestrator(db,runtime.vault);
  const file='tags.js';
  const doc=Array.from({length:70},(_,i)=>'编号 '+(i+1)+' 为合法输入，默认返回对应的编号。').join('\n');
  const request='修复 tags.js 中的 tag(n)。\n'+doc+'\n边界修订，编号 70 的结果是 101。'+(hold?'先别修改文件。':'');
  put(file,'exports.tag=n=>n;\n');
  respond=q=>{
    if(q.tools.includes('open_workspace'))return [workspaceChoice({action:hold?'ask':'edit',inputs:[],targets:hold?[]:[file]})];
    if(q.tools.includes('predict_values'))return [{name:'predict_values',args:{values:[1,32,101]}}];
    if(q.tools.includes('plan_examples'))return [{name:'plan_examples',args:{
      scope:'standalone',fn:'tag',cases:[1,32,70].map(n=>({args:JSON.stringify([n]),equals:String(n===70?101:n)})),
    }}];
    if(q.tools.includes('write_file'))return [write(file,'exports.tag=n=>n===70?101:n;\n')];
    return JSON.stringify({...fileReading(file,'核对范围'),question:'核对范围'});
  };
  const t=await run(request);
  expect(calls.some(c=>c.tools.includes('write_file'))).toBe(!hold);
  expect(!!t?.delivery?.published).toBe(!hold);
  if(!hold) {
    expect(t?.runtime?.executionPath).toBe('solo');
    for(const tool of ['plan_examples','write_file']){
      const call=calls.find(c=>c.tools.includes(tool));
      expect(JSON.stringify(call?.messages)).toContain('边界修订，编号 70 的结果是 101。');
    }
  }
},15000);

it.each([
  ['guide.md','Change "Before" to "After" in guide.md.','Before\n','After\n'],
  ['layout.json','Update layout.json so view.level is 6.','{"view":{"level":3}}\n','{"view":{"level":6}}\n'],
  ['主题.json','修改 主题.json，把 view.level 设成 6。','{"view":{"level":3}}\n','{"view":{"level":6}}\n'],
  ['读我.md','修改 读我.md，将「Before」换成「After」。','Before\n','After\n'],
] as const)('asks for exact operands when an edit verb alone would have skipped tool selection · %s',
  async(file,text,original,expected)=>{
    put(file,original);put('not-a-reference.md','NEVER_SEND_THIS');
    const action=file.endsWith('.json')?{field:{name:'view.level',value:'6'}}:
      {substitution:{before:'Before',after:'After'}};
    respond=q=>{
      if(q.tools.includes('open_workspace'))return [workspaceChoice({inputs:[],targets:[file],verify:'none',...action})];
      if(q.tools.includes('write_file'))return [write(file,expected)];
      return JSON.stringify({...fileReading(file,'确认范围'),question:'确认范围'});
    };
    const t=await run(text);
    expect(calls[0].tools).toEqual(['open_workspace']);
    expect(calls.filter(c=>c.tools.includes('open_workspace'))).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain('NEVER_SEND_THIS');
    expect(t?.runtime?.executionPath).toBe('solo');
    expect(t?.delivery?.published).toBe(true);
    expect(fs.readFileSync(path.join(ws,file),'utf8')).toBe(expected);
    expect(commands).toEqual([]);
  });

it.each([
 'Before editing ask for approval. Change "A" to "B" in prose.md.',
 'Change "A" to "B" in prose.md, but wait.',
 '请先确认再把 prose.md 中的「A」换成「B」。',
 'Do not edit prose.md. Show "A" and "B".',
])('keeps the unquoted consent conditions even when the exact operands are known · %s',async request=>{
  put('prose.md','A\n');
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    inputs:[],targets:['prose.md'],verify:'none',substitution:{before:'A',after:'B'},
  })]:JSON.stringify({...fileReading('prose.md','确认范围'),question:'确认范围'});
  const task=await run(request);
  expect(task?.delivery?.published).not.toBe(true);
  expect(calls.some(c=>c.tools.includes('write_file'))).toBe(false);
  expect(fs.readFileSync(path.join(ws,'prose.md'),'utf8')).toBe('A\n');
});

it.runIf(process.platform === 'darwin').each(['second', 'first', 'unresolved', 'malformed'])(
  'settles independent value disagreements before any implementation · %s', async winner => {
    runtime = new FrankensteinOrchestrator(db, runtime.vault);
    const file = 'offset.js';
    const original = 'exports.offset = n => n + 100003;\n';
    const code = 'exports.offset = n => n + 7;\n';
    put(file, original);
    const okay = winner === 'first' || winner === 'second';
    let predictions = 0;
    respond = q => {
      if (q.tools.includes('plan_examples')) return [{ name: 'plan_examples', args: {
        scope: 'standalone', fn: 'offset', unchangedInputs: true,
        cases: [1, 3, 8].map(n => ({ args: JSON.stringify([n]), equals: String(n === 3 && winner !== 'first' ? 900127 : n+7) })),
      } }];
      if (q.tools.includes('predict_values')) {
        predictions++;
        const values = winner === 'malformed' ? [8] : [8,winner === 'first'?900127:10,15];
        return [{ name: 'predict_values', args: { values } }];
      }
      if (q.tools.includes('draft_reference')) {
        const wrong = winner === 'unresolved' && ++predictions === 2;
        return [{name:'draft_reference',args:{source:wrong ? 'module.exports = n => 5;' : 'module.exports = n => n + 7;'}}];
      }
      if (q.tools.includes('write_file')) return [write(file,code)];
      return JSON.stringify({ ...fileReading(file, '确认函数需求'), question: '确认需求' });
    };
    const task = (await run('修复 offset.js 中 offset(n) 的实现，返回整数 n 加七。'))!;
    const predictionsMade = calls.filter(q=>q.tools.includes('predict_values') || q.tools.includes('draft_reference'));
    expect(predictionsMade).toHaveLength(winner === 'malformed' ? 1 : winner === 'unresolved' ? 3 : 2);
    for (const q of predictionsMade.slice(1))expect(JSON.stringify(q.messages)).not.toContain('"args"');
    expect(JSON.stringify(predictionsMade)).not.toMatch(/100003|900127|exports\.offset/);
    expect(calls.some(q=>q.tools.includes('write_file'))).toBe(okay);
    expect(!!task.delivery?.published).toBe(okay);
    expect(fs.readFileSync(path.join(ws,file),'utf8')).toBe(okay ? code : original);
    if (okay) {
      expect(calls.findIndex(q=>q.tools.includes('write_file'))).toBeGreaterThan(calls.indexOf(predictionsMade[1]));
      const evidence = task.delivery!.candidates[0].evidence;
      const log = evidence.find(e=>e.ok && e.label.includes('需求推导'))?.log;
      expect(log).toContain('unchangedInputs');
      expect(log).not.toContain('900127');
      expect(task.delivery!.candidates).toHaveLength(1);
    }
  });

it.runIf(process.platform === 'darwin')('independently resolves disputed values even after the new return type was authorized', async () => {
  runtime = new FrankensteinOrchestrator(db,runtime.vault);
  const file = 'range.js';
  put(file,'exports.inside = n => String(n);\n');
  respond = q => {
    if (q.tools.includes('open_workspace')) return [workspaceChoice({inputs:[],targets:[file]})];
    if (q.tools.includes('plan_examples')) return [{ name: 'plan_examples', args: {
      scope:'standalone',fn:'inside',cases:[{args:[3],equals:false},{args:[4],equals:true},{args:[5],equals:false}],
    } }];
    if (q.tools.includes('verify_returns')) return [{name:'verify_returns',
      args:{policy:'change',sourceLines:[1],values:[false,true,true]}}];
    if (q.tools.includes('draft_reference')) return [{name:'draft_reference',args:{source:'module.exports = n => n >= 4 && n < 5;'}}];
    if (q.tools.includes('write_file'))return [write(file,'exports.inside = n => n >= 4 && n < 5;\n')];
    return JSON.stringify(fileReading(file,'函数范围'));
  };
  const t=await run('修改 range.js 的 inside(n)，现在返回布尔值，判断整数 n 是否属于左闭右开区间 [4,5)。');
  expect(calls.filter(c=>c.tools.includes('draft_reference'))).toHaveLength(1);
  expect(t?.delivery?.published).toBe(true);
  expect(t?.delivery?.candidates).toHaveLength(1);
});

it.runIf(process.platform==='darwin').each(['js','py'])(
  'runs a separate deterministic reference without workspace content for %s', async ext => {
    const { referenceOutputs } = await import('../../server/referenceCheck');
    put('only-here.txt','private example');
    const file = 'target.'+ext;
    const js = ext==='js';
    const refs = [0,1,4].map(x=>({file,fn:'foo',args:[x],equals:'not shared'}));
    const code = js ? "if(require('node:fs').existsSync('only-here.txt'))throw Error(); module.exports = x => ({val:x+1});"
      : "from pathlib import Path\nassert not Path('only-here.txt').exists()\ndef solve(x): return {'val': x+1}\n";
    const ctx = {
      workspacePath: ws, mode:'frankenstein' as const, activeTier:'turbo' as const, vault:runtime.vault,
      rules:[], roleTitle:'test', modelName:'test', taskApprovedResources:new Set<string>(),
      signal:new AbortController().signal,touchedFiles:new Set<string>(),requestPermission:async()=>false,
    };
    const original=fs.readdirSync(ws);
    const result=await referenceOutputs(refs,code,ctx);
    expect(result).toEqual([{val:1},{val:2},{val:5}]);
    const named=js?'exports.foo = x => x + 1;':'def foo(x): return x+1';
    expect(await referenceOutputs(refs,named,ctx)).toEqual([1,2,5]);
    const different=js?'exports.bar = x => x + 1;':'def bar(x): return x+1';
    expect(await referenceOutputs(refs,different,ctx)).toBeUndefined();
    expect(await referenceOutputs(refs,js?'let i=0;module.exports=x=>++i;':'i=0\ndef solve(x):\n global i\n i+=1\n return i',ctx)).toBeUndefined();
    expect(await referenceOutputs(refs,js?'module.exports=()=>undefined;':'def solve(x): return float("inf")',ctx)).toBeUndefined();
    expect(await referenceOutputs(refs,code,{...ctx,activeTier:'review'})).toBeUndefined();
    expect(fs.readdirSync(ws)).toEqual(original);
  });

it.runIf(process.platform === 'darwin').each(['named','directory','discover','unapproved','exception','skip','partial','uncovered','already-green','product','development','embedded','unsure-command'])(
  'confines a coordinated small fix to one demonstrated suite · %s', async mode=>{
    runtime = new FrankensteinOrchestrator(db,runtime.vault);
    const discover = mode==='discover'||mode==='unapproved';
    const targets=['lib/input.js','lib/output.js'];
    put(targets[0],'exports.inc = n => n;\n');
    put(targets[1],mode==='exception'
      ? 'exports.run = n => { const r = require("./input").inc(n); if (r !== n) throw Error("changed"); return r; };\n'
      : 'exports.run = n => require("./input").inc(n);\n');
    const constraint = mode==='development' ? 'Do not change the code yet.' : mode==='product' ? 'Do not change n.' : '';
    put('guide.md','lib/input.js 导出 inc(n)，返回整数 n 加一。\nlib/output.js 的 run(n) 调用 inc(n)，把返回的数字转成字符串。' + constraint);
    const check = mode==='already-green'?'3':mode==='uncovered'?"4":"'4'";
    put('suite.test.js','require("node:assert/strict").equal(require("./lib/output").run(3),'+check+');\n');
    put('other.data','must_not_be_read');
    respond=q=>{
      if(q.tools.includes('select_references'))return [{name:'select_references',args:{paths:['guide.md']}}];
      if(q.tools.includes('open_workspace')) return [workspaceChoice({action:mode==='unapproved'?'ask':'edit',
        inputs:[],targets:[],verify:'command_literal',discoverGuide:true})];
      if(q.tools.includes('interpret_constraints'))return [{name:'interpret_constraints',args:{r1:mode==='product'?'argument:n':'development'}}];
      if(q.tools.includes('confirm_joint_edit'))return [{name:'confirm_joint_edit',args:{
        decision:mode==='skip'?'hold':'together',targets:mode==='partial'?targets.slice(1):targets,
        ...(mode==='embedded'?{verification:'exact'}:mode==='unsure-command'?{verification:'unclear'}:{}),
      }}];
      if(q.tools.includes('write_file'))return [
        write(targets[0],'exports.inc = n => n+1;\n'),
        write(targets[1],mode==='uncovered'?'exports.run = n => 4;\n':'exports.run = n => String(require("./input").inc(n));\n'),
      ];
      return JSON.stringify({...fileReading(targets[0],'确认范围'),question:'确认范围'});
    };
    const target = mode==='directory'?'lib 目录里的所有模块':targets.join(' 和 ');
    const suffix=mode==='embedded'||mode==='unsure-command'?' 作为验收。':'。';
    const t=(await run(discover?'照着随附约定修复 lib 目录内的全部模块，运行 node --test。':'按照 guide.md 修复 '+target+'，运行 node --test'+suffix))!;
    expect(calls[0].tools).toEqual([discover?'open_workspace':constraint?'interpret_constraints':'confirm_joint_edit']);
    if(mode==='unapproved')expect(calls.some(c=>c.tools.includes('confirm_joint_edit'))).toBe(false);
    const ok=['named','directory','exception','product','discover','embedded'].includes(mode);
    expect(!!t.delivery?.published).toBe(ok);
    if(ok || mode==='uncovered'){
      expect(t.runtime?.executionPath).toBe('solo');
      expect(calls.find(c=>c.tools.includes('write_file'))?.writes.write_file?.sort()).toEqual(targets);
      expect(JSON.stringify(calls)).not.toContain('must_not_be_read');
      expect(calls.filter(c=>c.tools.includes('write_file'))).toHaveLength(1);
      const evidence=t.delivery?.candidates[0]?.evidence;
      expect(evidence?.some(e=>e.kind==='workflow' && e.label==='联合测试覆盖' && e.ok===ok)).toBe(true);
    }else expect(calls.some(c=>c.tools.includes('write_file'))).toBe(false);
    expect(fs.readFileSync(path.join(ws,targets[0]),'utf8')).toContain(ok?'n+1;':'n;');
  },20000);

it.runIf(process.platform==='darwin').each(['valid','repeat','scope','deny'])(
  'lets the model correct malformed inferred examples without changing scope · %s',async mode=>{
    runtime=new FrankensteinOrchestrator(db,runtime.vault);
    const file='step.js';
    put(file,'exports.advance = n => n;\n');
    const cases=[{args:[0],equals:1},{args:[1],equals:2},{args:[3]}];
    respond=q=>{
      if(q.tools.includes('plan_examples'))return [{name:'plan_examples',args:{
        fn:'advance',scope:mode==='deny'?'not_authorized':'standalone',cases,
      }}];
      if(q.tools.includes('correct_examples'))return [{name:'correct_examples',args:{
        ...(mode==='scope'?{fn:'another'}:{}),
        cases:mode==='repeat'?cases:[...cases.slice(0,2),{args:[3],equals:4}],
      }}];
      if(q.tools.includes('predict_values'))return [{name:'predict_values',args:{values:[1,2,4]}}];
      if(q.tools.includes('write_file'))return [write(file,'exports.advance = n => n+1;\n')];
      return JSON.stringify({...fileReading(file,'确定范围'),question:'请确认范围'});
    };
    const result=await run('修复 step.js 的 advance(n)，返回整数 n 加一的结果。');
    expect(calls.filter(c=>c.tools.includes('correct_examples'))).toHaveLength(mode==='deny'?0:1);
    expect(calls.some(c=>c.tools.includes('write_file'))).toBe(mode==='valid');
    expect(!!result?.delivery?.published).toBe(mode==='valid');
  });

it.runIf(process.platform==='darwin').each(['product_only','development','unclear','wrong subject','missing restriction','wrong parameter'])(
  'distinguishes a negative data requirement from an edit prohibition with a named parameter · %s', async meaning=>{
    runtime=new FrankensteinOrchestrator(db,runtime.vault);
    put('norm.js','exports.reverse=items=>items.reverse();\n');
    respond=q=>{
      if(q.tools.includes('open_workspace'))return [workspaceChoice({inputs:[],targets:['norm.js']})];
      if(q.tools.includes('interpret_constraints')){
        const r1=meaning==='development'||meaning==='unclear'?meaning:'result';
        const r2=meaning==='wrong subject'?'input':meaning==='wrong parameter'?'argument:other':'argument:items';
        return [{name:'interpret_constraints',args:meaning==='missing restriction'?{r2}:{r1,r2}}];
      }
      if(q.tools.includes('plan_examples'))return [{name:'plan_examples',args:{
        fn:'reverse',scope:'standalone',unchangedInputs:true,
        cases:[{args:[[]],equals:[]},{args:[[1]],equals:[1]},{args:[[1,2]],equals:[2,1]}],
      }}];
      if(q.tools.includes('predict_values'))return [{name:'predict_values',args:{values:[[],[1],[2,1]]}}];
      if(q.tools.includes('write_file'))return [write('norm.js','exports.reverse=items=>items.slice().reverse();\n')];
      return JSON.stringify({...fileReading('norm.js','确定范围'),question:'确认范围'});
    };
    const task=await run('In norm.js update reverse(items) to return all items in reverse order without losing duplicates. Do not modify items.');
    expect(calls.filter(c=>c.tools.includes('interpret_constraints'))).toHaveLength(1);
    expect(calls.filter(c=>c.tools.includes('write_file'))).toHaveLength(meaning==='product_only'?1:0);
    expect(!!task?.delivery?.published).toBe(meaning==='product_only');
  });

it.runIf(process.platform==='darwin').each(['match','wrong example','unavailable','restricted','split','quota'])(
  'checks independent executable expectations without seeing the candidate or the guessed outputs · %s',async variant=>{
    const [m,...rest]=db.getModels();
    db.saveModels([{...m,inputPricePer1M:0,outputPricePer1M:0,maxConcurrency:4},...rest]);
    runtime = new FrankensteinOrchestrator(db,runtime.vault);
    put('clocks.js','exports.doubled=n=>n-2307;\n');
    let sent=0;
    respond=q=>{
      if(q.tools.includes('plan_examples'))return [{name:'plan_examples',args:{
        scope:variant==='restricted'?'not_authorized':'standalone',fn:'doubled',cases:[
          {args:[0],equals:0},{args:[2],equals:4},
          {args:[8791],equals:['wrong example','split'].includes(variant)?12345:17582},
        ],
      }}];
      if(q.tools.includes('draft_reference')){
        expect(JSON.stringify(q.messages)).not.toMatch(/2307|8791|12345|17582|exports.doubled/);
        ++sent;
        return [{name:'draft_reference',args:{
          source:variant==='unavailable'?'':variant==='split'&&sent>1?'module.exports=n=>n*9':'module.exports=n=>n+n',
        }}];
      }
      if(q.tools.includes('predict_values'))return [{name:'predict_values',args:{values:[0,4,17582]}}];
      if(q.tools.includes('write_file')){
        expect(JSON.stringify(q.messages)).not.toMatch(/module.exports=n=>n\+n|8791|12345|17582/);
        return [write('clocks.js','exports.doubled=n=>n*2;\n')];
      }
      return JSON.stringify({...fileReading('clocks.js','范围'),question:'需要复核'});
    };
    const done=await run('Update clocks.js so doubled(n) returns twice the integer n.',variant==='quota'?{tokenLimit:400000}:undefined);
    const allow=!['restricted','split'].includes(variant);
    expect(!!done?.delivery?.published,JSON.stringify(done?.runtime?.errors)).toBe(allow);
    expect(calls.some(c=>c.tools.includes('write_file'))).toBe(allow);
    expect(sent).toBe(variant==='quota'?0:['wrong example','split'].includes(variant)?2:1);
    expect(calls.filter(c=>c.tools.includes('predict_values'))).toHaveLength(['unavailable','quota'].includes(variant)?1:0);
    if(allow) expect(done?.runtime?.executionPath).toBe('solo');
  });

it.each(['按 limits.md 和 policy.txt 修改 clamp.js。','Update clamp.js following limits.md and policy.txt.'])(
  'lets the workspace tool bind all references when an ordinary edit verb cannot determine the scope · %s',async request=>{
    put('limits.md','lower_bound_token: negative inputs must be clamped to zero');
    put('policy.txt','identity_token: retain positive integers as is');
    put('clamp.test.js',testCode);
    put('different.md','different-guide-not-requested');
    respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({inputs:['limits.md','policy.txt']})]:
      q.tools.includes('write_file')?[write('clamp.js',fixed)]:JSON.stringify({...fileReading('clamp.js','修改负数处理'),question:'目标未核实'});
    const t=await run(request);
    expect(calls[0].tools).toEqual(['open_workspace']);
    expect(JSON.stringify(calls[0].messages)).not.toMatch(/lower_bound_token|identity_token|different-guide-not-requested/);
    expect(calls).toHaveLength(2);
    expect(calls[1].writes.write_file).toEqual(['clamp.js']);
    expect(JSON.stringify(calls[1].messages)).toContain('lower_bound_token');
    expect(JSON.stringify(calls[1].messages)).toContain('identity_token');
    expect(JSON.stringify(calls[1].messages)).not.toContain('different-guide-not-requested');
    expect(t?.runtime?.executionPath).toBe('solo');
    expect(t?.delivery?.published).toBe(true);
  },
);

it.each(['edit','ask'])('resumes an unfinished workspace choice from the original message and honors %s',async action=>{
  const text='负数这块儿，clamp.js 跟 rules.md 对齐就行，网就别上了。';
  db.saveSettings({mode:'frankenstein',activePermissionTier:'turbo'});
  put('rules.md','negative input yields 0');
  put('clamp.test.js',testCode);
  put('unrelated.js','unrelated_behavior_never_requested');
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice(action==='ask'?
    {action:'ask',readRestriction:'user_bans_all_files',inputs:[],targets:[],verify:'none'}:{})]:
    q.tools.includes('write_file')?[write('clamp.js',fixed)]:JSON.stringify(fileReading('clamp.js','修改负数处理'));
  rejectRequest=q=>q.tools.includes('open_workspace');
  const paused=await run(text);
  expect(paused?.runtime?.state).toBe('Paused');
  expect(paused?.runtime?.recovery?.unresolved).toEqual([]);
  expect(calls).toHaveLength(1);
  expect(commands).toHaveLength(0);
  rejectRequest=undefined;
  const done=await runtime.runTaskTurn('local','',{recovery:{
    runId:paused!.runtime!.runId,seq:paused!.runtime!.seq,turnCount:paused!.turnCount}});
  expect(calls[1].tools).toEqual(['open_workspace']);
  expect(calls[1].messages).toEqual(calls[0].messages);
  expect(done?.stream.filter(m=>m.kind==='user')).toHaveLength(1);
  expect(done?.turnCount).toBe(1);
  expect(JSON.stringify(calls)).not.toContain('unrelated_behavior');
  if(action==='ask'){
    expect(done?.runtime?.state).toBe('AwaitingConfirmation');
    expect(commands).toHaveLength(0);
    expect(fs.readFileSync(path.join(ws,'clamp.js'),'utf8')).toBe('module.exports = n => n;\n');
    expect(JSON.stringify(calls)).not.toContain('negative input yields 0');
    return;
  }
  expect(done?.runtime?.state).toBe('Completed');
  expect(done?.runtime?.executionPath).toBe('solo');
  expect(calls).toHaveLength(3);
  expect(calls[2].writes.write_file).toEqual(['clamp.js']);
  expect(done?.delivery?.published).toBe(true);
});

it.each(['workspace_origin', 'external', 'unclear'])(
  'asks the original reader to distinguish a hosted page from external access (%s)', async scope => {
    fs.rmSync(ws,{recursive:true,force:true});
    put('catalog.json','[{"sku":"poppy"}]');
    const requested='从零开发完整网页应用。离线展示 catalog.json 内容，交付 index.html，在隔离浏览器自测。禁止访问外部服务和使用命令行。';
    let wider='';
    const readers=new Set<string>();
    respond=q=>{
      if(q.tools.includes('open_workspace')) return [workspaceChoice({
        action:'project',inputs:['catalog.json'],targets:[],creates:['index.html'],verify:'none'
      })];
      if(q.tools.includes('classify_page_resources')) return [
        {name:'classify_page_resources',args:{scope,entries:['index.html']}}
      ];
      readers.add(q.model);
      const allowed=q.messages[0].content.includes('重点检查遗漏');
      if(allowed) wider=q.model;
      return [{name:'submit_requirements',args:{
        what:'展示目录',why:'离线现场查阅',question:'',
        constraints:{browser:'permitted',commands:'forbidden',network:allowed?'permitted':'forbidden'},
        requirements:[
          {kind:'diff',operation:'create',target:'index.html',text:'本地目录'},
          {kind:'browser',entry:'index.html',text:'打开目录并核实产品'},
        ],
      }}];
    };
    // Stop the fixture at the next stage, before paying for any implementation.
    rejectRequest=q=>!q.tools.some(tool=>['open_workspace','submit_requirements','classify_page_resources'].includes(tool));
    const task=await run(requested);
    const clarification=calls.filter(q=>q.tools.includes('classify_page_resources'));
    expect(readers.size).toBe(2);
    expect(clarification).toHaveLength(1);
    expect(clarification[0].model).toBe(wider);
    expect(clarification[0].tools).toEqual(['classify_page_resources']);
    expect(clarification[0].messages[1].content).toContain('poppy');
    expect(task?.alignment?.constraints).toMatchObject({network:'forbidden',browser:'permitted',commands:'forbidden'});
    expect(calls.every(q=>!q.tools.includes('fetch_url'))).toBe(true);
    if(scope==='workspace_origin'){
      expect(task?.brief.openQuestions).toEqual([]);
      expect(task?.runtime?.requirement?.constraints?.network).toBe('forbidden');
      expect(task?.runtime?.state).not.toBe('AwaitingConfirmation');
    }else{
      expect(task?.runtime?.state).toBe('AwaitingConfirmation');
      expect(task?.brief.openQuestions.join('')).toContain('联网');
      expect(calls.filter(c=>!c.tools.includes('open_workspace'))).toHaveLength(3);
    }
  }
);

it.runIf(process.platform==='darwin').each(['assertion','missing','python','unrelated','disagree','incomplete','restricted'])(
  'verifies a small edit and creation against one immutable integration suite · %s', async mode=>{
    runtime=new FrankensteinOrchestrator(db,runtime.vault);
    fs.rmSync(ws,{recursive:true,force:true});
    const py=mode==='python';
    const source=py?'lib.py':'lib.js',extra=py?'sign.py':'sign.js',test=py?'test_request.py':'request.test.js';
    const cmd=py?'python3 -m unittest':'node --test';
    const initial=py?'def handle(n): return n\n':'exports.handle=n=>n;\n';
    const suite=py?
      'import unittest\nimport lib, sign\nclass Labels(unittest.TestCase):\n def test_sign(self):\n  self.assertEqual(lib.handle(22),"+23")\n  self.assertEqual(sign.label(2),"+2")\n':
      (mode==='missing'?'const formatter=require("./sign");\n':'')+
      'require("node:assert/strict").equal(require("./lib").handle(22),"+23");\n';
    put(source,initial);
    put('rules.md',source+' 的 handle(n) 给正整数 n 加一，再通过 '+extra+' 的 label(n) 加上正号，返回字符串。');
    put(test,suite);
    put('unrelated.txt','NO_TINY_REFERENCE');
    respond=q=>{
      if(q.tools.includes('open_workspace'))return [workspaceChoice({
        action:'project',inputs:['rules.md'],targets:[source],creates:[extra],verify:'command_literal',
        readRestriction:mode==='restricted'?'user_bans_other_files':'no_restriction',
      })];
      if(q.tools.includes('confirm_joint_edit'))return [{name:'confirm_joint_edit',args:{
        decision:'together',targets:[source,extra],creates:mode==='disagree'?[source]:mode==='incomplete'?[]:[extra],
      }}];
      if(q.tools.includes('write_file'))return [
        write(source,py?'from sign import label\ndef handle(n):return label(n+1)\n':
          mode==='unrelated'?'exports.handle=n=>"+"+(n+1);\n':'exports.handle=n=>require("./sign").label(n+1);\n'),
        write(extra,py?'def label(n):return "+"+str(n)\n':'exports.label=n=>"+"+n;\n'),
      ];
      return JSON.stringify({...fileReading(source,'确认范围'),question:'请核对范围'});
    };
    const t=(await run('按 rules.md 修改 '+source+'，新建 '+extra+'，运行 '+cmd+'。'))!;
    const attempted=['assertion','missing','python','unrelated'].includes(mode),ok=attempted&&mode!=='unrelated';
    expect(calls[0].tools).toEqual(['open_workspace']);
    expect(!!t.delivery?.published).toBe(ok);
    expect(calls.filter(q=>q.tools.includes('write_file'))).toHaveLength(attempted?1:0);
    if(attempted){
      expect(t.runtime!.executionPath).toBe('solo');
      expect(t.delivery?.candidates[0]?.evidence.some(e=>e.label==='联合测试覆盖'&&e.ok===ok)).toBe(true);
      expect(calls.find(q=>q.tools.includes('write_file'))?.writes.write_file?.sort()).toEqual([source,extra].sort());
      expect(JSON.stringify(calls)).not.toContain('NO_TINY_REFERENCE');
    }
    if(mode==='restricted')expect(calls.some(q=>q.tools.includes('confirm_joint_edit'))).toBe(false);
    expect(fs.existsSync(path.join(ws,extra))).toBe(ok);
    if(!ok)expect(fs.readFileSync(path.join(ws,source),'utf8')).toBe(initial);
    expect(fs.readFileSync(path.join(ws,test),'utf8')).toBe(suite);
  },20000);

it.runIf(process.platform==='darwin').each(['both-new','one-new','missing-member','wrong-kind','disconnected'])(
  'checks every participant of a single integrated change regardless of the create/edit ratio · %s', async variant=>{
    runtime=new FrankensteinOrchestrator(db,runtime.vault);
    fs.rmSync(ws,{recursive:true,force:true});
    const names=['base.js','ui/prefix.js','ui/label.js'];
    const existing=variant==='one-new'?names.slice(0,2):names.slice(0,1);
    const creates=names.slice(existing.length);
    put('base.js','exports.trim=s=>s;\n');
    if(existing.length>1)put('ui/prefix.js','exports.prefix=s=>s;\n');
    put('format.md','base.js 的 trim(s) 去掉前后空格。ui/prefix.js 的 prefix(s) 调用 trim 加星号前缀。ui/label.js 的 label(s) 再调用 prefix 并把字母大写。用 CommonJS。');
    put('label.test.js','require("node:assert/strict").equal(require("./ui/label").label(" hi "),"*HI");\n');
    respond=q=>{
      if(q.tools.includes('open_workspace'))return [workspaceChoice({action:'project',targets:existing,
        creates,inputs:['format.md'],verify:'command_literal'})];
      if(q.tools.includes('confirm_joint_edit'))return [{name:'confirm_joint_edit',args:{
        decision:'together',targets:variant==='missing-member'?names.slice(1):names,
        creates:variant==='wrong-kind'?[names[0],names[2]]:creates.slice().reverse(),
      }}];
      if(q.tools.includes('write_file'))return [
        write(names[0],'exports.trim=s=>s.trim();\n'),
        write(names[1],'exports.prefix=s=>"*"+require("../base").trim(s);\n'),
        write(names[2],variant==='disconnected'?'exports.label=s=>"*"+require("../base").trim(s).toUpperCase();\n':
          'exports.label=s=>require("./prefix").prefix(s).toUpperCase();\n'),
      ];
      return JSON.stringify({...fileReading(names[0],'确认范围'),question:'请核对范围'});
    };
    const t=(await run('按 format.md 改 '+existing.join('、')+'，新建 '+creates.join('、')+'，运行 node --test。'))!;
    const ok=['both-new','one-new'].includes(variant);
    expect(calls.filter(q=>q.tools.includes('confirm_joint_edit'))).toHaveLength(1);
    expect(!!t.delivery?.published).toBe(ok);
    expect(calls.filter(q=>q.tools.includes('write_file'))).toHaveLength(ok||variant==='disconnected'?1:0);
    if(ok)expect(t.runtime!.executionPath).toBe('solo');
    expect(fs.existsSync(path.join(ws,names[2]))).toBe(ok);
    expect(fs.existsSync(path.join(ws,names[1]))).toBe(ok||existing.length>1);
    if(!ok)expect(fs.readFileSync(path.join(ws,names[0]),'utf8')).toBe('exports.trim=s=>s;\n');
  },20000);

it.each(['rows','utf8','fragmented','clean'] as const)('binds the whole paged reference for both independent readers · %s',async mode=>{
  if(mode==='clean')fs.rmSync(ws,{recursive:true,force:true});
  const body=mode==='rows'?Array(2200).fill('row').join('\n'):'🌻'.repeat(mode==='fragmented'?22000:13333);
  put('guide.md',body+'\nTAIL_OF_LOCAL_CONTRACT');
  if(mode!=='clean')put('others.md','NEIGHBOR_MUST_STAY_PRIVATE');
  respond=q=>q.tools.includes('open_workspace')?[workspaceChoice({
    action:'project',inputs:['guide.md'],targets:[],creates:['out.js'],verify:'none',readRestriction:'user_bans_other_files',
  })]:[{name:'submit_requirements',args:{
    what:'读取输入',why:'本地运行',question:'请确认格式',
    constraints:{commands:'forbidden',browser:'forbidden',network:'forbidden'},
    requirements:[{kind:'diff',target:'out.js',operation:'create',text:'处理数据'}],
  }}];
  await run('只读点名文件，按照 guide.md 从零创建完整命令行程序 out.js。');
  expect(calls.some(c=>c.tools.includes('open_workspace'))).toBe(mode!=='clean');
  const readings=calls.filter(c=>c.messages[0].content.includes('需求助手'));
  expect(readings).toHaveLength(2);
  for(const reading of readings){
    const text=reading.messages.map(m=>m.content).join('\n');
    expect(text.split('TAIL_OF_LOCAL_CONTRACT')).toHaveLength(2);
    expect(text.includes(mode==='rows'?'2000: row\\n2001: row':body)).toBe(true);
    expect(text).not.toContain('NEIGHBOR_MUST_STAY_PRIVATE');
    expect(text).not.toContain('继续读取 startLine=');
  }
  expect(calls.some(q=>q.tools.includes('write_file'))).toBe(false);
});

it.runIf(process.platform === 'darwin').each(['native','debug',...(process.env.FRANKENSTEIN_TEST_PI_SDK?['pi']:[])])(
  'keeps an owner editing after a failed launch, even past four distinct revisions with %s', async backend => {
  const [model] = db.getModels();
  db.saveModels([{...model,inputPricePer1M:0,outputPricePer1M:0,maxConcurrency:2}]);
  const rig = createEmptyRig();
  for (const slot of Object.values(rig)) Object.assign(slot, {modelId:model.id, locked:true});
  db.saveRigSlots(rig);
  db.saveSettings({mode:'frankenstein',activePermissionTier:'turbo'});
  fs.rmSync(ws,{recursive:true,force:true});
  fs.mkdirSync(ws);
  runtime = new FrankensteinOrchestrator(db, runtime.vault,undefined,undefined,{executor:backend==='pi'?
    {kind:'pi',root:process.env.FRANKENSTEIN_TEST_PI_SDK!}:{kind:'native'}});
  const seen:string[]=[];
  runtime.events.on('executor',e=>seen.push(e.type));
  const debug=backend==='debug';
  if(debug)put('settings.json','[{"value":1},{"value":2}]');
  const text='从零创建完整的命令行程序，创建 counter.js 和 counter.test.js，计数从零开始。运行 node --test，禁止网络和浏览器。';
  let attempts=0;
  const logs:string[]=[];
  respond=q=>{
    const sys=q.messages[0].content;
    if(q.tools.includes('submit_requirements')) return [{name:'submit_requirements',args:{
      what:'计数',why:'从零开始',question:'',
      requirements:[{kind:'diff',target:'counter.js',text:'入口'},{kind:'diff',target:'counter.test.js',text:'计数回归'},
        {kind:'command',command:'node --test',text:'运行测试'}],
      constraints:{commands:'permitted',browser:'forbidden',network:'forbidden'}}}];
    if(sys.includes('软件工程主控')){
      const plan={message:'构建计数器',executionBrief:'用 CommonJS 模块',nodes:[{
        id:'counter',owner:'right_arm',files:['counter.js','counter.test.js'],input:'命令行',output:'计数器',
        contract:'count()',dependencies:[],acceptance:['C1','C2','C3']}]};
      return q.tools.includes('submit_project_plan')?[{name:'submit_project_plan',args:plan}]:
        JSON.stringify({...plan,executionMode:'cooperate',adjustmentRequested:false,assignments:[],continueTask:true,verificationCommands:[]});
    }
    if(sys.includes('独立决策审查员'))return JSON.stringify({approved:true,issues:[]});
    if(q.tools.includes('write_file')){
      if(sys.includes('集成的资深工程师'))return '检查本轮实现';
      const result=q.messages.filter(m=>m.role==='tool').at(-1)?.content;
      if(result)logs.push(result);
      if(attempts>=6) return '已核验';
      attempts++;
      if(debug&&attempts===1)return [
        {name:'skill_read',args:{name:'trace-contract'}},
        {name:'mcp_schema',args:{path:'settings.json'}},
        write('counter.js','throw Error("missing1");'),
        write('counter.test.js',"require('node:assert/strict').equal(require('./counter')(),0);"),
        {name:'debug_run',args:{action:'node',path:'counter.js'}}];
      return [write('counter.js',attempts<6?'module.exports = () => missing'+attempts+';':'module.exports = () => 0;'),
        ...attempts===1?[write('counter.test.js',"require('node:assert/strict').equal(require('./counter')(),0);")]:[],
        ...debug&&attempts===6?[{name:'debug_run',args:{action:'node',path:'counter.js'}}]:[],
        {name:'run_check',args:{command:'node --test'}}];
    }
    if(sys.includes('独立盲审'))return JSON.stringify({passed:true,score:97,blockers:[],
      checks:['C1','C2','C3'].map(id=>({id,status:'passed',reason:'ok',evidence:['E1','E2','E3']}))});
    return JSON.stringify({issues:[]});
  };
  const done=await run(text,{mode:'auto',timeoutMs:600000});
  expect(attempts,JSON.stringify({errors:done?.runtime?.errors,steps:calls.map(q=>q.messages[0].content.slice(0,24))})).toBe(6);
  for(let i=1;i<=5;i++)expect(logs[i-1]).toContain('missing'+i);
  expect(done?.delivery?.published,JSON.stringify(done?.runtime?.errors)).toBe(true);
  expect(done?.stream.filter(i=>i.kind==='user')).toHaveLength(1);
  expect(fs.readFileSync(path.join(ws,'counter.js'),'utf8')).toBe('module.exports = () => 0;');
  expect(done?.runtime?.sessions?.find(s=>s.slot==='right_arm')).toMatchObject({kind:debug?'native':backend,state:'returned',requests:6,tools:debug?16:13});
  if(debug){
    const logs=calls.flatMap(q=>q.messages.filter(m=>m.role==='tool').map(m=>m.content)).join('\n');
    expect(logs).toContain('trace-contract');
    expect(logs).toContain('"pointer":"/value"');
    expect(logs).toContain('node --trace-uncaught counter.js');
  }
  expect(seen).toEqual(expect.arrayContaining(['start','request','tool','returned']));
  expect(runtime.executors.size).toBe(0);
  expect(done?.delivery?.candidates.at(-1)?.evidence.some(e=>e.package?.source===done.runtime?.publishedRevision)).toBe(true);
},20000);

it('accepts an idempotent steering event during execution, reuses an unaffected producer and publishes only v2',async()=>{
  const {buildProjectVerifier}=await import('../../server/projectVerifier');
  const [m]=db.getModels();
  db.saveModels([{...m,inputPricePer1M:0,outputPricePer1M:0,maxConcurrency:1}]);
  const rig=createEmptyRig();
  for(const slot of Object.values(rig))Object.assign(slot,{modelId:m.id,locked:true});
  db.saveRigSlots(rig);
  db.saveSettings({mode:'frankenstein',activePermissionTier:'turbo'});
  fs.rmSync(ws,{recursive:true,force:true});fs.mkdirSync(ws);
  const checked:string[]=[];
  runtime=new FrankensteinOrchestrator(db,runtime.vault,buildProjectVerifier('steer-test',async(command,cwd)=>{
    const right=fs.readFileSync(path.join(cwd,'right.js'),'utf8');
    checked.push(right);
    return {command,exitCode:right.includes('prefix')?0:1,lines:['public interface'],durationMs:2};
  }));
  const first='从零开发完整命令行程序，创建 left.js 和 right.js，左边计算输入的两倍，右边打印。必须运行已登记的离线项目检查 project-check，禁用网络与浏览器。';
  const extra='只调整 right.js 输出，增加 prefix 前缀。';
  let sent=false;
  let id='';
  const writes:string[]=[];
  const receipts:unknown[]=[];
  runtime.events.on('sse',event=>{
    const b=event.type==='task_updated'&&event.payload.runtime;
    if(sent||!b||b.requirementVersion!==1||!b.nodes.some((n:{id:string;status:string})=>n.id==='left'&&n.status==='done'))return;
    sent=true; id=b.runId;
    const change={runId:id,version:1,key:'second',content:extra};
    receipts.push(runtime.steerTask('local',change),runtime.steerTask('local',change));
  });
  respond=q=>{
    const sys=q.messages[0].content;
    const v2=q.messages.some(m=>m.content?.includes(extra));
    if(q.tools.includes('submit_requirements'))return [{name:'submit_requirements',args:{
      what:'双倍',why:'输出',question:'',requirements:[
        {kind:'diff',target:'left.js',text:'双倍'},
        {kind:'diff',target:'right.js',text:v2?'打印并加前缀':'打印'},
        {kind:'command',command:'project-check',text:'运行检查'}],
      constraints:{commands:'permitted',browser:'forbidden',network:'forbidden'}}}];
    if(sys.includes('软件工程主控')){
      const plan={message:'双倍',executionBrief:'CommonJS',nodes:['left','right'].map((id,i)=>({
        id,input:id,output:id,owner:i?'left_arm':'right_arm',contract:'twice(n)',files:[id+'.js'],dependencies:i?['left']:[],acceptance:['C'+(i+1),'C3']}))};
      return q.tools.includes('submit_project_plan')?[{name:'submit_project_plan',args:plan}]:
        JSON.stringify({...plan,executionMode:'cooperate',adjustmentRequested:false,assignments:[],continueTask:true,verificationCommands:[]});
    }
    if(sys.includes('独立决策审查员'))return JSON.stringify({approved:true,issues:[]});
    if(q.tools.includes('write_file')){
      if(q.messages.some(m=>m.role==='tool')||sys.includes('集成的资深工程师'))return '已写入';
      const file=q.writes.write_file?.[0]!;
      writes.push(file);
      return [file==='left.js'?write(file,'module.exports=n=>2*n;'):
        write(file,"console.log('"+(v2?'prefix':'')+"',require('./left')(2));")];
    }
    if(sys.includes('独立盲审'))return JSON.stringify({passed:true,score:99,blockers:[],
      checks:['C1','C2','C3'].map(id=>({id,status:'passed',reason:'ok',evidence:['E1','E2','E3']}))});
    return JSON.stringify({issues:[]});
  };
  const done=await run(first,{mode:'auto',timeoutMs:600000});
  const b=done?.runtime;
  expect(sent,JSON.stringify(b?.errors)).toBe(true);
  expect(receipts).toHaveLength(2);
  expect(b?.requirementVersion,JSON.stringify({errors:b?.errors,state:b?.state,questions:done?.brief.openQuestions,writes})).toBe(2);
  expect(done?.stream.filter(m=>m.kind==='user').map(m=>m.content)).toEqual([first,extra]);
  expect(b?.originalRequest).toContain(first);
  expect(b?.originalRequest).toContain(extra);
  expect(writes.filter(f=>f==='left.js')).toHaveLength(1);
  expect(checked.length).toBeGreaterThan(0);
  expect(checked.every(s=>s.includes('prefix'))).toBe(true);
  expect(b?.steering?.reused).toContain('left');
  expect(b?.state,JSON.stringify(b?.errors)).toBe('Completed');
  expect(fs.readFileSync(path.join(ws,'right.js'),'utf8')).toContain('prefix');
  expect(db.runs.requirements('local').map(r=>r.version)).toEqual([1,2]);
  expect(()=>runtime.steerTask('local',{runId:id,version:1,key:'third',content:'wrong turn'})).toThrow();
},16000);

it('recovers only by explicit request when the owner exits between two requirement versions',async()=>{
  const saved=db.getModels();
  const first='修正 clamp.js 的边界';
  const extra='同时调整 clamp.test.js 的零值断言';
  let sent=false,parked=false;
  runtime.events.on('sse',event=>{
    const b=event.type==='task_updated'&&event.payload.runtime;
    if(!b||b.requirementVersion!==1)return;
    if(!sent&&b.state==='Understanding'){
      sent=true;
      runtime.steerTask('local',{runId:b.runId,version:1,key:'late',content:extra});
    }
    if(!parked&&b.superseded){parked=true;db.saveModels([])}
  });
  respond=()=>JSON.stringify({issues:[]});
  await run(first,{mode:'auto',timeoutMs:600000});
  db.saveModels(saved);
  expect(parked).toBe(true);
  const prior=db.getTask('local')!;
  expect(prior.runtime?.recovery?.unresolved).toEqual([]);
  expect(prior.running).toBe(false);
  const restart=new FrankensteinOrchestrator(db,runtime.vault);
  const recovery={runId:prior.runtime!.runId,seq:prior.runtime!.seq,turnCount:prior.turnCount};
  const stale=await restart.runTaskTurn('local','ignored',{recovery:{...recovery,seq:recovery.seq-1}});
  expect(stale).toBeNull();
  const next=await restart.runTaskTurn('local','ignored',{recovery});
  expect(next?.runtime?.requirementVersion).toBe(2);
  expect(next?.stream.filter(e=>e.kind==='user').map(e=>e.content)).toEqual([first,extra]);
  expect(next?.runtime?.originalRequest).not.toContain('ignored');
});

it('continues a long local document through compaction and edits all three callers of the discovered symbol',async()=>{
  const {TaskRun}=await import('../../server/taskRun');
  const {newBoard}=await import('../../server/lifecycle');
  const {workspaceRevision,Snapshots}=await import('../../server/snapshots');
  const {WorkspaceChanges}=await import('../../server/workspace');
  const {execFileSync}=await import('node:child_process');
  const text='按 docs/guide.md 完成金额迁移，检查全部调用方。';
  put('docs/guide.md','format reference 0123456789\n'.repeat(2000)+'替换所有旧调用 toCents(1.011) 为 toCents(1.019)。');
  put('amount.js','exports.toCents = n => Math.round(100*n);');
  const files=['bill.js','ledger.js','receipt.js'];
  for(const file of files)put(file,"module.exports = require('./amount').toCents(1.011);");
  put('amount.test.js',"for(const file of "+JSON.stringify(files)+")require('node:assert/strict').equal(require('./'+file),102)");
  seed(text);
  const task=db.getTask('local')!;
  task.runtime=newBoard(task,text,ws,workspaceRevision(ws));
  task.running=true;
  task.runtime.tier='turbo';
  task.runtime.state='Executing';
  db.runs.record(task,'TaskCreated','start');
  const live=new TaskRun(task,()=>{});
  runtime.activeRuns.set(task.id,live);
  const pool=new Snapshots(ws);
  let step=0,partial='',tail='',refs='';
  respond=q=>{
    const last=q.messages.at(-1)?.content??'';
    if(!q.tools.includes('project_query'))return 'missing';
    if(step++===0)return [{name:'read_file',args:{path:'docs/guide.md'}}];
    if(step===2){
      partial=last;
      const next=Number(/startLine=(\d+)/.exec(last)?.[1]??0);
      return [{name:'read_file',args:{path:'docs/guide.md',startLine:next}}];
    }
    if(step===3){tail=last;return [{name:'project_query',args:{kind:'references',q:'toCents'}}]}
    if(step===4){
      refs=last;
      return files.map(file=>({name:'edit_file',args:{path:file,target:'toCents(1.011)',replacement:'toCents(1.019)'}}));
    }
    return '三处修改完毕，核对离线测试。';
  };
  try{
    const dir=pool.fork();
    const model={...db.getModels()[0],maxContextTokens:16500,effectiveContextTokens:16500};
    const result=await runtime.runAgentToolLoop({task,workspacePath:dir,slotId:'right_arm',roleKind:'executor',roleKey:'right_arm',
      roleTitle:'独立实现',allowRoleSpawn:false,primary:{model,provider:db.getProviders()[0]},
      systemPrompt:'按原文核对全部调用方',initialUserPrompt:text,explicitFallbackCommand:null,signal:live.controller.signal,
      candidate:{files,allowFetch:false,restrictWrites:true},operation:'execute/1/main',projectProgress:true,
      changes:new WorkspaceChanges(dir),touchedFiles:new Set()});
    expect(partial).toContain('startLine=');
    expect(tail).toContain('1.019');
    expect(JSON.parse(refs).rows.map((r:{file:string})=>r.file)).toEqual(files);
    expect(result.localTouchedFiles).toHaveLength(3);
    expect(task.runtime.compactions?.length).toBeGreaterThan(0);
    expect(execFileSync(process.execPath,['--test','amount.test.js'],{cwd:dir,encoding:'utf8'})).toContain('# pass 1');
    expect(fs.readFileSync(path.join(ws,'bill.js'),'utf8')).toContain('1.011');
  }finally{
    pool.close();live.finish();runtime.activeRuns.delete(task.id);
  }
});

it.each([true,false])('binds an explicit previous scalar to the actual nested value before dispatch (%s)',async matches=>{
  const input='{"view":{"zoom":2},"locale":"zh"}\n';
  put('panel.json',input);
  respond=q=>q.tools.includes('write_file')?[write('panel.json',input.replace('2','6'))] : JSON.stringify(fileReading('panel.json','核对配置'));
  const t=await run('请将 panel.json 里的 view.zoom 从 '+(matches?'2':'4')+' 改为 6，其余字段保持原值。');
  expect(fs.readFileSync(path.join(ws,'panel.json'),'utf8')).toBe(matches?input.replace('2','6'):input);
  expect(calls.filter(q=>q.tools.includes('write_file'))).toHaveLength(matches?1:0);
  if(matches){
    expect(t?.runtime?.executionPath).toBe('solo');
    expect(t?.delivery?.published).toBe(true);
    expect(calls).toHaveLength(1);
  }
});

it.runIf(process.platform==='darwin').each(['product','one','independent'] as const)(
  'applies %s on a shared multi-file intake through real host checks and clean delivery',async arm=>{
    const [model]=db.getModels();
    db.saveModels([{...model,inputPricePer1M:0,outputPricePer1M:0,maxConcurrency:2}]);
    const rig=createEmptyRig();
    for(const slot of Object.values(rig))Object.assign(slot,{modelId:model.id,locked:true});
    db.saveRigSlots(rig);
    db.saveSettings({mode:'frankenstein',activePermissionTier:'turbo'});
    fs.rmSync(ws,{recursive:true,force:true});fs.mkdirSync(ws);
    const profile={arm,disabled:['memory','messages','facts','claims','integration','independentReview','takeover'] as const};
    runtime=new FrankensteinOrchestrator(db,runtime.vault,undefined,undefined,{profile});
    const entries:string[][]=[];
    const text='从零创建完整的命令行程序，创建 item.js 和 item.test.js，初始库存是 10。运行 node --test，禁止网络和浏览器。';
    respond=q=>{
      const sys=q.messages[0].content;
      if(q.tools.includes('submit_requirements'))return [{name:'submit_requirements',args:{
        what:'核对库存',why:'核算初值',question:'',
        requirements:[{kind:'diff',target:'item.js',text:'逻辑'},{kind:'diff',target:'item.test.js',text:'回归'},
          {kind:'command',command:'node --test',text:'运行测试'}],
        constraints:{commands:'permitted',browser:'forbidden',network:'forbidden'}}}];
      if(sys.includes('软件工程主控')){
        const plan={message:'清单',executionBrief:'CommonJS',nodes:['data','test'].map((id,i)=>({
          id,owner:i?'left_arm':'right_arm',input:id,output:id,contract:'count()',files:[i?'item.test.js':'item.js'],dependencies:i?['data']:[],acceptance:['C'+(i+1),'C3']}))};
        return q.tools.includes('submit_project_plan')?[{name:'submit_project_plan',args:plan}]:
          JSON.stringify({...plan,executionMode:'cooperate',adjustmentRequested:false,assignments:[],continueTask:true,verificationCommands:[]});
      }
      if(q.tools.includes('write_file')){
        if(q.messages.some(m=>m.role==='tool'))return '核对本地结果';
        const files=q.writes.write_file??[];
        entries.push(files.slice().sort());
        const code='module.exports=()=>10;'+(arm==='independent'?' // '+entries.length:'');
        return files.map(f=>write(f,f==='item.js'?code:"require('node:assert/strict').equal(require('./item')(),10);"));
      }
      return JSON.stringify({approved:true,issues:[]});
    };
    const task=(await run(text,{mode:'auto',timeoutMs:240000}))!;
    expect(task.runtime?.profile).toEqual(profile);
    expect(task.delivery?.published,JSON.stringify({state:task.runtime?.state,errors:task.runtime?.errors,entries,
        gaps:task.delivery?.candidates[0]?.blockers,ops:task.ledger.filter(l=>l.type==='usage').map(l=>l.operation)})).toBe(true);
    expect(task.runtime?.strategyProfile?.settings.recall).toBe('off');
    expect(db.knowledge.entries(ws)).toEqual([]);
    expect(db.getProjectRoleMemories(ws)).toEqual({});
    expect(task.ledger.filter(l=>l.type==='usage'&&/^(blind|verification)\//.test(l.operation??''))).toHaveLength(0);
    expect(calls.some(q=>q.tools.includes('team_claim')||q.tools.includes('team_note'))).toBe(false);
    expect(task.runtime?.trials?.some(t=>t.phase==='join')).not.toBe(true);
    const both=['item.js','item.test.js'];
    expect(entries).toEqual(arm==='product'?[['item.js'],['item.test.js']]:arm==='independent'?[both,both]:[both]);
    expect(task.delivery?.candidates[0].evidence.some(e=>e.package?.source)).toBe(true);
  },20000);

it.runIf(process.platform==='darwin').each(['native',...(process.env.FRANKENSTEIN_TEST_PI_SDK?['pi']:[])])(
  'runs the whole repair as one autonomous %s session with no planner, reader or reviewer dispatch',async backend=>{
  const {publicScope}=await import('../../server/singleControl');
  const {readProfile}=await import('../../server/runProfile');
  const [model]=db.getModels();
  db.saveModels([{...model,inputPricePer1M:0,outputPricePer1M:0,maxConcurrency:1}]);
  const rig=createEmptyRig();
  for(const slot of Object.values(rig))Object.assign(slot,{modelId:model.id,locked:true});
  db.saveRigSlots(rig);
  db.saveSettings({mode:'frankenstein',activePermissionTier:'turbo'});
  const entry='lib/group.cjs', test='group.test.cjs';
  const before='module.exports = (n, size) => Math.floor(n / size);\n';
  put(entry,before);
  const suite="const groups=require('./lib/group.cjs'),assert=require('node:assert/strict');"+
    "assert.equal(groups(5,2),3);assert.equal(groups(0,4),0);assert.equal(groups(6,2),3);";
  put(test,suite);
  const request='根据 group.test.cjs 修复 lib/group.cjs 中不足整组的人数处理。先运行 node --test group.test.cjs 复现，再改代码和复测。测试文件保持不变。';
  const command='node --test group.test.cjs';
  const contract=publicScope(request,ws,command,[entry]);
  const profile=readProfile('single',JSON.stringify(contract));
  runtime=new FrankensteinOrchestrator(db, runtime.vault,undefined,undefined,{profile,executor:backend==='pi'?
    {kind:'pi',root:process.env.FRANKENSTEIN_TEST_PI_SDK!}:{kind:'native'}});
  let step=0;
  respond=()=>{
    switch(step++){
      case 0:return [{name:'read_file',args:{path:test}},{name:'read_file',args:{path:entry}}];
      case 1:return [{name:'run_check',args:{command}}];
      case 2:return [{name:'edit_file',args:{path:entry,target:'floor',replacement:'ceil'}}];
      case 3:return [{name:'run_check',args:{command}}];
      default:return '已按原始需求修复并复测。';
    }
  };
  const t=await run(request,{mode:'auto',timeoutMs:60000,tokenLimit:100000});
  expect(t?.delivery?.published,JSON.stringify(t?.runtime?.errors)).toBe(true);
  expect(calls).toHaveLength(5);
  expect(calls.every(q=>q.tools.includes('project_query')&&q.tools.includes('run_check')&&
    !q.tools.some(name=>name.startsWith('team_')))).toBe(true);
  expect(calls[2].messages.at(-1)?.content).toContain('ERR_ASSERTION');
  expect(calls[4].messages.at(-1)?.content).toContain('# pass 1');
  expect(t?.runtime?.sessions).toHaveLength(1);
  expect(t?.runtime?.sessions?.[0]).toMatchObject({kind:backend,requests:5,tools:5});
  expect(t?.ledger.filter(e=>e.type==='usage').every(e=>e.operation?.startsWith('execute/1/main/'))).toBe(true);
  expect(fs.readFileSync(path.join(ws,entry),'utf8')).toBe(before.replace('floor','ceil'));
  expect(fs.readFileSync(path.join(ws,test),'utf8')).toBe(suite);
  expect(()=>publicScope(request,ws,command,[test])).toThrow();
  expect(()=>publicScope(request,ws,'node --test; echo 1',[entry])).toThrow();
  expect(()=>publicScope(request,ws,command,['clamp.js'])).toThrow();
  const previous=calls.length;
  db.saveTask({...structuredClone(INITIAL_TASKS[0]),id:'stale-scope',workspacePath:ws,state:'新建',turnCount:0,
    running:false,stream:[],ledger:[],spentCny:0,coordinatorModelId:model.id});
  const refused=await runtime.runTaskTurn('stale-scope',request,{policy:'turbo'});
  expect(refused?.delivery?.published).not.toBe(true);
  expect(calls).toHaveLength(previous);
},20000);
