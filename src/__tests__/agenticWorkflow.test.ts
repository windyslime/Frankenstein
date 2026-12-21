// @vitest-environment node
import { INITIAL_MODELS } from './models';
import { INITIAL_TASKS } from './initialTasks';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHistoricalReplayServer } from '../../scripts/replay/server';
import { evaluateFilePolicy } from '../../server/policy';
import { extractExplicitUserCommand } from '../../scripts/replay/legacyRouting';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';
import { buildAssignmentsFromPreset, RIG_PRESETS } from '../data/anatomicalSlots';
import type { TaskRecord } from '../types/domain';

// When real Chromium is enabled these fixtures must render a nonblank image.
const probeStyle = '<style>html{background:linear-gradient(37deg,red,lime,blue)}</style>';
const tourFixture = `window.videoExport = {
  runs: ["tour"],
  begin() { return { frames: 180 }; },
  frame(i) { document.documentElement.style.background = "linear-gradient(" + i + "deg,red,lime,blue)"; }
};`;

interface MockChatRequest {
  model: string;
  tools?: unknown[];
  messages: { role: string; content: string | unknown[]; tool_calls?: unknown[] }[];
}

function sendSseDelta(
  response: http.ServerResponse,
  delta: Record<string, unknown>,
): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(
    `data: ${JSON.stringify({ choices: [{ delta }], usage: { prompt_tokens: 120, completion_tokens: 60 } })}\n\ndata: [DONE]\n\n`,
  );
}

