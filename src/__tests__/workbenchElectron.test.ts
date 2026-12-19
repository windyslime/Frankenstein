// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { it, expect, vi } from 'vitest';
import { createFrankensteinServer } from '../../server/index';
import { newBoard } from '../../server/lifecycle';
import { bindChildLifetime, separateProcessGroup } from '../../server/childLifetime';

it.runIf(process.env.FRANKENSTEIN_WORKBENCH_E2E === '1')('uses the built app with a temporary real daemon, SQLite and Electron', async () => {
  vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-qa-'));
  const ws = path.join(root, 'workspace');
  const profile = path.join(root, 'profile');
  fs.mkdirSync(ws);
  fs.mkdirSync(profile);
  const local = createFrankensteinServer({ dataDir: path.join(root, 'db'), defaultWorkspace: ws, serveDist: true });
  try {
    await new Promise<void>(resolve => local.server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + (local.server.address() as AddressInfo).port;
    const id = 'workbench-qa';
    const created = await fetch(url + '/api/tasks', {
      method: 'POST', body: JSON.stringify({ task: { id, title: '工作台验收', mode: 'frankenstein', budgetCny: 1 } }),
    });
    expect(created.status).toBe(200);
    const task = local.db.getTask(id)!;
    const board = task.runtime = newBoard(task, task.title, ws, 'empty');
    local.db.runs.record(task, 'TaskCreated', task.title);
    local.db.runs.record(task, 'StateChanged', '理解', { next: 'Understanding' });
    board.recovery = { reason: '模拟中断，等待用户决定', unresolved: [], previousState: 'Understanding' };
    local.db.runs.record(task, 'TaskInterrupted', board.recovery.reason, { next: 'Paused' });
    const electron: string = createRequire(import.meta.url)('electron');
    const out = process.env.FRANKENSTEIN_QA_CAPTURE;
    const child = spawn(electron, ['scripts/qa/workbench.cjs', url, profile, ...(out ? [out] : [])], {
      detached: separateProcessGroup, env: {
        HOME: root, PATH: process.env.PATH, TMPDIR: root, DISPLAY: process.env.DISPLAY,
        LANG: process.env.LANG, SystemRoot: process.env.SystemRoot,
      },
    });
    let log = '';
    child.stderr.on('data', chunk => { log += chunk; });
    child.stdout.on('data', chunk => { log += chunk; });
    bindChildLifetime(child, undefined, 45000);
    const exit = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    expect(exit, log).toBe(0);
    expect(log).toContain('"phase":"compact"');
    expect(local.db.getTask(id)).toMatchObject({ runtime: { state: 'Cancelled' }, preferences: { mode: 'compete' } });
    expect(local.db.knowledge.entries(ws)).toMatchObject([{ kind: 'user', text: '沿用原有格式' }]);
  } finally {
    await local.close();
    fs.rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  }
}, 60000);
