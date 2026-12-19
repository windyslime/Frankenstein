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
import { createFrankensteinServer } from '../../server/index';
import { evaluateCommandPolicy } from '../../server/policy';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';
import { buildAssignmentsFromPreset, RIG_PRESETS } from '../data/anatomicalSlots';

describe('Frankenstein Real Local Backend & Policy Engine', () => {
  const tempDirs: string[] = [];

  const makeTempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frankenstein-test-'));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    delete process.env.FRANKENSTEIN_DISABLE_KEYCHAIN;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts with no pretend models, conversations or benchmarks, even on restart', async () => {
    const dataDir = makeTempDir();
    for (let i = 0; i < 2; i++) {
      const app = createFrankensteinServer({ dataDir });
      try {
        expect(app.db.getModels()).toHaveLength(0);
        expect(app.db.getTasks()).toHaveLength(0);
        expect(app.db.getSettings().activeTaskId).toBe('');
        expect(app.db.getBenchmarks()).toHaveLength(0);
        expect(app.db.getProviders().every(p => p.status === 'untested' && !p.lastLatencyMs)).toBe(true);
      } finally {
        await app.close();
      }
    }
  });

  it('reserves a fresh directory without changing the current workspace or reusing a duplicate', async () => {
    const root = makeTempDir();
    const instance = createFrankensteinServer({ dataDir: makeTempDir(), defaultWorkspace: root });
    const home = vi.spyOn(os, 'homedir').mockReturnValue(root);
    try {
      await new Promise<void>(resolve => instance.server.listen(0, '127.0.0.1', resolve));
      const { port } = instance.server.address() as AddressInfo;
      const create = (name: string) => fetch(`http://127.0.0.1:${port}/api/workspace/create`, {
        method: 'POST', body: JSON.stringify({ name, taskId: INITIAL_TASKS[0].id }),
      });
      instance.db.saveTask({ ...INITIAL_TASKS[0], workspacePath: root });
      const result = await (await create('work')).json();
      expect(result.workspace.path).toBe(path.join(root, 'Documents', 'FrankensteinWorkspaces', 'work'));
      expect(instance.db.getSettings().workspacePath).toBe(root);
      expect(instance.db.getTask(INITIAL_TASKS[0].id)?.workspacePath).toBe(root);
      expect((await create('work')).status).toBe(409);
      expect((await create('..')).ok).toBe(false);
    } finally {
      home.mockRestore();
      await instance.close();
    }
  });

  it('deterministically evaluates policy rules across Review, Sandbox, and Turbo tiers', () => {
    const emptyApproved = new Set<string>();

    expect(
      evaluateCommandPolicy('pnpm test', 'sandbox', INITIAL_POLICY_RULES, emptyApproved)
        .verdict,
    ).toBe('allow');

    expect(
      evaluateCommandPolicy(
        'pnpm add left-pad',
        'sandbox',
        INITIAL_POLICY_RULES,
        emptyApproved,
      ).verdict,
    ).toBe('ask');

    expect(
      evaluateCommandPolicy(
        'rm -rf /tmp/something',
        'sandbox',
        INITIAL_POLICY_RULES,
        emptyApproved,
      ).verdict,
    ).toBe('deny');

    expect(
      evaluateCommandPolicy('pnpm test', 'review', INITIAL_POLICY_RULES, emptyApproved)
        .verdict,
    ).toBe('ask');

    expect(
      evaluateCommandPolicy(
        'pnpm add left-pad',
        'turbo',
        INITIAL_POLICY_RULES,
        emptyApproved,
      ).verdict,
    ).toBe('allow');
  });

  it('verifies an onboarding key before replacing the stored credential', async () => {
    process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = '1';
    const dataDir = makeTempDir();
    const providerKey = 'test-valid-123456789';
    const invalidKey = 'test-rejected-987654321';
    const upstream = http.createServer((request, response) => {
      if (request.url === '/v1/models' && request.headers.authorization === `Bearer ${providerKey}`) {
        response.writeHead(200).end('{"data":[]}');
        return;
      }
      response.writeHead(401).end(`Rejected ${request.headers.authorization}`);
    });
    const instance = createFrankensteinServer({ dataDir, defaultWorkspace: process.cwd() });

    try {
      await Promise.all([
        new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve)),
        new Promise<void>((resolve) => instance.server.listen(0, '127.0.0.1', resolve)),
      ]);
      const upstreamPort = (upstream.address() as AddressInfo).port;
      const serverPort = (instance.server.address() as AddressInfo).port;
      const provider = {
        ...instance.db.getProviders().find((item) => item.id === 'deepseek')!,
        baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
        apiKeyRef: 'KEYCHAIN://FRANKENSTEIN_ONBOARDING_TEST_KEY',
        status: 'untested' as const,
      };
      instance.db.saveProviders([provider]);
      instance.vault.setSecret(provider.apiKeyRef, 'test-old-credential');

      const verify = (secret: string) => fetch(`http://127.0.0.1:${serverPort}/api/providers/deepseek/secret`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secret, verify: true }),
      });

      const rejected = await verify(invalidKey);
      expect(rejected.status).toBe(422);
      const error = await rejected.text();
      expect(error).toContain('服务商拒绝了此密钥');
      expect(error).not.toContain(invalidKey);
      expect(instance.vault.getSecret(provider.apiKeyRef)).toBe('test-old-credential');
      expect(instance.db.getProviders()[0].status).toBe('untested');

      const accepted = await verify(providerKey);
      expect(accepted.ok).toBe(true);
      const payload = await accepted.json();
      expect(payload.provider).toMatchObject({ status: 'connected', hasSecret: true });
      expect(JSON.stringify(payload)).not.toContain(providerKey);
      expect(instance.vault.getSecret(provider.apiKeyRef)).toBe(providerKey);
      expect(instance.db.getProviders()[0].status).toBe('connected');
    } finally {
      await Promise.all([
        instance.close(),
        new Promise<void>((resolve) => upstream.close(() => resolve())),
      ]);
    }
  });

  it.each([
    { name: 'assignment-only request', continueTask: false, requested: true, blocked: false },
    { name: 'assignment and execution request', continueTask: true, requested: true, blocked: false },
    { name: 'ordinary task without assignment authorization', continueTask: true, requested: false, blocked: false },
    { name: 'locked role', continueTask: true, requested: true, blocked: true },
    { name: 'unknown model', continueTask: true, requested: true, blocked: true },
    { name: 'malformed plan', continueTask: false, requested: true, blocked: true },
    { name: 'concurrent manual edit', continueTask: true, requested: true, blocked: true },
  ])('handles coordinator decisions for $name through the message API', async (scenario) => {
    process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = '1';
    const dataDir = makeTempDir();
    const instance = createHistoricalReplayServer({ dataDir, defaultWorkspace: process.cwd() });
    const requests: { model: string; messages: { content: string }[] }[] = [];
    const models = INITIAL_MODELS.map((model) => ({ ...model, providerId: 'test-provider' }));
    const coordinator = models.find((model) => model.id === 'claude-opus-4-6')!;
    const selected = models.find((model) => model.id === 'minimax-m4')!;
    const slots = buildAssignmentsFromPreset(RIG_PRESETS[0]);
    slots.torso.locked = scenario.name === 'locked role';
    const initialExecutor = slots.right_arm.modelId;
    const concurrentModelId = slots.eyes.modelId;
    const upstream = http.createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => { body += chunk.toString(); });
      request.on('end', () => {
        requests.push(JSON.parse(body));
        if (requests.length === 1 && scenario.name === 'concurrent manual edit') {
          const updated = instance.db.getRigSlots();
          updated.right_arm.modelId = concurrentModelId;
          instance.db.saveRigSlots(updated);
        }
        const output = requests.length > 1 ? '已核对真实输出。' : scenario.name === 'malformed plan' ? '{"message":' : JSON.stringify({
          message: '## 分工安排\n\n按用户要求选择模型。',
          adjustmentRequested: scenario.requested,
          continueTask: scenario.continueTask,
          assignments: [
            { slotId: 'right_arm', modelId: scenario.name === 'unknown model' ? 'missing-model' : selected.id, reason: '匹配执行能力与成本' },
            ...(scenario.name === 'locked role' ? [{ slotId: 'torso', modelId: selected.id, reason: '调整审查模型' }] : []),
          ],
        });
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: output } }] })}\n\ndata: [DONE]\n\n`);
      });
    });

    try {
      await Promise.all([
        new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve)),
        new Promise<void>((resolve) => instance.server.listen(0, '127.0.0.1', resolve)),
      ]);
      instance.db.saveModels(models);
      instance.db.saveProviders([{
        ...instance.db.getProviders()[0], id: 'test-provider', protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`,
        apiKeyRef: 'KEYCHAIN://ASSIGNMENT_TEST',
      }]);
      instance.vault.setSecret('KEYCHAIN://ASSIGNMENT_TEST', 'test-assignment-key');
      instance.db.saveRigSlots(slots);
      const task = structuredClone(INITIAL_TASKS[0]);
      task.workspacePath = process.cwd();
      task.coordinatorModelId = coordinator.id;
      task.pendingCoordinatorModelId = null;
      task.stream = [];
      instance.db.saveTask(task);
      const previousCommand = task.terminalOutput.command;
      const response = await fetch(`http://127.0.0.1:${(instance.server.address() as AddressInfo).port}/api/tasks/${task.id}/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ content: scenario.requested
          ? `请按能力和成本调整分工，将主执行切换至 \`${selected.id}\`${scenario.continueTask ? '，然后运行 echo assignment-ok' : ''}`
          : '请运行 echo assignment-ok', wait: true }),
      });
      const result = await response.json();
      expect(result.ok).toBe(true);
      expect(requests[0].messages[1].content).toContain('当前分工');
      expect(requests[0].messages[1].content).toContain(selected.id);
      expect(requests[0].messages[1].content).toContain('capabilities');
      const applied = scenario.requested && !scenario.blocked;
      expect(instance.db.getRigSlots().right_arm.modelId).toBe(applied
        ? selected.id : scenario.name === 'concurrent manual edit' ? concurrentModelId : initialExecutor);
      expect(result.task.stream.filter((item: { kind: string }) => item.kind === 'role_spawn')).toHaveLength(applied ? 1 : 0);
      expect(instance.db.getTask(task.id)?.ledger.some((event) => event.detail.includes('按用户要求调整分工'))).toBe(applied);
      if (scenario.blocked || !scenario.continueTask) {
        expect(requests).toHaveLength(1);
        expect(result.task.terminalOutput.command).toBe(previousCommand);
      } else {
        expect(requests[1].model).toBe(applied ? selected.modelId : models.find((model) => model.id === initialExecutor)!.modelId);
        expect(result.task.terminalOutput.lines.join('\n')).toContain('assignment-ok');
      }
      expect(result.task.running).toBe(false);
      expect(result.task.state).toBe(scenario.blocked ? '等你拍板' : '已完成');
      expect(result.task.spentCny).toBeGreaterThan(task.spentCny);
    } finally {
      await Promise.all([
        instance.close(),
        new Promise<void>((resolve) => upstream.close(() => resolve())),
      ]);
    }
    if (scenario.requested && !scenario.blocked) {
      const reopened = createFrankensteinServer({ dataDir, defaultWorkspace: process.cwd() });
      expect(reopened.db.getRigSlots().right_arm.modelId).toBe(selected.id);
      await reopened.close();
    }
  });

  it('ends a request about assignments when no coordinator provider is available', async () => {
    process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = '1';
    const instance = createHistoricalReplayServer({ dataDir: makeTempDir(), defaultWorkspace: process.cwd() });
    try {
      const task = structuredClone(INITIAL_TASKS[0]);
      instance.db.saveTask(task);
      instance.db.saveModels(INITIAL_MODELS);
      const slots = instance.db.getRigSlots();
      const result = await instance.orchestrator.runTaskTurn(task.id, '请调整分工，主执行用 `minimax-m4`');
      expect(result?.state).toBe('等你拍板');
      expect(result?.running).toBe(false);
      expect(result?.stream.at(-1)?.content).toContain('主控未能生成分工计划');
      expect(result?.terminalOutput).toEqual(task.terminalOutput);
      expect(instance.db.getRigSlots().right_arm.modelId).toBe(slots.right_arm.modelId);
    } finally {
      await instance.close();
    }
  });

  it('boots real SQLite server, inspects real workspace, stores masked secrets, runs real commands, and persists across restarts', async () => {
    process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = '1';
    const dataDir = makeTempDir();
    const repoDir = process.cwd();

    const instance1 = createHistoricalReplayServer({
      dataDir,
      defaultWorkspace: repoDir,
    });
    await new Promise<void>((resolve) =>
      instance1.server.listen(0, '127.0.0.1', resolve),
    );
    const port1 = (instance1.server.address() as AddressInfo).port;
    const base1 = `http://127.0.0.1:${port1}`;

    try {
      // 1. Health & Bootstrap
      const health = await (await fetch(`${base1}/api/health`)).json();
      expect(health.ok).toBe(true);
      expect(fs.existsSync(path.join(dataDir, 'frankenstein.db'))).toBe(true);

      const boot = await (await fetch(`${base1}/api/bootstrap`)).json();
      expect(boot.providers.length).toBeGreaterThanOrEqual(7);
      expect(boot.workspace.isGitRepo).toBe(true);
      expect(boot.workspace.topFiles).toContain('package.json');

      // 2. Save masked secret & verify plaintext is never exposed
      const secretRes = await (
        await fetch(`${base1}/api/providers/deepseek/secret`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ secret: 'sk-test-1234567890abcdef' }),
        })
      ).json();
      expect(secretRes.ok).toBe(true);
      expect(secretRes.provider.hasSecret).toBe(true);
      expect(secretRes.provider.secretPreview).toBe('sk-t••••def');
      expect(JSON.stringify(secretRes)).not.toContain('sk-test-1234567890abcdef');

      // 3. Execute a real whitelisted local command through orchestrator
      const taskId = INITIAL_TASKS[0].id;
      instance1.db.saveTask({ ...INITIAL_TASKS[0], workspacePath: repoDir });
      instance1.db.saveModels([INITIAL_MODELS[0]]);
      const runRes = await (
        await fetch(`${base1}/api/tasks/${encodeURIComponent(taskId)}/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            content: '请帮我运行 `echo frankenstein-local-ok` 并检查输出',
            wait: true,
          }),
        })
      ).json();
      expect(runRes.ok).toBe(true);
      expect(runRes.task.terminalOutput.command).toBe('echo frankenstein-local-ok');
      expect(runRes.task.terminalOutput.exitCode).toBe(0);
      expect(runRes.task.terminalOutput.lines.join('\n')).toContain(
        'frankenstein-local-ok',
      );
      expect(runRes.task.state).toBe('已完成');
    } finally {
      await instance1.close();
    }

    // 4. Restart server on the same SQLite directory and verify persistence
    const instance2 = createFrankensteinServer({
      dataDir,
      defaultWorkspace: repoDir,
    });
    await new Promise<void>((resolve) =>
      instance2.server.listen(0, '127.0.0.1', resolve),
    );
    const port2 = (instance2.server.address() as AddressInfo).port;
    const base2 = `http://127.0.0.1:${port2}`;

    try {
      const boot2 = await (await fetch(`${base2}/api/bootstrap`)).json();
      const deepseek = boot2.providers.find(
        (p: { id: string }) => p.id === 'deepseek',
      );
      expect(deepseek.hasSecret).toBe(true);
      expect(boot2.tasks[0].terminalOutput.lines.join('\n')).toContain(
        'frankenstein-local-ok',
      );
    } finally {
      await instance2.close();
    }
  });
});
