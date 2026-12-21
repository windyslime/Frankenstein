// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { createEmptyRig } from '../data/anatomicalSlots';
import { INITIAL_MODELS } from './models';
import type { AddressInfo } from 'node:net';
import { it, expect, vi } from 'vitest';
import { createFrankensteinServer } from '../../server/index';
import { newBoard } from '../../server/lifecycle';
import { bindChildLifetime, separateProcessGroup } from '../../server/childLifetime';

async function runWorkbench(url: string, root: string, profile: string, scenario: 'startup' | 'autonomy') {
  const electron: string = createRequire(import.meta.url)('electron');
  const out = process.env.FRANKENSTEIN_QA_CAPTURE;
  const child = spawn(electron, ['scripts/qa/workbench.cjs', url, profile, out ?? '', scenario], {
    detached: separateProcessGroup,
    env: {
      HOME: root,
      PATH: process.env.PATH,
      TMPDIR: root,
      DISPLAY: process.env.DISPLAY,
      LANG: process.env.LANG,
      SystemRoot: process.env.SystemRoot,
    },
  });
  let log = '';
  child.stderr.on('data', (chunk) => {
    log += chunk;
  });
  child.stdout.on('data', (chunk) => {
    log += chunk;
  });
  bindChildLifetime(child, undefined, 45000);
  const exit = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  expect(exit, log).toBe(0);
  return log;
}