describe('Frankenstein Full Agentic Workflow (完全体)', () => {
  const tempDirs: string[] = [];

  const makeTempDir = (prefix = 'frankenstein-agentic-') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    delete process.env.FRANKENSTEIN_DISABLE_KEYCHAIN;
    delete process.env.FRANKENSTEIN_TEST_EYES_IMAGES;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupMockedServer(
    workspaceDir: string,
    handler: (
      req: MockChatRequest,
      idx: number,
      res: http.ServerResponse,
    ) => void,
  ) {
    process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = '1';
    const dataDir = makeTempDir('frankenstein-data-');
    const instance = createHistoricalReplayServer({
      dataDir,
      defaultWorkspace: workspaceDir,
    });
    const requests: MockChatRequest[] = [];
    const upstream = http.createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        const parsed = JSON.parse(body) as MockChatRequest;
        requests.push(parsed);
        handler(parsed, requests.length - 1, response);
      });
    });

    const boot = async () => {
      await Promise.all([
        new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve)),
        new Promise<void>((resolve) =>
          instance.server.listen(0, '127.0.0.1', resolve),
        ),
      ]);
      const upstreamPort = (upstream.address() as AddressInfo).port;
      const serverPort = (instance.server.address() as AddressInfo).port;
      const models = INITIAL_MODELS.map((m) => ({ ...m, providerId: 'mock-provider' }));
      instance.db.saveModels(models);
      instance.db.saveProviders([
        {
          ...instance.db.getProviders()[0],
          id: 'mock-provider',
          name: 'Mock Provider',
          protocol: 'openai-compatible',
          baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
          apiKeyRef: 'KEYCHAIN://MOCK_AGENTIC_KEY',
          status: 'connected',
        },
      ]);
      instance.vault.setSecret('KEYCHAIN://MOCK_AGENTIC_KEY', 'sk-mock-agentic-key');
      const slots = buildAssignmentsFromPreset(RIG_PRESETS[0]);
      slots.left_arm.modelId = null;
      instance.db.saveRigSlots(slots);

      const task = structuredClone(INITIAL_TASKS[0]);
      task.title = '测试';
      task.brief.goal = '测试';
      task.brief.acceptanceCriteria = [
        { id: 'ac-1', text: '改动经审查与测试验证通过', met: false },
      ];
      task.stream = [];
      task.diffFiles = [];
      task.turnCount = 0;
      task.workspacePath = workspaceDir;
      task.workspaceLabel = path.basename(workspaceDir);
      instance.db.saveTask(task);

      return {
        baseUrl: `http://127.0.0.1:${serverPort}`,
        taskId: task.id,
        requests,
      };
    };

    const close = async () => {
      await Promise.all([
        instance.close(),
        new Promise<void>((resolve) => upstream.close(() => resolve())),
      ]);
    };

    return { instance, boot, close, requests };
  }

  it('keeps visual scene constraints out of repository repair prompts', async () => {
    const workspace = makeTempDir();
    fs.writeFileSync(path.join(workspace, 'parser.py'), 'def parse(): pass');
    const env = setupMockedServer(workspace, (_req, idx, res) => {
      if (idx === 0) sendSseDelta(res, { content: JSON.stringify({
        message: '修复', executionBrief: '修复解析', adjustmentRequested: false, continueTask: true, delegatePlanning: true, assignments: [],
      }) });
      else sendSseDelta(res, { content: '核对已有调用点。' });
    });
    const { taskId, requests } = await env.boot();
    try {
      await env.instance.orchestrator.runTaskTurn(taskId, '修复 parser.py 空输入错误，保持调用兼容。'.repeat(30));
      expect(requests.length).toBeGreaterThanOrEqual(3);
      const prompts = requests.slice(1).map(r => String(r.messages[0].content)).join('\n');
      expect(prompts).toContain('主执行工程师');
      expect(prompts).not.toMatch(/海鸥|水体剖面|码头|候船室/);
    } finally { await env.close(); }
  });

  it('pauses before the next tool, resumes the same turn and confirms stop only after exit', async () => {
    const workspace = makeTempDir();
    const target = path.join(workspace, 'after-pause.txt');
    let release!: (res: http.ServerResponse) => void;
    const pending = new Promise<http.ServerResponse>(resolve => { release = resolve; });
    const env = setupMockedServer(workspace, (_req, idx, res) => {
      if (idx === 0) sendSseDelta(res, { content: JSON.stringify({
        message: '执行任务', executionBrief: '写入文件', continueTask: true, delegatePlanning: false, assignments: [], adjustmentRequested: false,
      }) });
      else if (idx === 1) release(res);
      // Leave the follow-up model call open until the executor aborts.
    });
    const { baseUrl, taskId } = await env.boot();
    const { db, orchestrator } = env.instance;
    const control = (action: string) => fetch(`${baseUrl}/api/tasks/${taskId}/${action}`, { method: 'POST' });
    db.saveSettings({ activePermissionTier: 'turbo' });
    const run = orchestrator.runTaskTurn(taskId, '请创建 after-pause.txt');
    try {
      const modelResponse = await Promise.race([pending, run.then(task => {
        throw new Error('Turn finished early: ' + task?.stream.at(-1)?.content);
      })]);
      const received = new Promise<void>(resolve => {
        env.instance.server.once('request', request => request.once('end', () => resolve()));
      });
      const requested = control('pause');
      await received;
      expect(db.getTask(taskId)?.paused).toBe(false);
      sendSseDelta(modelResponse, { tool_calls: [{
        index: 0, id: 'write-once', function: { name: 'write_file', arguments: '{"path":"after-pause.txt","content":"ok"}' },
      }] });
      const paused = await requested;
      expect(paused.status).toBe(200);
      expect((await paused.json()).task).toMatchObject({ paused: true, turnCount: 1 });
      expect(db.getTask(taskId)?.paused).toBe(true);
      expect(fs.existsSync(target)).toBe(false);
      expect((await control('resume')).ok).toBe(true);
      await vi.waitFor(() => expect(fs.readFileSync(target, 'utf8')).toBe('ok'));
      const stopped = await (await control('abort')).json();
      expect(stopped).toMatchObject({ aborted: true, task: { running: false, paused: false, state: '已停止', turnCount: 1 } });
      expect(orchestrator.isTaskRunning(taskId)).toBe(false);
      await run;
      expect(db.getTask(taskId)?.state).toBe('已停止');
      expect((await control('abort')).ok).toBe(false);
    } finally {
      await orchestrator.abortTaskRun(taskId);
      await run;
      await env.close();
    }
  });

  it('interrupts a running local command before acknowledging stop', async () => {
    const workspace = makeTempDir();
    const env = setupMockedServer(workspace, (_req, idx, res) => {
      if (idx === 0) sendSseDelta(res, { content: JSON.stringify({
        message: '执行任务', executionBrief: '运行命令', continueTask: true, assignments: [], adjustmentRequested: false,
      }) });
      else sendSseDelta(res, { tool_calls: [{
        index: 0, id: 'slow', function: {
          name: 'run_command', arguments: JSON.stringify({ command: 'touch started && sleep 1 && touch finished' }),
        },
      }] });
    });
    const { taskId } = await env.boot();
    const { db, orchestrator } = env.instance;
    db.saveSettings({ activePermissionTier: 'turbo' });
    const run = orchestrator.runTaskTurn(taskId, '运行命令');
    try {
      await vi.waitFor(() => expect(fs.existsSync(path.join(workspace, 'started'))).toBe(true));
      const pausing = orchestrator.pauseTaskRun(taskId);
      expect(await orchestrator.abortTaskRun(taskId)).toBe(true);
      expect(await pausing).toBe(false);
      expect(fs.existsSync(path.join(workspace, 'finished'))).toBe(false);
      expect((await run)?.state).toBe('已停止');
    } finally {
      await orchestrator.abortTaskRun(taskId);
      await run;
      await env.close();
    }
  });

  it('never extracts empty commands or prose identifiers from fenced code blocks', () => {
    const promptWithFencedCode = [
      '# Three.js 微缩场景：太阳雨中的小渔港堤岸',
      '```js',
      'window.videoExport.runs',
      'await window.videoExport.begin(runId, { fps })',
      'await window.videoExport.frame(i)',
      'window.videoExport.end()',
      '```',
      '',
      '`tour` 是一段镜头组，入口为 `index.html`，过程文件放入 `scratch\\`。',
    ].join('\n');

    expect(extractExplicitUserCommand(promptWithFencedCode)).toBeNull();
    expect(extractExplicitUserCommand('开始实现啊')).toBeNull();
    expect(
      extractExplicitUserCommand('请帮我运行 `echo frankenstein-local-ok` 并检查输出'),
    ).toBe('echo frankenstein-local-ok');
  });

  it('runs a multi-step native tool_calls loop in a non-Git workspace with legs verification and blind review', async () => {
    const wsDir = makeTempDir('frankenstein-harbor-');
    let execStep = 0;
    let legsStep = 0;

    const env = setupMockedServer(wsDir, (req, _idx, res) => {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('工作台的主控')) {
        sendSseDelta(res, {
          content: JSON.stringify({
            message: '已拆解小渔港场景骨架，安排主执行创建文件并由跑测试验证语法。',
            adjustmentRequested: false,
            continueTask: true,
            assignments: [],
            briefGoal: '使用 Three.js 制作太阳雨中的小渔港堤岸微缩场景',
            acceptanceCriteria: ['创建入口 index.html', '创建场景模块 src/harbor.js 并通过语法校验'],
            executionBrief: '创建 index.html 与 src/harbor.js，再用 node --check 验证脚本语法。',
            verificationCommands: ['node --check src/harbor.js'],
          }),
        });
        return;
      }

      if (sys.includes('主执行工程师')) {
        execStep += 1;
        if (execStep === 1) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-list',
                function: { name: 'list_files', arguments: '{"path":"."}' },
              },
            ],
          });
        } else if (execStep === 2) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-html',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'index.html',
                    content: `<!doctype html><html>${probeStyle}<body><script type="module" src="./src/harbor.js"></script></body></html>\n`,
                  }),
                },
              },
              {
                index: 1,
                id: 'tc-js',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'src/harbor.js',
                    content: `export const sceneName = "harbor";\n${tourFixture}\n`,
                  }),
                },
              },
            ],
          });
        } else if (execStep === 3) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-edit',
                function: {
                  name: 'edit_file',
                  arguments: JSON.stringify({
                    path: 'src/harbor.js',
                    target: 'export const sceneName = "harbor";',
                    replacement: 'export const sceneName = "太阳雨中的小渔港堤岸";',
                  }),
                },
              },
            ],
          });
        } else {
          sendSseDelta(res, {
            content: '已完成 index.html 与 src/harbor.js 创建和更新。',
          });
        }
        return;
      }

      if (sys.includes('客观验证角色')) {
        legsStep += 1;
        if (legsStep === 1) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-check',
                function: {
                  name: 'run_command',
                  arguments: JSON.stringify({ command: 'node --check src/harbor.js' }),
                },
              },
            ],
          });
        } else {
          sendSseDelta(res, {
            content: '已运行 node --check src/harbor.js，退出码 0，语法校验通过。',
          });
        }
        return;
      }

      // Blind review (torso)
      sendSseDelta(res, {
        content:
          '已核对 index.html 与 src/harbor.js 真实代码差异与语法验证结果，满足需求目标。\n{"passed":true,"blockers":[],"suggestions":[]}',
      });
    });

    try {
      const { baseUrl, taskId, requests } = await env.boot();
      const response = await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          content: '# Three.js 微缩场景：太阳雨中的小渔港堤岸\n请创建完整入口与场景模块。',
          wait: true,
        }),
      });
      const payload = (await response.json()) as { ok: boolean; task: TaskRecord };
      expect(payload.ok).toBe(true);
      expect(payload.task.state).toBe('已完成');
      expect(payload.task.brief.goal).toContain('太阳雨中的小渔港堤岸');
      expect(payload.task.brief.acceptanceCriteria.every((ac) => ac.met)).toBe(true);

      // Verify real files on disk
      expect(fs.existsSync(path.join(wsDir, 'index.html'))).toBe(true);
      const harborJs = fs.readFileSync(path.join(wsDir, 'src/harbor.js'), 'utf8');
      expect(harborJs).toContain('太阳雨中的小渔港堤岸');
      if (process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1') {
        const eyes = requests.find(r => r.messages[0]?.content.includes('多模态视觉监督专家'));
        const parts = eyes?.messages[1].content as { type: string; image_url?: { url: string } }[];
        const shots = parts.filter(part => part.type === 'image_url').map(part => part.image_url?.url);
        expect(shots).toHaveLength(6);
        expect(new Set(shots).size).toBe(6);
      }

      // Verify diffFiles, patch, legs item, and verdict in stream
      expect(payload.task.diffFiles.map((f) => f.path)).toEqual(
        expect.arrayContaining(['index.html', 'src/harbor.js']),
      );
      expect(payload.task.stream.some((s) => s.kind === 'patch')).toBe(true);
      expect(payload.task.stream.some((s) => s.kind === 'verdict')).toBe(true);
      expect(payload.task.stream.some((s) => s.slotId === 'legs')).toBe(true);

      // Verify blind reviewer received real goal and real code diff (and NOT raw JSON trailer in UI)
      const reviewReq = requests.find((r) =>
        r.messages[0]?.content.includes('独立盲审模型'),
      );
      expect(reviewReq).toBeDefined();
      expect(reviewReq!.messages[1].content).toContain('太阳雨中的小渔港堤岸');
      expect(reviewReq!.messages[1].content).toContain('src/harbor.js');
      const reviewItem = payload.task.stream.find((s) => s.slotId === 'torso');
      expect(reviewItem?.content).not.toContain('"passed":true');
    } finally {
      await env.close();
    }
  }, process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1' ? 45000 : 5000);

  it('automatically falls back to XML <tool_call> protocol when an upstream rejects native tools with HTTP 400', async () => {
    const wsDir = makeTempDir('frankenstein-xml-fallback-');
    let execXmlCalls = 0;

    const env = setupMockedServer(wsDir, (req, _idx, res) => {
      const sys = req.messages[0]?.content ?? '';
      if (req.tools && req.tools.length > 0) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: {param:'tools',code:'unsupported_tools',message:'tools parameter is not supported by this free relay'} }));
        return;
      }

      if (sys.includes('工作台的主控')) {
        sendSseDelta(res, {
          content: JSON.stringify({
            message: '使用兼容协议创建 hello.txt。',
            adjustmentRequested: false,
            continueTask: true,
            assignments: [],
            executionBrief: '写入 hello.txt，内容为 world。',
          }),
        });
        return;
      }

      if (sys.includes('主执行工程师')) {
        execXmlCalls += 1;
        if (execXmlCalls === 1) {
          sendSseDelta(res, {
            content:
              '我来创建文件。\n<tool_call>{"name":"write_file","arguments":{"path":"hello.txt","content":"world"}}</tool_call>',
          });
        } else {
          sendSseDelta(res, { content: '已通过兼容工具协议完成 hello.txt 写入。' });
        }
        return;
      }

      sendSseDelta(res, {
        content: '核验通过。\n{"passed":true,"blockers":[],"suggestions":[]}',
      });
    });

    try {
      const { baseUrl, taskId } = await env.boot();
      const response = await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '请在当前目录创建 hello.txt，内容为 world', wait: true }),
      });
      const payload = (await response.json()) as { ok: boolean; task: TaskRecord };
      expect(payload.ok).toBe(true);
      expect(fs.readFileSync(path.join(wsDir, 'hello.txt'), 'utf8')).toBe('world');
      const execItem = payload.task.stream.find((s) => s.slotId === 'right_arm');
      expect(execItem?.content).not.toContain('<tool_call>');
      expect(execItem?.content).toContain('hello.txt');
    } finally {
      await env.close();
    }
  });

  it('preserves full Turn 1 long specification into Turn 2 "开始实现啊" across coordinator and executor', async () => {
    const wsDir = makeTempDir('frankenstein-multiturn-');
    let turn2ExecStep = 0;

    const env = setupMockedServer(wsDir, (req, _idx, res) => {
      const sys = req.messages[0]?.content ?? '';
      const userText = req.messages[1]?.content ?? '';

      if (sys.includes('工作台的主控')) {
        if (userText.includes('开始实现啊')) {
          sendSseDelta(res, {
            content: JSON.stringify({
              message: '已延续太阳雨小渔港需求，立即开始实现 index.html。',
              adjustmentRequested: false,
              continueTask: true,
              assignments: [],
              executionBrief: '按第一轮需求创建太阳雨小渔港 index.html。',
            }),
          });
        } else {
          sendSseDelta(res, {
            content: JSON.stringify({
              message: '已收到太阳雨小渔港完整规格，准备实施。',
              adjustmentRequested: false,
              continueTask: true,
              assignments: [],
            }),
          });
        }
        return;
      }

      if (sys.includes('主执行工程师')) {
        if (userText.includes('开始实现啊')) {
          turn2ExecStep += 1;
          if (turn2ExecStep === 1) {
            sendSseDelta(res, {
              tool_calls: [
                {
                  index: 0,
                  id: 'tc-t2-write',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({
                      path: 'index.html',
                      content: '<!doctype html><title>太阳雨中的小渔港堤岸</title>',
                    }),
                  },
                },
              ],
            });
          } else {
            sendSseDelta(res, { content: '已落地太阳雨小渔港入口 index.html。' });
          }
        } else {
          sendSseDelta(res, { content: '已完成首轮分析，等待进一步指令。' });
        }
        return;
      }

      sendSseDelta(res, {
        content: '核对完成。\n{"passed":true,"blockers":[],"suggestions":[]}',
      });
    });

    try {
      const { baseUrl, taskId, requests } = await env.boot();
      const longSpec = [
        '# Three.js 微缩场景：太阳雨中的小渔港堤岸',
        '使用 Three.js 制作可拖拽旋转缩放的小渔港微缩模型。',
        '细节描述：'.repeat(420),
        '```js',
        'window.videoExport.runs // ["tour"]',
        'await window.videoExport.begin(runId, { fps })',
        'await window.videoExport.frame(i)',
        'window.videoExport.end()',
        '```',
        '',
        '`tour` 是一段镜头组。',
      ].join('\n');
      expect(longSpec.length).toBeGreaterThan(2200);

      // Turn 1
      const res1 = await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: longSpec, wait: true }),
      });
      const p1 = (await res1.json()) as { ok: boolean; task: TaskRecord };
      expect(p1.ok).toBe(true);
      expect(p1.task.brief.goal).toContain('太阳雨中的小渔港堤岸');
      expect(p1.task.brief.goal).not.toBe('测试');
      expect(p1.task.terminalOutput.command).not.toBe('');

      const reqCountAfterTurn1 = requests.length;

      // Turn 2: short "开始实现啊"
      const res2 = await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '开始实现啊', wait: true }),
      });
      const p2 = (await res2.json()) as { ok: boolean; task: TaskRecord };
      expect(p2.ok).toBe(true);
      expect(fs.existsSync(path.join(wsDir, 'index.html'))).toBe(true);

      const turn2Requests = requests.slice(reqCountAfterTurn1);
      const turn2Head = turn2Requests.find((r) => r.messages[0]?.content.includes('工作台的主控'));
      const turn2Exec = turn2Requests.find((r) =>
        r.messages[0]?.content.includes('主执行工程师'),
      );
      expect(turn2Head?.messages[1]?.content).toContain('# Three.js 微缩场景：太阳雨中的小渔港堤岸');
      expect(turn2Exec?.messages[1]?.content).toContain('# Three.js 微缩场景：太阳雨中的小渔港堤岸');
    } finally {
      await env.close();
    }
  });

  it.each([true, false])('keeps completed tool effects on request failure and respects locks (locked=%s)', async (locked) => {
    const ws = makeTempDir();
    const calls: string[] = [];
    const backup = INITIAL_MODELS.find(m => m.id === 'qwen3-max-coder')!;
    const env = setupMockedServer(ws, (req, _, res) => {
      const sys = String(req.messages[0].content);
      if (sys.includes('工作台的主控')) return sendSseDelta(res, {
        content: '{"message":"开始","adjustmentRequested":false,"continueTask":true,"assignments":[]}',
      });
      if (sys.includes('主执行工程师')) {
        calls.push(req.model);
        if (!req.messages.some(m => m.role === 'tool')) return sendSseDelta(res, {
          tool_calls: [{ index: 0, id: 'once', function: { name: 'write_file', arguments: '{"path":"once.js","content":"ok"}' } }],
        });
        if (req.model === backup.modelId) return sendSseDelta(res, { content: '备用恢复成功' });
        return sendSseDelta(res, {});
      }
      sendSseDelta(res, { content: '{"passed":true,"blockers":[],"suggestions":[]}' });
    });
    try {
      const { baseUrl, taskId } = await env.boot();
      const rig = env.instance.db.getRigSlots();
      rig.right_arm.locked = locked;
      env.instance.db.saveRigSlots(rig);
      await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST', body: JSON.stringify({ content: '创建 once.js', wait: true }),
      });
      const task = env.instance.db.getTask(taskId)!;
      const card = task.stream.find(i => i.slotId === 'right_arm' && i.kind === 'agent')!;
      expect(card.toolCalls).toHaveLength(1);
      expect(card.requestIssues).toHaveLength(3);
      expect(card.streaming).toBe(false);
      expect(card.tokens).toBe(180 * calls.length);
      expect(task.diffFiles.map(f => f.path)).toContain('once.js');
      expect(calls.filter(name => name === backup.modelId)).toHaveLength(locked ? 0 : 1);
      expect(task.state).toBe(locked ? '等你拍板' : '已完成');
      if (locked) {
        expect(task.stream.some(i => i.slotId === 'legs' || i.slotId === 'torso')).toBe(false);
        expect(card.content).toContain('空响应');
      } else {
        expect(card.content).toBe('备用恢复成功');
        expect(task.ledger.filter(e => e.model === backup.name && e.type === 'usage')).toHaveLength(1);
        expect(env.instance.db.getModelActionEvents(backup.id).some(e => e.tokens > 180)).toBe(false);
      }
    } finally {
      await env.close();
    }
  });

  it('applies historical latency and tokens to a coordinator naming a slower executor directly', async () => {
    const slow = 'minimax-m4';
    const assignment = { slotId: 'right_arm', modelId: slow, requiredSkills: ['visual_webgl_ui'], reason: '擅长视觉' };
    const env = setupMockedServer(makeTempDir(), (req, _, res) => {
      if (String(req.messages[0].content).includes('工作台的主控')) {
        if (!req.messages.some(m => m.role === 'tool')) return sendSseDelta(res, {
          tool_calls: [{ index: 0, id: 'pick', function: { name: 'assign_slot_model', arguments: JSON.stringify(assignment) } }],
        });
        return sendSseDelta(res, { content: JSON.stringify({
          message: '执行任务', adjustmentRequested: true, continueTask: true, assignments: [assignment],
        }) });
      }
      sendSseDelta(res, { content: '{"passed":true,"blockers":[],"suggestions":[]}' });
    });
    try {
      const { baseUrl, taskId, requests } = await env.boot();
      const db = env.instance.db;
      const current = db.getRigSlots().right_arm.modelId!;
      const common = {
        skillId: 'visual_webgl_ui' as const, sampleCount: 2, effectiveWeight: 1.9,
        avgToolSuccess: 1, avgCostCny: 0, updatedAt: '2026-12-13',
      };
      db.saveModelSkillScore(current, { ...common, score: 65.5, avgLatencyMs: 330_000 });
      db.saveModelSkillScore(slow, { ...common, score: 83, avgLatencyMs: 996_000 });
      db.appendModelActionEvent({
        taskId, turn: 0, modelId: slow, slotId: 'right_arm', actionSkill: common.skillId,
        objectiveScore: 83, llmReviewScore: null, finalScore: 83, toolSuccessRate: 1,
        tokens: 3_660_000, latencyMs: 996_000, costCny: 0, detail: '历史执行',
      });
      await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST', body: JSON.stringify({ content: '核对 WebGL 实现', wait: true }),
      });
      const task = db.getTask(taskId)!;
      expect(task.state).toBe('已完成');
      expect(task.stream.find(i => i.slotId === 'head')?.toolCalls?.at(-1)).toMatchObject({
        status: 'blocked', detail: expect.stringContaining('耗时'),
      });
      const executor = requests.find(r => String(r.messages[0].content).includes('主执行工程师'));
      expect(executor?.model).toBe(INITIAL_MODELS.find(m => m.id === current)?.modelId);
    } finally {
      await env.close();
    }
  });

  it('pins a named executor even when already selected, rejecting later coordinator or negative reassignment', async () => {
    const env = setupMockedServer(makeTempDir(), (req, _, res) => {
      if (!req.messages.some(m => m.role === 'tool')) {
        const modelId = req.messages[1].content.toString().includes('首次指定') && env.requests.length === 1
          ? 'gpt-5-2-codex' : 'minimax-m4';
        return sendSseDelta(res, { tool_calls: [{ index: 0, id: 'assign', function: {
          name: 'assign_slot_model', arguments: JSON.stringify({ slotId: 'right_arm', modelId, reason: '尝试调整' }),
        } }] });
      }
      sendSseDelta(res, { content: '{"message":"分工完成","adjustmentRequested":false,"continueTask":false,"assignments":[]}' });
    });
    try {
      const { baseUrl, taskId } = await env.boot();
      for (const content of ['首次指定主执行用 gpt-5-2-codex', '确认下一步', '调整分工，但主执行不要换成 minimax-m4']) {
        await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
          method: 'POST', body: JSON.stringify({ content, wait: true }),
        });
        const task = env.instance.db.getTask(taskId)!;
        expect(task.slotAssignments?.right_arm).toMatchObject({ source: 'user', modelId: 'gpt-5-2-codex' });
        expect(env.instance.db.getRigSlots().right_arm.modelId).toBe('gpt-5-2-codex');
        if (content === '确认下一步') expect(task.stream.at(-1)?.toolCalls?.at(-1)?.status).toBe('blocked');
      }
    } finally {
      await env.close();
    }
  });

  it('retries an empty SSE and a transient verifier failure on the same card', async () => {
    let checks = 0;
    const env = setupMockedServer(makeTempDir(), (req, _, res) => {
      const sys = String(req.messages[0].content);
      if (sys.includes('工作台的主控')) {
        return sendSseDelta(res, { content: '{"message":"开始执行","adjustmentRequested":false,"continueTask":true,"assignments":[],"executionBrief":"创建 app.js"}' });
      }
      if (sys.includes('主执行工程师')) {
        return sendSseDelta(res, req.messages.some(m => m.role === 'tool') ? { content: '完成' } : {
          tool_calls: [{ index: 0, id: 'w', function: { name: 'write_file', arguments: '{"path":"app.js","content":"ok"}' } }],
        });
      }
      if (sys.includes('客观验证角色')) {
        checks++;
        if (checks === 1) return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n');
        if (checks === 2) return void res.writeHead(503).end();
        return sendSseDelta(res, { content: '验证已恢复' });
      }
      sendSseDelta(res, { content: '{"passed":true,"blockers":[],"suggestions":[]}' });
    });
    try {
      const { baseUrl, taskId } = await env.boot();
      await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST', body: JSON.stringify({ content: '创建 app.js', wait: true }),
      });
      const task = env.instance.db.getTask(taskId)!;
      const cards = task.stream.filter(item => item.slotId === 'legs' && item.toolCalls);
      expect(checks).toBe(3);
      expect(cards).toHaveLength(1);
      expect(cards[0].content).toContain('验证已恢复');
      expect(cards[0].requestIssues).toEqual([
        expect.stringMatching(/空响应.*400ms/), expect.stringMatching(/503.*800ms/),
      ]);
      expect(task.state).toBe('已完成');
    } finally {
      await env.close();
    }
  });

  it.each([
    { recover: true, large: false, outage: false },
    { recover: false, large: false, outage: false },
    { recover: true, large: true, outage: false },
    { recover: false, large: false, outage: true },
  ])('skips unchanged rework and retries within the same wave (recovery=$recover, large=$large, outage=$outage)', async ({ recover, large, outage }) => {
    const ws = makeTempDir();
    let attempts = 0;
    let checks = 0;
    const reviews: string[] = [];
    const padding = large ? ' '.repeat(270_000) : '';
    const env = setupMockedServer(ws, (req, _, res) => {
      const sys = String(req.messages[0].content);
      if (sys.includes('工作台的主控')) {
        return sendSseDelta(res, { content: '{"message":"开始执行","adjustmentRequested":false,"continueTask":true,"assignments":[]}' });
      }
      if (sys.includes('主执行工程师')) {
        if (req.messages.some(m => m.role === 'tool')) return sendSseDelta(res, { content: '已写入' });
        attempts++;
        if (outage && attempts > 1) return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n');
        const content = recover && attempts === 3 ? 'fixed' : 'broken';
        return sendSseDelta(res, { tool_calls: [{ index: 0, id: `w${attempts}`, function: {
          name: 'write_file', arguments: JSON.stringify({ path: 'a.js', content: content + padding }),
        } }] });
      }
      if (sys.includes('客观验证角色')) {
        checks++;
        return sendSseDelta(res, { content: '已验证' });
      }
      if (sys.includes('复盘评估器')) return sendSseDelta(res, { content: '{"evaluations":[]}' });
      const actual = fs.readFileSync(path.join(ws, 'a.js'), 'utf8').trim();
      reviews.push(actual);
      const passed = actual === 'fixed';
      sendSseDelta(res, { content: JSON.stringify({ passed, blockers: passed ? [] : ['需修改 a.js'], suggestions: [] }) });
    });
    try {
      const { baseUrl, taskId } = await env.boot();
      if (outage) {
        const rig = env.instance.db.getRigSlots();
        rig.right_arm.locked = true;
        env.instance.db.saveRigSlots(rig);
      }
      await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST', body: JSON.stringify({ content: '创建 a.js', wait: true }),
      });
      const task = env.instance.db.getTask(taskId)!;
      expect(reviews).toEqual(recover ? ['broken', 'fixed'] : ['broken']);
      expect(checks).toBe(reviews.length);
      expect(attempts).toBe(outage ? 4 : 3);
      expect(task.stream.some(item => item.roleTitle?.includes('第3波'))).toBe(false);
      const repairCards = task.stream.filter(item => item.roleTitle?.includes('第2波返工修复'));
      if (outage) {
        expect(repairCards).toHaveLength(1);
        expect(repairCards[0]).toMatchObject({ streaming: false, toolCalls: [], content: expect.stringContaining('空响应') });
        expect(repairCards[0].requestIssues).toHaveLength(3);
      } else {
        expect(repairCards).toHaveLength(2);
        expect(repairCards[0].content).toContain('未检测到文件改动');
      }
      expect(task.state).toBe(recover ? '已完成' : '等你拍板');
    } finally {
      await env.close();
    }
  });

  it('isolates left_arm writes and hands off actual files and conflicts without polluting blind review', async () => {
    const ws = makeTempDir();
    const env = setupMockedServer(ws, (req, _, res) => {
      const sys = String(req.messages[0].content);
      if (sys.includes('工作台的主控')) return sendSseDelta(res, {
        content: JSON.stringify({ message: '开始', adjustmentRequested: false, continueTask: true,
          parallelSubtask: '检查相机并补充独立测试', assignments: [] }),
      });
      const secondary = String(req.messages[1].content).includes('检查相机并补充独立测试');
      if (sys.includes('主执行工程师') || secondary) {
        if (req.messages.some(m => m.role === 'tool')) return sendSseDelta(res, {
          content: secondary ? '副手自述' : '主执行写入了相机',
        });
        const calls: [string, object][] = secondary ? [
          ['write_file', { path: './camera.js', content: 'overwrite' }],
          ['edit_file', { path: 'camera.js', target: 'main', replacement: 'overwrite' }],
          ['run_command', { command: 'echo overwrite > camera.js' }],
          ['inspect_webpage', { screenshotPath: 'camera.js' }],
          ['write_file', { path: 'camera.test.js', content: 'check' }],
        ] : [['write_file', { path: 'camera.js', content: 'main' }]];
        return sendSseDelta(res, { tool_calls: calls.map(([name, args], index) => ({
          index, id: `w${index}`, function: { name, arguments: JSON.stringify(args) },
        })) });
      }
      if (sys.includes('客观验证角色')) return sendSseDelta(res, { content: '验证完成' });
      sendSseDelta(res, { content: '{"passed":true,"blockers":[],"suggestions":[]}' });
    });
    try {
      const { baseUrl, taskId, requests } = await env.boot();
      const rig = env.instance.db.getRigSlots();
      rig.left_arm.modelId = 'glm-5';
      env.instance.db.saveRigSlots(rig);
      env.instance.db.saveSettings({ activePermissionTier: 'turbo' });
      await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST', body: JSON.stringify({ content: '创建相机和独立测试', wait: true }),
      });
      expect(fs.readFileSync(path.join(ws, 'camera.js'), 'utf8')).toBe('main');
      expect(fs.readFileSync(path.join(ws, 'camera.test.js'), 'utf8')).toBe('check');
      const secondary = requests.find(r => String(r.messages[1]?.content).includes('检查相机并补充独立测试'))!;
      expect(secondary.messages[1].content).toContain('主执行写入了相机');
      expect(secondary.messages[1].content).toContain('camera.js');
      const card = env.instance.db.getTask(taskId)!.stream.find(i => i.slotId === 'left_arm')!;
      expect(card.toolCalls?.map(t => t.status)).toEqual(['blocked', 'blocked', 'blocked', 'blocked', 'done']);
      const prompt = (term: string) => requests.find(r => String(r.messages[0].content).includes(term))?.messages[1].content;
      expect(prompt('客观验证角色')).toContain('并行执行');
      expect(prompt('客观验证角色')).toContain('camera.test.js');
      expect(prompt('独立盲审模型')).not.toContain('副手自述');
    } finally {
      await env.close();
    }
  });

  it('automatically triggers a self-healing rework round when blind review reports blockers', async () => {
    const wsDir = makeTempDir('frankenstein-rework-');
    let execCalls = 0;
    let reviewCalls = 0;

    const env = setupMockedServer(wsDir, (req, _idx, res) => {
      const sys = req.messages[0]?.content ?? '';
      const userText = req.messages[1]?.content ?? '';

      if (sys.includes('工作台的主控')) {
        sendSseDelta(res, {
          content: JSON.stringify({
            message: '开始创建带导出接口的页面。',
            adjustmentRequested: false,
            continueTask: true,
            assignments: [],
            briefGoal: '创建带 window.videoExport 接口的 index.html',
            acceptanceCriteria: ['index.html 暴露 window.videoExport'],
            executionBrief: '创建 index.html 并实现 window.videoExport。',
          }),
        });
        return;
      }

      if (sys.includes('主执行工程师')) {
        execCalls += 1;
        if (execCalls === 1) {
          // Pass 1: deliberately omits window.videoExport
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-pass1',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'index.html',
                    content: probeStyle + '<script>console.log("init");</script>\n',
                  }),
                },
              },
            ],
          });
        } else if (execCalls === 2) {
          sendSseDelta(res, { content: '初版 index.html 已写入。' });
        } else if (execCalls === 3) {
          // Rework pass: receives blocker feedback and adds window.videoExport
          expect(userText).toContain('缺少 window.videoExport 接口');
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-rework-edit',
                function: {
                  name: 'edit_file',
                  arguments: JSON.stringify({
                    path: 'index.html',
                    target: 'console.log("init");',
                    replacement: tourFixture,
                  }),
                },
              },
            ],
          });
        } else {
          sendSseDelta(res, { content: '已补齐 window.videoExport 接口。' });
        }
        return;
      }

      if (sys.includes('客观验证角色')) {
        sendSseDelta(res, { content: '文件存在。' });
        return;
      }

      if (sys.includes('复盘评估器')) {
        sendSseDelta(res, { content: '{"evaluations":[]}' });
        return;
      }

      if (sys.includes('多模态视觉监督专家')) {
        return sendSseDelta(res, { content: '{"passed":true,"blockers":[],"suggestions":[]}' });
      }
      // Blind review
      reviewCalls += 1;
      if (reviewCalls === 1) {
        sendSseDelta(res, {
          content:
            '发现缺口：index.html 缺少导出接口。\n{"passed":false,"blockers":["缺少 window.videoExport 接口"],"suggestions":[]}',
        });
      } else {
        sendSseDelta(res, {
          content:
            '复审通过：已补齐 window.videoExport 接口。\n{"passed":true,"blockers":[],"suggestions":[]}',
        });
      }
    });

    try {
      const { baseUrl, taskId } = await env.boot();
      const response = await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          content: '创建 index.html 并提供 window.videoExport 接口',
          wait: true,
        }),
      });
      const payload = (await response.json()) as { ok: boolean; task: TaskRecord };
      expect(payload.ok).toBe(true);
      expect(reviewCalls).toBe(2);
      expect(fs.readFileSync(path.join(wsDir, 'index.html'), 'utf8')).toContain(
        'window.videoExport',
      );
      expect(payload.task.state).toBe('已完成');
    } finally {
      await env.close();
    }
  }, process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1' ? 45000 : 5000);

  it('enforces file policy (blocks traversal and .env, asks in review tier) and supports workspace creation API', async () => {
    const wsDir = makeTempDir('frankenstein-policy-ws-');
    const emptySet = new Set<string>();

    // Direct unit checks on evaluateFilePolicy
    expect(
      evaluateFilePolicy('../escape.txt', 'write', wsDir, 'sandbox', INITIAL_POLICY_RULES, emptySet)
        .verdict,
    ).toBe('deny');
    expect(
      evaluateFilePolicy('.env', 'read', wsDir, 'sandbox', INITIAL_POLICY_RULES, emptySet)
        .verdict,
    ).toBe('deny');
    expect(
      evaluateFilePolicy('sub/.env.local', 'write', wsDir, 'sandbox', INITIAL_POLICY_RULES, emptySet)
        .verdict,
    ).toBe('deny');
    expect(
      evaluateFilePolicy('index.html', 'write', wsDir, 'review', INITIAL_POLICY_RULES, emptySet)
        .verdict,
    ).toBe('ask');
    expect(
      evaluateFilePolicy('index.html', 'write', wsDir, 'sandbox', INITIAL_POLICY_RULES, emptySet)
        .verdict,
    ).toBe('allow');

    // End-to-end review tier permission approval + POST /api/workspace/create
    let execStep = 0;
    const env = setupMockedServer(wsDir, (req, _idx, res) => {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('工作台的主控')) {
        sendSseDelta(res, {
          content: JSON.stringify({
            message: '准备写入 guarded.txt。',
            adjustmentRequested: false,
            continueTask: true,
            assignments: [],
          }),
        });
        return;
      }
      if (sys.includes('主执行工程师')) {
        execStep += 1;
        if (execStep === 1) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-guarded',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({ path: 'guarded.txt', content: 'approved-ok' }),
                },
              },
            ],
          });
        } else {
          sendSseDelta(res, { content: '写入完成。' });
        }
        return;
      }
      sendSseDelta(res, { content: '通过。\n{"passed":true,"blockers":[],"suggestions":[]}' });
    });

    try {
      const { baseUrl, taskId } = await env.boot();
      // 1. Test POST /api/workspace/create creating a brand new isolated folder
      const newFolderPath = path.join(makeTempDir('frankenstein-create-parent-'), 'fresh-harbor');
      const createRes = await fetch(`${baseUrl}/api/workspace/create`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: newFolderPath, taskId }),
      });
      const createPayload = (await createRes.json()) as {
        ok: boolean;
        workspace: { path: string; isGitRepo: boolean };
      };
      expect(createPayload.ok).toBe(true);
      expect(fs.existsSync(newFolderPath)).toBe(true);
      expect(createPayload.workspace.isGitRepo).toBe(false);

      // 2. Switch permission tier to review -> write_file should pause and wait for user approval
      env.instance.db.saveSettings({ activePermissionTier: 'review' });
      const turnPromise = fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '写入 guarded.txt', wait: true }),
      }).then((r) => r.json() as Promise<{ ok: boolean; task: TaskRecord }>);

      // Poll briefly until pending permission card appears
      let pendingPermId: string | null = null;
      for (let i = 0; i < 40; i += 1) {
        const current = env.instance.db.getTask(taskId);
        const perm = current?.stream.find(
          (s) => s.kind === 'permission' && s.permission?.decision === 'pending',
        );
        if (perm) {
          pendingPermId = perm.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(pendingPermId).not.toBeNull();

      // A permission decision must not bypass a manual pause.
      expect(await env.instance.orchestrator.pauseTaskRun(taskId)).toBe(true);
      // Approve the pending write_file permission
      const approveRes = await fetch(
        `${baseUrl}/api/tasks/${taskId}/permissions/${pendingPermId}/resolve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision: 'approved', scope: 'once' }),
        },
      );
      expect(approveRes.ok).toBe(true);
      expect(fs.existsSync(path.join(newFolderPath, 'guarded.txt'))).toBe(false);
      expect(env.instance.orchestrator.resumeTaskRun(taskId)).toBe(true);

      const finalPayload = await turnPromise;
      expect(finalPayload.ok).toBe(true);
      expect(fs.readFileSync(path.join(newFolderPath, 'guarded.txt'), 'utf8')).toBe('approved-ok');
    } finally {
      await env.close();
    }
  });

  it('gives Coordinator (head) real tool_calls to assign WorkBuddy models, spawn specialist roles, and save memory', async () => {
    const wsDir = makeTempDir('frankenstein-coord-tools-');
    let headStep = 0;
    let specialistStep = 0;
    let execStep = 0;

    const env = setupMockedServer(wsDir, (req, _idx, res) => {
      const sys = req.messages[0]?.content ?? '';

      if (sys.includes('工作台的主控')) {
        headStep += 1;
        if (headStep === 1) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-h-list',
                function: { name: 'list_files', arguments: '{"path":"."}' },
              },
              {
                index: 1,
                id: 'tc-h-brief',
                function: {
                  name: 'update_task_brief',
                  arguments: JSON.stringify({
                    goal: '搭建太阳雨小渔港微缩场景并拆分水体着色器模块',
                    acceptanceCriteria: ['创建 src/waterShader.js', '创建 index.html'],
                  }),
                },
              },
              {
                index: 2,
                id: 'tc-h-assign',
                function: {
                  name: 'assign_slot_model',
                  arguments: JSON.stringify({
                    slotId: 'right_arm',
                    modelId: 'deepseek-v4-pro',
                    reason: '选用 WorkBuddy 旗舰编程模型负责主执行',
                  }),
                },
              },
              {
                index: 3,
                id: 'tc-h-spawn',
                function: {
                  name: 'spawn_role',
                  arguments: JSON.stringify({
                    roleTitle: '水面着色器专家',
                    modelId: 'glm-5.4',
                    capability: 'executor',
                    subtask: '创建 src/waterShader.js 导出 createWaterShader',
                    reason: '独立负责三渲二色块化水面着色器',
                    executionPhase: 'before_main',
                  }),
                },
              },
              {
                index: 4,
                id: 'tc-h-mem',
                function: {
                  name: 'remember_note',
                  arguments: JSON.stringify({
                    kind: 'decision',
                    content: '主控采用模块化架构：waterShader 与 index.html 分离',
                  }),
                },
              },
            ],
          });
        } else {
          sendSseDelta(res, {
            content: JSON.stringify({
              message: '已自主选配 WorkBuddy 模型并新建「水面着色器专家」，开始构建场景。',
              adjustmentRequested: false,
              continueTask: true,
              assignments: [],
              executionBrief: '整合水面着色器并写入 index.html。',
            }),
          });
        }
        return;
      }

      if (sys.includes('水面着色器专家')) {
        specialistStep += 1;
        if (specialistStep === 1) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-sp-write',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'src/waterShader.js',
                    content: 'export function createWaterShader() { return { posterized: true }; }\n',
                  }),
                },
              },
            ],
          });
        } else {
          sendSseDelta(res, { content: '已完成 src/waterShader.js 色块化水面着色器模块。' });
        }
        return;
      }

      if (sys.includes('主执行工程师')) {
        execStep += 1;
        if (execStep === 1) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-ex-write',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'index.html',
                    content: '<!doctype html>' + probeStyle + '<script type="module">import { createWaterShader } from "./src/waterShader.js"; console.log(createWaterShader());</script>\n',
                  }),
                },
              },
            ],
          });
        } else {
          sendSseDelta(res, { content: '已完成 index.html 集成。' });
        }
        return;
      }

      sendSseDelta(res, {
        content: '核验与盲审全部通过。\n{"passed":true,"blockers":[],"suggestions":[]}',
      });
    });

    try {
      const { baseUrl, taskId } = await env.boot();
      // Configure WorkBuddy provider & models and empty all non-head slots (single M4 cold start!)
      const existingProviders = env.instance.db.getProviders();
      const mockBaseUrl = existingProviders[0].baseUrl;
      env.instance.db.saveProviders([
        {
          ...existingProviders[0],
          id: 'workbuddy-gateway',
          name: 'WorkBuddy',
          baseUrl: mockBaseUrl,
          apiKeyRef: 'KEYCHAIN://MOCK_AGENTIC_KEY',
        },
      ]);
      const wbModels = ['minimax-m4', 'deepseek-v4-pro', 'glm-5.4', 'hy4flash-free'].map((m) => ({
        ...env.instance.db.getModels()[0],
        id: `workbuddy-gateway:${m}`,
        providerId: 'workbuddy-gateway',
        providerName: 'WorkBuddy',
        name: m,
        modelId: m,
      }));
      env.instance.db.saveModels(wbModels);
      const coldSlots = buildAssignmentsFromPreset(RIG_PRESETS[0]);
      for (const k of Object.keys(coldSlots) as (keyof typeof coldSlots)[]) {
        coldSlots[k].modelId = k === 'head' ? 'workbuddy-gateway:minimax-m4' : null;
        coldSlots[k].locked = false;
      }
      env.instance.db.saveRigSlots(coldSlots);

      const response = await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          content:
            '# Three.js 微缩场景：太阳雨中的小渔港堤岸\n请构建水体着色器与入口页面。\n你自己选择你还需要哪些模型吧 只能选择workbuddy目录下的',
          wait: true,
        }),
      });
      const payload = (await response.json()) as { ok: boolean; task: TaskRecord };
      expect(payload.ok).toBe(true);
      expect(payload.task.state).toBe('已完成');

      // Coordinator used real toolCalls
      const headItem = payload.task.stream.find((s) => s.slotId === 'head' && s.kind === 'agent');
      const headLabels = (headItem?.toolCalls ?? []).map((t) => t.label).join(' | ');
      expect(headLabels).toContain('列出目录');
      expect(headLabels).toContain('更新任务简报');
      expect(headLabels).toContain('新建角色：水面着色器专家');

      // Assigned slot is strictly from workbuddy-gateway
      expect(env.instance.db.getRigSlots().right_arm.modelId).toBe(
        'workbuddy-gateway:deepseek-v4-pro',
      );

      // Custom role persisted in customRoles, roleProfiles, and role_spawn card
      expect(payload.task.customRoles?.some((r) => r.roleTitle === '水面着色器专家')).toBe(true);
      expect(
        payload.task.roleProfiles.some(
          (rp) => rp.isCustomRole && rp.roleTitle === '水面着色器专家',
        ),
      ).toBe(true);
      expect(
        payload.task.stream.some(
          (s) => s.kind === 'role_spawn' && s.roleSpawn?.newRoleTitle === '水面着色器专家',
        ),
      ).toBe(true);

      // Both specialist and main executor files exist on disk
      expect(fs.existsSync(path.join(wsDir, 'src/waterShader.js'))).toBe(true);
      expect(fs.existsSync(path.join(wsDir, 'index.html'))).toBe(true);

      // Per-role memory persisted both in task.roleMemories and SQLite project_role_memories
      expect(payload.task.roleMemories?.['slot:head']?.entries.length).toBeGreaterThanOrEqual(1);
      const persistedMemories = env.instance.db.getProjectRoleMemories(wsDir);
      expect(persistedMemories['slot:head']).toBeDefined();
      expect(persistedMemories['slot:right_arm']).toBeDefined();
      expect(persistedMemories['slot:torso']).toBeDefined();
    } finally {
      await env.close();
    }
  });

  it('supports sub-role request_role_spawn approved by Coordinator and persists per-role memory across tasks', async () => {
    const wsDir = makeTempDir('frankenstein-subspawn-mem-');
    let execStep = 0;
    let helperStep = 0;

    const env = setupMockedServer(wsDir, (req, _idx, res) => {
      const sys = req.messages[0]?.content ?? '';
      const userText = req.messages[1]?.content ?? '';

      if (sys.includes('工作台的主控')) {
        sendSseDelta(res, {
          content: JSON.stringify({
            message: '安排主执行实施并按需申请专项助手。',
            adjustmentRequested: false,
            continueTask: true,
            assignments: [],
            executionBrief: '创建 index.html 并补齐导出验证脚本。',
          }),
        });
        return;
      }

      if (sys.includes('导出接口测试员')) {
        helperStep += 1;
        if (helperStep === 1) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-helper-w',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'scratch/verify-export.js',
                    content: 'console.log("videoExport ok");\n',
                  }),
                },
              },
            ],
          });
        } else {
          sendSseDelta(res, { content: '已在 scratch/verify-export.js 完成导出接口校验脚本。' });
        }
        return;
      }

      if (sys.includes('主执行工程师')) {
        if (userText.includes('第二任务记忆检查')) {
          sendSseDelta(res, { content: '已召回项目持久记忆并确认。' });
          return;
        }
        execStep += 1;
        if (execStep === 1) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-sub-1',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'index.html',
                    content: '<!doctype html><title>Harbor</title>\n',
                  }),
                },
              },
              {
                index: 1,
                id: 'tc-sub-2',
                function: {
                  name: 'request_role_spawn',
                  arguments: JSON.stringify({
                    roleTitle: '导出接口测试员',
                    subtask: '在 scratch/verify-export.js 编写导出验证脚本',
                    reason: '专项负责导出脚本，保持主执行聚焦渲染模块',
                  }),
                },
              },
              {
                index: 2,
                id: 'tc-sub-mem',
                function: {
                  name: 'remember_note',
                  arguments: JSON.stringify({
                    kind: 'lesson',
                    content: 'HARBOR_MEMORY_SENTINEL_42: 入口固定为 index.html',
                  }),
                },
              },
            ],
          });
        } else {
          sendSseDelta(res, { content: '主执行与导出接口测试员已协同完成。' });
        }
        return;
      }

      sendSseDelta(res, {
        content: '审查通过。\n{"passed":true,"blockers":[],"suggestions":[]}',
      });
    });

    try {
      const { baseUrl, taskId, requests } = await env.boot();
      const res1 = await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '搭建页面并补齐导出验证脚本', wait: true }),
      });
      const p1 = (await res1.json()) as { ok: boolean; task: TaskRecord };
      expect(p1.ok).toBe(true);
      expect(fs.existsSync(path.join(wsDir, 'scratch/verify-export.js'))).toBe(true);

      const spawnCard = p1.task.stream.find(
        (s) => s.kind === 'role_spawn' && s.roleSpawn?.newRoleTitle === '导出接口测试员',
      );
      expect(spawnCard?.roleSpawn?.requestedBy).toContain('主执行');
      expect(spawnCard?.roleSpawn?.approvedBy).toContain('主控');

      // Create a brand new Task 2 on the SAME workspacePath and verify per-role memory recall + blind isolation
      const task2 = structuredClone(env.instance.db.getTask(taskId)!);
      task2.id = `task-mem-verify-${Date.now()}`;
      task2.stream = [];
      task2.roleMemories = {};
      task2.turnCount = 0;
      env.instance.db.saveTask(task2);

      const beforeTask2Count = requests.length;
      const res2 = await fetch(`${baseUrl}/api/tasks/${task2.id}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '第二任务记忆检查', wait: true }),
      });
      const p2 = (await res2.json()) as { ok: boolean; task: TaskRecord };
      expect(p2.ok).toBe(true);

      const task2Reqs = requests.slice(beforeTask2Count);
      const execReq2 = task2Reqs.find((r) => r.messages[0]?.content.includes('主执行工程师'));
      const reviewReq2 = task2Reqs.find((r) => r.messages[0]?.content.includes('独立盲审模型'));
      // Executor recalls its own persisted project memory from Task 1!
      expect(execReq2?.messages[1]?.content).toContain('HARBOR_MEMORY_SENTINEL_42');
      // Blind reviewer (torso) does NOT leak executor's memory!
      expect(reviewReq2?.messages[1]?.content).not.toContain('HARBOR_MEMORY_SENTINEL_42');
    } finally {
      await env.close();
    }
  });

  it.each([false, true])('runs chest blueprint and multimodal eyes visual QA with pinned recovery (outage=%s)', async (outage) => {
    process.env.FRANKENSTEIN_TEST_EYES_IMAGES = '1';
    const wsDir = makeTempDir('frankenstein-eyes-');
    const tinyPngBuf = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAD0lEQVR4nGP4z8DAwMDAxAAH/QH7/8N+AAAAAElFTkSuQmCC',
      'base64',
    );
    fs.mkdirSync(path.join(wsDir, 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'scratch', 'eyes-pass1-overview.png'), tinyPngBuf);
    fs.writeFileSync(path.join(wsDir, 'scratch', 'eyes-pass2-overview.png'), tinyPngBuf);

    let headStep = 0;
    let execStep = 0;
    let eyesCalls = 0;
    let chestCalled = false;
    let eyesSawImageUrl = false;

    const env = setupMockedServer(wsDir, (req, _idx, res) => {
      const sys = typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';

      if (sys.includes('工作台的主控')) {
        headStep += 1;
        if (headStep === 1) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-head-chest',
                function: {
                  name: 'assign_slot_model',
                  arguments: JSON.stringify({
                    slotId: 'chest',
                    modelId: 'minimax-m4',
                    reason: '规划空间坐标蓝图',
                  }),
                },
              },
              {
                index: 1,
                id: 'tc-head-eyes',
                function: {
                  name: 'assign_slot_model',
                  arguments: JSON.stringify({
                    slotId: 'eyes',
                    modelId: 'minimax-m4',
                    reason: '多模态视觉监督',
                  }),
                },
              },
            ],
          });
        } else {
          // Deliberately omit `reason` inside assignments to verify clean parse & no raw JSON leak
          sendSseDelta(res, {
            content: JSON.stringify({
              message: '已完成规划与视觉监督分工，马上启动三维场景搭建。',
              adjustmentRequested: true,
              continueTask: true,
              assignments: [
                { slotId: 'chest', role: '规划', modelId: 'minimax-m4' },
                { slotId: 'eyes', role: '监督', modelId: 'minimax-m4' },
              ],
            }),
          });
        }
        return;
      }

      if (sys.includes('架构与空间规划师')) {
        chestCalled = true;
        sendSseDelta(res, {
          content: '## 空间坐标契约\n- 水域象限留空，严禁实心底座遮挡水体\n- main.js 必须调用全部模块',
        });
        return;
      }

      if (sys.includes('主执行工程师')) {
        execStep += 1;
        if (execStep === 1) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-e-write-1',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'index.html',
                    content: '<!doctype html><canvas id="scene"></canvas><script>// v1 opaque base</script>',
                  }),
                },
              },
            ],
          });
        } else if (execStep === 2) {
          sendSseDelta(res, { content: '首版场景已写入 index.html。' });
        } else if (execStep === 3) {
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-e-write-2',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'index.html',
                    content: '<!doctype html><canvas id="scene"></canvas><script>// v2 open turquoise water</script>',
                  }),
                },
              },
            ],
          });
        } else {
          sendSseDelta(res, { content: '已按视觉监督反馈挖空水域象限并修复雾效。' });
        }
        return;
      }

      if (sys.includes('多模态视觉监督专家')) {
        eyesCalls += 1;
        if (outage || eyesCalls === 1) return void res.writeHead(503).end();
        const userContent = req.messages[1]?.content;
        if (
          Array.isArray(userContent) &&
          userContent.some(
            (part) =>
              typeof part === 'object' &&
              part !== null &&
              (part as { type?: string }).type === 'image_url',
          )
        ) {
          eyesSawImageUrl = true;
        }
        if (eyesCalls === 2) {
          sendSseDelta(res, {
            content:
              '总览截图中灰白水泥底座盖住了水域，看不到半透明青绿水体。\n{"passed":false,"blockers":["底座不透明水泥盖住水域，请只保留L形码头实体并挖空水域象限"],"suggestions":[]}',
          });
        } else {
          sendSseDelta(res, {
            content:
              '复核截图显示 L 形码头、半透明青绿水体与水下剖面清晰可见。\n{"passed":true,"blockers":[],"suggestions":[]}',
          });
        }
        return;
      }

      if (sys.includes('独立的客观验证角色')) {
        sendSseDelta(res, { content: '无头检查 0 报错、0 404，画布非空白。' });
        return;
      }

      sendSseDelta(res, {
        content: '盲审核对完成。\n{"passed":true,"blockers":[],"suggestions":[]}',
      });
    });

    try {
      const { baseUrl, taskId } = await env.boot();
      const res = await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          content:
            '请调整分工，规划与视觉监督模型均指定 minimax-m4，制作一个 Three.js 太阳雨小渔港微缩场景，包含半透明青绿水体剖面、L形码头与可见室内。' +
            '场景细节要求：'.repeat(40),
          wait: true,
        }),
      });
      const payload = (await res.json()) as { ok: boolean; task: TaskRecord };
      expect(payload.ok).toBe(true);
      expect(eyesCalls).toBe(3);
      const firstReview = payload.task.stream.find(item => item.slotId === 'eyes' && item.kind === 'agent');
      expect(firstReview?.requestIssues?.[0]).toContain('503');
      if (outage) {
        expect(payload.task.state).toBe('等你拍板');
        expect(payload.task.stream.some(item => item.slotId === 'torso')).toBe(false);
        expect(firstReview?.streaming).toBe(false);
        return;
      }
      expect(payload.task.state).toBe('已完成');
      expect(chestCalled).toBe(true);
      expect(eyesSawImageUrl).toBe(true);

      // Head message must be clean prose, NOT raw JSON
      const headMsg = payload.task.stream.find(
        (m) => m.kind === 'agent' && m.slotId === 'head',
      );
      expect(headMsg?.content).toBe('已完成规划与视觉监督分工，马上启动三维场景搭建。');

      // No duplicate role_spawn for chest/eyes
      const spawnCards = payload.task.stream.filter((m) => m.kind === 'role_spawn');
      expect(spawnCards).toHaveLength(2);

      // Rework wave 2 must have run because eyes flagged a visual blocker on wave 1
      expect(fs.readFileSync(path.join(wsDir, 'index.html'), 'utf8')).toContain(
        'v2 open turquoise water',
      );

      // Both chest and eyes recorded persistent memories
      expect(payload.task.roleMemories?.['slot:chest']?.entries.length).toBeGreaterThan(0);
      expect(payload.task.roleMemories?.['slot:eyes']?.entries.length).toBeGreaterThan(0);
    } finally {
      await env.close();
    }
  });

  it('recovers when a deep-reasoning executor exhausts output budget inside reasoning_content', async () => {
    const wsDir = makeTempDir('frankenstein-reasoning-nudge-');
    let execStep = 0;
    let sawNudgeMessage = false;

    const env = setupMockedServer(wsDir, (req, _idx, res) => {
      const sys = typeof req.messages[0]?.content === 'string' ? req.messages[0].content : '';

      if (sys.includes('工作台的主控')) {
        sendSseDelta(res, {
          content: JSON.stringify({
            message: '立即由 M4 开始编写 index.html。',
            adjustmentRequested: false,
            continueTask: true,
            assignments: [],
            executionBrief: '创建 index.html。',
          }),
        });
        return;
      }

      if (sys.includes('主执行工程师')) {
        execStep += 1;
        if (execStep === 1) {
          // Simulate reasoning_content exhausting max_tokens with empty content & no tool calls
          sendSseDelta(res, {
            reasoning_content: '正在详细推演所有模块结构与坐标布局……'.repeat(20),
          });
          return;
        }
        if (execStep === 2) {
          const allText = req.messages
            .map((m) => (typeof m.content === 'string' ? m.content : ''))
            .join('\n');
          sawNudgeMessage = allText.includes('没有返回可执行的工具调用或正文') &&
            allText.includes('不要重复已经完成的操作') &&
            !allText.includes('耗尽了单步输出预算') &&
            !allText.includes('已完成内部设计推演') &&
            !allText.includes('150 字') &&
            !allText.includes('正在详细推演所有模块结构与坐标布局');
          sendSseDelta(res, {
            tool_calls: [
              {
                index: 0,
                id: 'tc-after-nudge',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'index.html',
                    content: '<!doctype html>' + probeStyle + '<title>Recovered After Reasoning Nudge</title>',
                  }),
                },
              },
            ],
          });
          return;
        }
        sendSseDelta(res, { content: '已分步落盘 index.html。' });
        return;
      }

      if (sys.includes('独立的客观验证角色')) {
        sendSseDelta(res, { content: '检查通过。' });
        return;
      }

      sendSseDelta(res, {
        content: '盲审通过。\n{"passed":true,"blockers":[],"suggestions":[]}',
      });
    });

    try {
      const { baseUrl, taskId } = await env.boot();
      const res = await fetch(`${baseUrl}/api/tasks/${taskId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: '创建 index.html 页面', wait: true }),
      });
      const payload = (await res.json()) as { ok: boolean; task: TaskRecord };
      expect(payload.ok).toBe(true);
      expect(payload.task.state).toBe('已完成');
      expect(sawNudgeMessage).toBe(true);
      expect(fs.existsSync(path.join(wsDir, 'index.html'))).toBe(true);
    } finally {
      await env.close();
    }
  });
});
