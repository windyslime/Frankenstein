// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHistoricalReplayServer } from '../../scripts/replay/server';
import { createEmptyRig } from '../data/anatomicalSlots';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';

const [first, next] = INITIAL_MODELS.slice(0, 2).map((model, i) => ({
  ...model, providerId: 'test', id: 'test-' + i, modelId: 'upstream-' + i, name: 'Model ' + i,
}));
const requests: string[] = [];
let dir: string;
let upstream: http.Server;
let app: ReturnType<typeof createHistoricalReplayServer>;
let respond: (res: http.ServerResponse) => void;

const base = (s: http.Server) => 'http://127.0.0.1:' + (s.address() as AddressInfo).port;
const listen = (s: http.Server) => new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));

beforeEach(async () => {
  vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
  requests.length = 0;
  respond = res => {
    const content = JSON.stringify({ message: '已确认', continueTask: false, adjustmentRequested: false, assignments: [] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\ndata: [DONE]\n\n');
  };
  upstream = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      requests.push(JSON.parse(raw).model);
      respond(res);
    });
  });
  dir = mkdtempSync(join(tmpdir(), 'frankenstein-head-'));
  app = createHistoricalReplayServer({ dataDir: dir, defaultWorkspace: dir });
  await Promise.all([listen(upstream), listen(app.server)]);
  app.db.saveProviders([{
    ...app.db.getProviders()[0], id: 'test', protocol: 'openai-compatible',
    baseUrl: base(upstream) + '/v1', apiKeyRef: 'TEST_KEY', status: 'connected',
  }]);
  app.vault.setSecret('TEST_KEY', 'test');
  app.db.saveModels([first, next]);
  const rig = createEmptyRig();
  rig.head.modelId = first.id;
  rig.right_arm.modelId = first.id;
  app.db.saveRigSlots(rig);
  app.db.saveTask({
    ...INITIAL_TASKS[0], id: 'a', stream: [], ledger: [], turnCount: 0, coordinatorModelId: first.id,
    workspacePath: dir,
  });
});
afterEach(async () => {
  await app.close();
  upstream.closeAllConnections();
  await new Promise<void>(resolve => upstream.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function send(turnCount: number, coordinatorModelId: string, wait = true) {
  return fetch(base(app.server) + '/api/tasks/a/messages', {
    method: 'POST', body: JSON.stringify({ turnCount, coordinatorModelId, content: '请确认', wait }),
  });
}

it('uses the third-turn selection for the upstream call, message and persisted replay without changing other sessions', async () => {
  await send(0, first.id);
  await send(1, first.id);
  const response = await send(2, next.id);
  expect(requests).toEqual([first.modelId, first.modelId, next.modelId]);
  expect(await response.json()).toMatchObject({ ok: true, accepted: true, coordinatorModelId: next.id, turnCount: 3 });
  const saved = app.db.getTask('a')!;
  expect(saved.coordinatorModelId).toBe(next.id);
  expect(saved.stream.filter(i => i.slotId === 'head').map(i => i.modelName)).toEqual([first.name, first.name, next.name]);
  expect(saved.stream.find(i => i.modelSwitch)?.modelSwitch).toMatchObject({
    kind: 'applied', effectiveTurn: 3, oldModelName: first.name, newModelName: next.name,
  });
  expect(saved.roleProfiles.find(p => p.slotId === 'head')?.modelName).toBe(next.name);
  expect(saved.ledger.at(-1)?.model).toBe(next.name);
  expect(app.db.getRigSlots().head.modelId).toBe(first.id);
});

it('rejects a stale turn or unavailable model before appending or calling anything', async () => {
  const original = app.db.getTask('a');
  expect((await send(1, next.id, false)).status).toBe(409);
  expect((await send(0, 'deleted', false)).status).toBe(422);
  app.db.saveProviders(app.db.getProviders().map(p => ({ ...p, status: 'error' })));
  expect((await send(0, next.id, false)).status).toBe(422);
  expect(app.db.getTask('a')).toEqual(original);
  expect(requests).toEqual([]);
});

it('keeps the current coordinator when the selected provider rejects the request, even with a backup configured', async () => {
  const rig = app.db.getRigSlots();
  rig.head.backupModelId = first.id;
  app.db.saveRigSlots(rig);
  respond = res => res.writeHead(401).end();
  const response = await send(0, next.id, false);
  expect(response.ok).toBe(false);
  expect((await response.json()).error).toContain('401');
  expect(new Set(requests)).toEqual(new Set([next.modelId]));
  const saved = app.db.getTask('a')!;
  expect(saved.coordinatorModelId).toBe(first.id);
  expect(saved.stream.some(i => i.modelSwitch)).toBe(false);
  expect(saved.running).toBe(false);
  expect(saved.stream.at(-1)?.content).toContain('401');
});

it('rejects duplicate sends and settles the outstanding switch when stopped before acknowledgement', async () => {
  respond = () => {};
  const sending = send(0, next.id, false);
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  expect((await send(0, next.id, false)).status).toBe(409);
  const stop = await fetch(base(app.server) + '/api/tasks/a/abort', { method: 'POST' });
  expect(stop.ok).toBe(true);
  const response = await sending;
  expect(response.ok).toBe(false);
  expect((await response.json()).error).toContain('停止');
  expect(app.db.getTask('a')?.coordinatorModelId).toBe(first.id);
  expect(requests).toHaveLength(1);
});

it('persists the empty request immediately and cancels backoff without another request', async () => {
  respond = res => { res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: [DONE]\n\n'); };
  const sending = send(0, next.id, false);
  await vi.waitFor(() => expect(app.db.getTask('a')!.stream.at(-1)?.requestIssues?.[0]).toContain('空响应'));
  const stop = await fetch(base(app.server) + '/api/tasks/a/abort', { method: 'POST' });
  expect(stop.ok).toBe(true);
  expect((await sending).ok).toBe(false);
  expect(app.db.getTask('a')!.state).toBe('已停止');
  expect(requests).toEqual([next.modelId]);
});

it('applies follow-up choices to the live conversation, preserving newer history', async () => {
  const task = app.db.getTask('a')!;
  const [interview, plans] = INITIAL_TASKS[0].stream.slice(1, 3);
  task.stream = [interview, plans, { id: 'new', kind: 'user', timestamp: '12:01', content: '保留此记录', seq: 4 }];
  app.db.saveTask(task);
  const url = base(app.server) + '/api/tasks/a/messages';
  const choose = (turnCount: number, decision: object) => fetch(url, {
    method: 'POST', body: JSON.stringify({ decision, turnCount, coordinatorModelId: next.id, wait: true }),
  });
  expect((await choose(0, { itemId: 'deleted', optionId: 'opt' })).ok).toBe(false);
  expect((await choose(0, { itemId: interview.id, optionId: 'custom', customAnswer: '新要求' })).ok).toBe(true);
  expect((await choose(1, { itemId: plans.id, planId: 'plan-b' })).ok).toBe(true);
  const saved = app.db.getTask('a')!;
  expect(saved.stream[0].interview?.customAnswer).toBe('新要求');
  expect(saved.stream[1].plans?.find(p => p.selected)?.id).toBe('plan-b');
  expect(saved.stream[2].content).toBe('保留此记录');
  expect(saved.brief.confirmedDecisions.slice(-2).map(d => d.text)).toEqual(['新要求', expect.stringContaining('方案 B')]);
  expect(requests).toEqual([next.modelId, next.modelId]);
});