it.runIf(process.env.FRANKENSTEIN_WORKBENCH_E2E === '1')(
  'uses the built app with a temporary real daemon, SQLite and Electron',
  async () => {
    vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-qa-'));
    const ws = path.join(root, 'workspace');
    const profile = path.join(root, 'profile');
    fs.mkdirSync(ws);
    fs.mkdirSync(profile);
    const local = createFrankensteinServer({
      dataDir: path.join(root, 'db'),
      defaultWorkspace: ws,
      serveDist: true,
    });
    try {
      await new Promise<void>((resolve) => local.server.listen(0, '127.0.0.1', resolve));
      const url = 'http://127.0.0.1:' + (local.server.address() as AddressInfo).port;
      const id = 'workbench-qa';
      const created = await fetch(url + '/api/tasks', {
        method: 'POST',
        body: JSON.stringify({ task: { id, title: '工作台验收', mode: 'frankenstein', budgetCny: 1 } }),
      });
      expect(created.status).toBe(200);
      const task = local.db.getTask(id)!;
      const board = (task.runtime = newBoard(task, task.title, ws, 'empty'));
      local.db.runs.record(task, 'TaskCreated', task.title);
      local.db.runs.record(task, 'StateChanged', '理解', { next: 'Understanding' });
      board.recovery = { reason: '模拟中断，等待用户决定', unresolved: [], previousState: 'Understanding' };
      local.db.runs.record(task, 'TaskInterrupted', board.recovery.reason, { next: 'Paused' });
      const log = await runWorkbench(url, root, profile, 'startup');
      expect(log).toContain('"phase":"compact"');
      expect(local.db.getTask(id)).toMatchObject({
        runtime: { state: 'Cancelled' },
        preferences: { mode: 'compete' },
      });
      expect(local.db.knowledge.entries(ws)).toMatchObject([{ kind: 'user', text: '沿用原有格式' }]);
    } finally {
      await local.close();
      fs.rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  },
  60000,
);

// Drive the production composer, real SSE daemon, isolated Node runner and
// on-disk publication. Only the model transport uses a loopback fixture.
it.runIf(process.env.FRANKENSTEIN_WORKBENCH_E2E === '1' && process.platform === 'darwin')(
  'delivers a document-based repair and runs the next local task from the desktop composer',
  async () => {
    vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-solo-'));
    const ws = path.join(root, 'project'),
      profile = path.join(root, 'profile');
    fs.mkdirSync(ws);
    fs.mkdirSync(profile);
    const fixed = 'exports.shipping=n=>n>=1000?0:300;\n';
    const originalTest =
      "const assert=require('node:assert/strict'); const {shipping}=require('./shipping'); assert.equal(shipping(999),300); assert.equal(shipping(1000),0);\n";
    fs.writeFileSync(path.join(ws, 'shipping.js'), 'exports.shipping=()=>0;\n');
    fs.writeFileSync(path.join(ws, 'shipping.test.js'), originalTest);
    fs.writeFileSync(path.join(ws, '运费规则.md'), '满 1000 分免运费，其他情况 300 分。保留现有测试。');
    const local = createFrankensteinServer({
      dataDir: path.join(root, 'db'),
      defaultWorkspace: ws,
      serveDist: true,
    });
    const requests: string[] = [];
    const model = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        requests.push(body);
        const tool = {
          id: 'edit-fee',
          index: 0,
          type: 'function',
          function: {
            name: 'write_file',
            arguments: JSON.stringify({ path: 'shipping.js', content: fixed }),
          },
        };
        const delta = { tool_calls: [tool] };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          'data: ' +
            JSON.stringify({
              model: 'fixture',
              choices: [{ delta }],
              usage: { prompt_tokens: 50, completion_tokens: 20 },
            }) +
            '\n\ndata: [DONE]\n\n',
        );
      });
    });
    try {
      await new Promise<void>((ok) => model.listen(0, '127.0.0.1', ok));
      const { db, vault } = local;
      vault.setSecret('MOCK', 'test-only');
      db.saveProviders([
        {
          ...db.getProviders()[0],
          id: 'mock',
          name: '本地测试',
          protocol: 'openai-compatible',
          baseUrl: 'http://127.0.0.1:' + (model.address() as AddressInfo).port + '/v1',
          apiKeyRef: 'MOCK',
          status: 'connected',
        },
      ]);
      db.saveModels([
        {
          ...INITIAL_MODELS[0],
          id: 'mock:fixture',
          providerId: 'mock',
          name: '本地回归测试',
          modelId: 'fixture',
        },
      ]);
      const slots = createEmptyRig();
      for (const slot of Object.values(slots)) slot.modelId = 'mock:fixture';
      db.saveRigSlots(slots);
      db.saveSettings({ mode: 'frankenstein', activePermissionTier: 'auto' });
      db.savePolicyRules([
        ...db.getPolicyRules(),
        {
          id: 'qa-tests',
          category: '验证测试',
          sensitive: false,
          action: 'allow',
          patterns: ['node --test shipping.test.js', 'node --test'],
        },
      ]);
      await new Promise<void>((ok) => local.server.listen(0, '127.0.0.1', ok));
      const url = 'http://127.0.0.1:' + (local.server.address() as AddressInfo).port;
      const id = 'workbench-solo';
      const response = await fetch(url + '/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          task: {
            id,
            title: '本地规则验收',
            mode: 'frankenstein',
            budgetCny: 1,
            coordinatorModelId: 'mock:fixture',
          },
        }),
      });
      expect(response.status).toBe(200);
      const output = await runWorkbench(url, root, profile, 'autonomy');
      expect(output).toContain('"phase":"rerun"');
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain('满 1000 分免运费');
      const task = db.getTask(id)!;
      expect(task.stream.filter((s) => s.kind === 'user')).toHaveLength(2);
      expect(task.stream.some((s) => s.interview)).toBe(false);
      expect(task.runtime).toMatchObject({ state: 'Completed', executionPath: 'local', basedOnVersion: 1 });
      expect(task.terminalOutput).toMatchObject({ command: 'node --test', exitCode: 0 });
      expect(task.terminalOutput.lines.join('\n')).toMatch(/pass\s+1/);
      expect(fs.readFileSync(path.join(ws, 'shipping.js'), 'utf8')).toBe(fixed);
      expect(fs.readFileSync(path.join(ws, 'shipping.test.js'), 'utf8')).toBe(originalTest);
    } finally {
      await local.close();
      model.close();
      fs.rmSync(root, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  },
  60000,
);
