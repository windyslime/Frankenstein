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

type Call = { name: string; args: Record<string, unknown> };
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
  respond = (query) =>
    query.tools.includes('write_file')
      ? [write('clamp.js', fixed), write('clamp.test.js', testCode)]
      : JSON.stringify(fileReading('clamp.js', '修改负数处理'));
  server = http.createServer((req, res) => {
    let body = '';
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
      const reply = respond(q);
      const delta =
        typeof reply === 'string'
          ? { content: reply }
          : {
              tool_calls: reply.map(({ name, args }, index) => ({
                id: 'tool-' + index,
                index,
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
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

it('rejects a conflicting split, requests one correction and uses both completed parents for integration', async () => {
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
  expect(plans[1].messages.at(-1)?.content).toContain('文件范围冲突');
  expect(task.delivery?.published, JSON.stringify(task.runtime?.errors)).toBe(true);
  expect(hasBoth).toBe(true);
  expect(task.runtime?.nodes.map((n) => n.dependencies)).toEqual([[], [], ['n0', 'n1']]);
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
  expect(proof?.truncated).toBe(true);
  expect(proof?.log).toContain('TAP version 13');
  expect(proof?.log).toContain('# pass 1');
  expect(proof!.log.length).toBeLessThanOrEqual(8000);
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

it.each([false,true])('runs a pinned single-model engineering team through failed integration and a clean blind review, resume=%s',async(restart)=>{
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
  const text='从零开发完整命令行程序，创建 convert.js 和 units.js，负数输出零，其他输入保持原值。必须运行已登记的离线项目检查 project-check，禁用网络与浏览器。';
  const checker=buildProjectVerifier('stable-test',async(command,cwd)=>{
    const src=fs.readFileSync(path.join(cwd,'units.js'),'utf8');
    const entry=fs.readFileSync(path.join(cwd,'convert.js'),'utf8');
    const ok=entry.includes('units')&&src===fixed;
    commands.push(ok?'pass':'fail');
    return {command,exitCode:ok?0:1,durationMs:1,lines:[ok?'verified':'negative case failed']};
  });
  runtime=new FrankensteinOrchestrator(db,runtime.vault,checker);
  const original='module.exports = n => n;\n';
  const entry="console.log(require('./units')(Number(process.argv[2])));\n";
  const privateFinding='diagnostic-private-note';
  respond=q=>{
    const sys=q.messages[0]?.content??'';
    if(sys.includes('需求助手'))return JSON.stringify({
      ...reading(['入口',{kind:'diff',target:'convert.js'}],['转换',{kind:'diff',target:'units.js'}],
        ['通过项目检查',{kind:'command',command:'project-check'}]),
      constraints:{commands:'permitted',browser:'forbidden',network:'forbidden'},
    });
    if(sys.includes('软件工程主控'))return JSON.stringify({message:'准备开工',executionMode:'cooperate',
      adjustmentRequested:false,assignments:[],continueTask:true,executionBrief:'用 CommonJS 模块',verificationCommands:[],
      nodes:['convert','units'].map((id,i)=>({id,owner:i?'left_arm':'right_arm',files:[id+'.js'],input:id,output:id,
        contract:'units(n)',dependencies:[],acceptance:['C'+(i+1),'C3']}))});
    if(sys.includes('独立决策审查员'))return JSON.stringify({approved:true,issues:[]});
    if(sys.includes('集成的资深工程师')){
      if(q.messages.some(x=>x.role==='tool'))return '修复完毕';
      return [write('units.js',fixed)];
    }
    if(q.tools.includes('write_file'))return q.writes.write_file?.includes('units.js')
      ?[write('units.js',original)]:[write('convert.js',entry)];
    if(sys.includes('独立盲审'))return JSON.stringify({passed:true,score:95,blockers:[],
      checks:['C1','C2','C3'].map(id=>({id,status:'passed',reason:'ok',evidence:['E1','E2','E3']}))});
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
  const prev=db.getTask('local')!;
  const done=restart?await runtime.runTaskTurn('local','',{recovery:{
    runId:prev.runtime!.runId,seq:prev.runtime!.seq,turnCount:prev.turnCount}}):await runtime.runTaskTurn('local',text);
  expect(done?.delivery?.published,JSON.stringify({state:done?.runtime?.state,errors:done?.runtime?.errors,
    trace:calls.map(q=>q.messages[0].content.slice(0,20))})).toBe(true);
  expect(done?.turnCount).toBe(1);
  expect(done?.runtime!.executionPath).toBe('team');
  expect(calls.filter(q=>q.messages[0].content.includes('需求助手'))).toHaveLength(2);
  expect(new Set(calls.map(q=>q.model))).toEqual(new Set([m.modelId]));
  expect(calls.filter(q=>q.tools.includes('write_file')&&!q.messages.some(m=>m.role==='tool'))).toHaveLength(3);
  expect(commands).toEqual(restart?['pass','pass']:['fail','pass','pass']);
  expect(fs.readFileSync(path.join(ws,'units.js'),'utf8')).toBe(fixed);
  const blind=calls.filter(q=>q.messages[0].content.includes('独立盲审'));
  expect(blind).toHaveLength(1);
  expect(JSON.stringify(blind[0])).not.toContain(privateFinding);
  expect(JSON.stringify(blind[0])).not.toContain('negative case failed');
  expect(calls.some(q=>q.tools.includes('write_file')&&JSON.stringify(q.messages).includes(privateFinding))).toBe(true);
},25000);
