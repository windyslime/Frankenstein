// @vitest-environment node
import { INITIAL_MODELS } from './models';
import { INITIAL_TASKS } from './initialTasks';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { streamModelCompletion } from '../../server/adapters';
import { createFrankensteinServer } from '../../server/index';
import { loadWorkBuddyModelIds } from '../../server/localWorkBuddy';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { availablePresets, buildAssignmentsFromPreset, DEFAULT_RIG } from '../data/anatomicalSlots';
import { isChatModel } from '../data/availableModels';

let app: ReturnType<typeof createFrankensteinServer>;
let upstream: http.Server;
let root: string;
let url: string;
let reply: http.RequestListener;
const key = 'workbuddy-fixture-only';
const providerId = 'workbuddy-gateway';

async function listen(server: http.Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

beforeEach(async () => {
  vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
  vi.stubEnv('WORKBUDDY_FIXTURE_KEY', key);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbuddy-test-'));
  upstream = http.createServer((req, res) => reply(req, res));
  const base = await listen(upstream);
  app = createFrankensteinServer({ dataDir: path.join(root, 'db'), defaultWorkspace: root });
  app.db.saveProviders([{
    ...INITIAL_PROVIDERS[2], id: providerId, name: 'WorkBuddy', protocol: 'openai-compatible',
    apiKeyRef: 'ENV://WORKBUDDY_FIXTURE_KEY', baseUrl: base + '/v1/',
  }]);
  url = await listen(app.server);
});

afterEach(async () => {
  await app.close();
  await new Promise<void>(resolve => upstream.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const post = (action: string) => fetch(url + '/api/providers/' + providerId + '/' + action, { method: 'POST' });

it('resolves the three-model default by exact provider and remote ID', () => {
  const catalog = ['workbuddy-gateway:glm-5.4', 'workbuddy-gateway:minimax-m4',
    'workbuddy-gateway:deepseek-flash', 'deepseek:deepseek-flash'].map(id => ({
      ...INITIAL_MODELS[0], id, providerId: id.split(':')[0], modelId: id.split(':')[1],
    }));
  expect(availablePresets(catalog.slice(0,-1))).toEqual([]);
  const preset = availablePresets(catalog)[0];
  expect(preset?.id).toBe('frankenstein-direct');
  expect(Object.fromEntries(Object.entries(preset.assignments).map(([slot,a]) => [slot, a.modelId]))).toEqual({
    head: catalog[3].id, right_arm: catalog[3].id, legs: catalog[3].id,
    eyes: catalog[0].id, chest: catalog[0].id, torso: catalog[0].id,
    throat: catalog[1].id, left_arm: catalog[1].id,
  });
  expect(availablePresets([...catalog.slice(0, -1), { ...catalog[3], providerId: providerId }])).toEqual([]);
});

it('keeps the direct preset after restart and stops if the independent channel goes missing', async () => {
  const [wb] = app.db.getProviders();
  const ds = { ...wb, id:'deepseek', name:'DeepSeek', baseUrl:'https://api.deepseek.com/v1' };
  const slots = buildAssignmentsFromPreset(DEFAULT_RIG);
  const ids = new Set(Object.values(slots).map(s => s.modelId!));
  const models = [...ids, providerId + ':deepseek-flash'].map(id => ({
    ...INITIAL_MODELS[0], id, providerId:id.split(':')[0], modelId:id.split(':')[1],
  }));
  app.db.saveProviders([wb, ds]);
  app.db.saveModels(models);
  app.db.saveRigSlots(slots);
  app.db.saveSettings({activePresetId:DEFAULT_RIG.id});
  await restart(['minimax-m4', 'glm-5.4', 'deepseek-flash']);
  expect(app.db.getSettings().activePresetId).toBe(DEFAULT_RIG.id);
  expect(app.db.getRigSlots()).toEqual(slots);
  expect(app.orchestrator.getSlotModelAndProvider('right_arm').provider.id).toBe('deepseek');
  app.db.saveProviders([wb, { ...ds, baseUrl: wb.baseUrl }]);
  expect(() => app.orchestrator.getSlotModelAndProvider('head')).toThrow(/独立渠道/);
  app.db.saveProviders([wb, ds]);
  app.db.saveModels(models.filter(m => m.providerId !== 'deepseek'));
  expect(() => app.orchestrator.getSlotModelAndProvider('right_arm', providerId + ':deepseek-flash')).toThrow(/独立渠道/);
});

it('keeps Kimi K3.1 Pro out of discovery, selection and dispatch even without a local allowlist', async () => {
  let calls = 0;
  reply = (_,res) => { calls++; res.end('not used'); };
  const hidden = { ...INITIAL_MODELS[0], id:'former', providerId, name:'renamed',modelId:'kimi-k3.1-pro' };
  const visible = { ...hidden, id:'current', name:'KimiK3.1Pro', modelId:'minimax-m4' };
  app.db.saveModels([hidden,visible]);
  const slots = app.db.getRigSlots();
  slots.head.backupModelId = hidden.id;
  app.db.saveRigSlots(slots);
  expect(app.orchestrator.getBackupModelAndProvider('head', visible.id)).toBeNull();
  expect(app.db.getModels().map(m => m.id)).toEqual(['current']);
  expect(isChatModel(visible)).toBe(true);
  for (const modelId of [hidden.modelId, 'KimiK3.1Pro', 'moonshotai/Kimi-K3.1-Pro',
    'kimi-k3.1-pro-preview', 'vendor:KIMI_K3_1_PRO:latest', 'kimi/k3.1-pro-thinking', 'kimi-k3.1-pro:free',
    'Kimi-3.1-Pro', 'ＫｉｍｉＫ３．１Ｐｒｏ']) {
    const model = { ...hidden, modelId };
    expect(isChatModel(model)).toBe(false);
    const response = await streamModelCompletion({
      provider:app.db.getProviders()[0],model,vault:app.vault,systemPrompt:'',userPrompt:'test',
      onDelta:()=>{},signal:AbortSignal.timeout(1000),
    });
    expect(response.usedRealApi).toBe(false);
    expect(response.error).toBeTruthy();
  }
  expect(calls).toBe(0);
  for (const modelId of ['kimi-k3.1', 'kimi-k3.1-flash', 'kimi-k3.2-pro', 'kimi-k3.10-pro']) {
    expect(isChatModel({ ...hidden, modelId })).toBe(true);
  }
  app.db.saveVisibleModels([visible]);
  const sql = new DatabaseSync(app.db.dbPath,{readOnly:true});
  try {
    const row = sql.prepare("SELECT value_json FROM kv_store WHERE key='models'").get()!;
    expect(JSON.parse(String(row.value_json))).toContainEqual(expect.objectContaining({id:'former'}));
  } finally { sql.close(); }
});

it('only reads the personal model list in a development checkout', () => {
  const file = path.join(root, '.env.workbuddy.local');
  vi.stubEnv('NODE_ENV', 'development');
  expect(loadWorkBuddyModelIds(file)).toBeUndefined();
  fs.writeFileSync(file, 'FRANKENSTEIN_WORKBUDDY_MODELS=model-a, model-b,model-a');
  expect(loadWorkBuddyModelIds(file)).toEqual(['model-a', 'model-b']);
  fs.writeFileSync(file, 'FRANKENSTEIN_WORKBUDDY_MODELS=');
  expect(loadWorkBuddyModelIds(file)).toEqual([]);
  vi.stubEnv('NODE_ENV', 'production');
  expect(loadWorkBuddyModelIds(file)).toBeUndefined();
});

async function restart(workBuddyModelIds?: string[], serveDist = false) {
  await app.close();
  app = createFrankensteinServer({
    dataDir: path.join(root, 'db'), defaultWorkspace: root, workBuddyModelIds, serveDist,
  });
  url = await listen(app.server);
}

it('migrates old gateway restrictions once and ignores later changes to either display name', async () => {
  const [base] = app.db.getProviders();
  const legacy = [{ ...base, id:'custom-1', name:'团队 Work Buddy' }, { ...base, id:'custom-2',name:'团队' }];
  const db = new DatabaseSync(app.db.dbPath);
  try {
    db.prepare('DELETE FROM kv_store WHERE key=?').run('gateway_kind_migrated');
    db.prepare('UPDATE kv_store SET value_json=? WHERE key=?').run(JSON.stringify(legacy),'providers');
  } finally { db.close(); }
  await restart(['local']);
  const [restricted, ordinary] = app.db.getProviders();
  expect(restricted).toMatchObject({gateway:'workbuddy',allowedModelIds:['local']});
  expect(ordinary.allowedModelIds).toBeUndefined();
  app.db.saveProviders([{...restricted,name:'别名'}, {...ordinary,name:'WorkBuddy'}]);
  await restart(['local']);
  expect(app.db.getProviders().map(p=>p.allowedModelIds)).toEqual([['local'],undefined]);
  const oldClient = await fetch(url + '/api/state/sync', {method:'PUT',body:JSON.stringify({providers:legacy})});
  expect(oldClient.ok).toBe(true);
  expect(app.db.getProviders()[0].allowedModelIds).toEqual(['local']);
});

it('limits existing WorkBuddy models by upstream ID only in the configured development instance', async () => {
  const [gateway] = app.db.getProviders();
  app.db.saveProviders([gateway, { ...gateway, id: 'custom-wb', gateway: 'workbuddy', name: '本地研发' }, INITIAL_PROVIDERS[2]]);
  const allowed = { ...INITIAL_MODELS[0], id: 'manual', providerId, name: '我的模型', modelId: 'glm-5.3-flash' };
  const hidden = { ...allowed, id: 'old', name: allowed.modelId, modelId: 'glm-5.3-flashx' };
  const other = { ...hidden, id: 'other', providerId: INITIAL_PROVIDERS[2].id };
  const all = [allowed, hidden, other, { ...hidden, id: 'alias', providerId: 'custom-wb' }];
  app.db.saveModels(all);
  await restart([allowed.modelId]);
  const bootstrap = await (await fetch(url + '/api/bootstrap')).json();
  expect(bootstrap.models).toEqual([allowed, other]);
  expect(bootstrap.workBuddyModelIds).toEqual([allowed.modelId]);
  expect(bootstrap.providers[0].allowedModelIds).toEqual([allowed.modelId]);
  expect(app.db.getModels()).toEqual([allowed, other]);
  await restart([allowed.modelId], true);
  expect(app.db.getModels()).toEqual(all);
  expect(app.db.getProviders()[0]).not.toHaveProperty('allowedModelIds');
  await restart();
  expect(app.db.getModels()).toEqual(all);
});

it('filters gateway discovery, sync and live updates without deleting hidden model settings', async () => {
  const hidden = { ...INITIAL_MODELS[0], id: 'old', providerId, modelId: 'auto', effectiveContextTokens: 41000 };
  app.db.saveModels([hidden]);
  await restart(['minimax-m4']);
  reply = (_req, res) => res.end('{"data":[{"id":"auto"},{"id":"minimax-m4"},{"id":"default"}]}');
  const notifications: unknown[] = [];
  app.orchestrator.events.on('sse', event => {
    if (event.type === 'models_updated') notifications.push(event.payload);
  });
  const test = await (await post('test')).json();
  expect(test.result.detail).toContain('1 个模型');
  const result = await (await post('sync-models')).json();
  expect(result.addedCount).toBe(1);
  expect(result.models).toEqual([expect.objectContaining({ modelId: 'minimax-m4' })]);
  expect(notifications).toEqual([result.models]);
  reply = (_req, res) => res.end('{"data":[{"id":"auto"}]}');
  const noMatches = await (await post('test')).json();
  expect(noMatches.result).toMatchObject({ ok: true, status: 'connected', detail: expect.stringContaining('0 个模型') });
  const empty = await post('sync-models');
  expect(empty.status).toBe(422);
  expect((await empty.json()).detail).toContain('白名单');
  await restart();
  expect(app.db.getModels()).toEqual(expect.arrayContaining([hidden, ...result.models]));
  expect(app.db.getProviders()[0].status).toBe('connected');
  expect(app.db.getProviders()[0]).not.toHaveProperty('allowedModelIds');
});

it('rejects disallowed manual and legacy edits even when the client submits a different allowlist', async () => {
  await restart(['minimax-m4']);
  const [gateway] = app.db.getProviders();
  const bad = { ...INITIAL_MODELS[0], id: 'manual', providerId, modelId: 'auto', name: 'minimax-m4' };
  const update = (body: object) => fetch(url + '/api/state/sync', {
    method: 'PUT', body: JSON.stringify(body),
  });
  for (const field of ['modelEdits', 'models']) {
    const response = await update({ providers: [{ ...gateway, allowedModelIds: ['auto'] }], [field]: [bad] });
    expect(response.status).toBe(422);
    expect((await response.json()).error).toContain('白名单');
  }
  const good = { ...bad, modelId: 'minimax-m4' };
  expect((await update({ modelEdits: [good] })).ok).toBe(true);
  await restart();
  expect(app.db.getModels()).toEqual([good]);
});

it('stops a stale or mislabelled selection before sending a chat request', async () => {
  await restart(['glm-5.3-flash']);
  let calls = 0;
  reply = (_req, res) => { calls++; res.end(); };
  const result = await streamModelCompletion({
    provider: app.db.getProviders()[0],
    model: { ...INITIAL_MODELS[0], providerId, name: 'glm-5.3-flash', modelId: 'glm-5.3-flashx' },
    systemPrompt: '', userPrompt: 'hi', vault: app.vault,
    onDelta: () => {}, signal: AbortSignal.timeout(2000),
  });
  expect(calls).toBe(0);
  expect(result.usedRealApi).toBe(false);
  expect(result.error).toContain('白名单');
});

it('excludes an old coordinator and its backup from automatic routing after restart', async () => {
  const models = ['old-primary', 'old-backup', 'allowed'].map(id => ({
    ...INITIAL_MODELS[0], id, providerId, name: id, modelId: id,
  }));
  app.db.saveModels(models);
  const slots = app.db.getRigSlots();
  slots.head.modelId = 'old-primary';
  slots.head.backupModelId = 'old-backup';
  app.db.saveRigSlots(slots);
  const task = { ...INITIAL_TASKS[0], id: 'old-session', coordinatorModelId: 'old-primary',
    workspacePath: root, stream: [], roleProfiles: [], ledger: [] };
  app.db.saveTask(task);
  await restart(['allowed']);
  const called: string[] = [];
  reply = (req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      called.push(JSON.parse(raw).model);
      res.writeHead(403).end();
    });
  };
  const result = await app.orchestrator.runTaskTurn(task.id, '请查看分工');
  expect(called).toContain('allowed');
  expect(new Set(called)).toEqual(new Set(['allowed']));
  expect(result?.stream.some(item => item.modelName === 'old-backup')).toBe(false);
});

it.each(['<html>管理台</html>', '{"data":[]}', '{"error":{"message":"unauthorized"}}', '{"data":[{"id":" "}]}'])(
  'rejects HTTP 200 with a non-catalog response %s',
  async (body) => {
    reply = (_req, res) => res.writeHead(200).end(body);
    const oldModels = app.db.getModels();
    const test = await (await post('test')).json();
    expect(test.result).toMatchObject({ ok: false, status: 'error' });
    expect(test.result.detail).toContain('模型目录');
    const sync = await post('sync-models');
    expect(sync.status).toBe(422);
    expect((await sync.json()).ok).toBe(false);
    expect(app.db.getModels()).toEqual(oldModels);
  },
);

it.each([
  { path: '/ui/', protocol: 'openai-compatible' as const, hint: '管理' },
  { path: '/v1', protocol: 'responses-api' as const, hint: 'openai-compatible' },
])('blocks incorrect WorkBuddy settings before sending credentials ($path, $protocol)', async ({ path, protocol, hint }) => {
  let sent = false;
  reply = (_req, res) => {
    sent = true;
    res.end('{"data":[{"id":"model"}]}');
  };
  const [provider] = app.db.getProviders();
  app.db.saveProviders([{ ...provider, baseUrl: new URL(path, provider.baseUrl).href, protocol }]);
  const { result } = await (await post('test')).json();
  expect(result.ok).toBe(false);
  expect(result.detail).toContain(hint);
  expect((await post('sync-models')).status).toBe(422);
  expect(sent).toBe(false);
});

it('syncs a deduplicated Bearer catalog, notifies open windows and preserves local edits', async () => {
  const old = app.db.getModels();
  const received: string[] = [];
  reply = (req, res) => {
    received.push(req.method + ' ' + req.url);
    if (req.headers.authorization !== 'Bearer ' + key) return res.writeHead(401).end();
    res.end(JSON.stringify({ data: [
      { id: 'minimax-m4', context_length: 256000 },
      { id: 'deepseek-v4-pro' }, { id: ' minimax-m4 ' },
    ] }));
  };
  const events: string[] = [];
  app.orchestrator.events.on('sse', event => events.push(event.type));
  expect((await (await post('test')).json()).result.ok).toBe(true);
  const sync = await (await post('sync-models')).json();
  expect(sync.addedCount).toBe(2);
  expect(events).toContain('models_updated');
  expect(app.db.getModels()).toEqual(expect.arrayContaining(old));
  const models = app.db.getModels().filter(m => m.providerId === providerId);
  expect(models.map(m => m.id)).toEqual(['workbuddy-gateway:minimax-m4', 'workbuddy-gateway:deepseek-v4-pro']);
  expect(models[0].maxContextTokens).toBe(256000);
  models[0].effectiveContextTokens = 42000;
  app.db.saveModels([...old, ...models]);
  expect((await (await post('sync-models')).json()).addedCount).toBe(0);
  expect(app.db.getModels()).toEqual([...old, ...models]);
  expect(received).toEqual(Array(3).fill('GET /v1/models'));
});

it.each([
  'data: [DONE]\n\n',
  'data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"error":{"message":"workbuddy-fixture-only"}}\n\n',
])('does not count an empty or failed completion stream as cloud success', async body => {
  reply = (_req, res) => res.writeHead(200, { 'content-type': 'text/event-stream' }).end(body);
  const provider = app.db.getProviders()[0];
  const result = await streamModelCompletion({
    provider, model: { ...INITIAL_MODELS[0], providerId, modelId: 'minimax-m4' },
    systemPrompt: '', userPrompt: 'hi', vault: app.vault,
    onDelta: () => {}, signal: AbortSignal.timeout(2000),
  });
  expect(result.usedRealApi).toBe(false);
  expect(result.error).toBeTruthy();
  expect(result.error).not.toContain(key);
});

it('merges against edits made while the model list is in flight', async () => {
  const changed = { ...INITIAL_MODELS[0], effectiveContextTokens: 52000 };
  reply = (_req, res) => {
    app.db.saveModels([changed]);
    res.end('{"data":[{"id":"minimax-m4"}]}');
  };
  expect((await post('sync-models')).ok).toBe(true);
  expect(app.db.getModels()).toEqual([changed, expect.objectContaining({ providerId })]);
});

it('does not restore models after the user removes the provider during sync', async () => {
  const previous = app.db.getModels();
  reply = (_req, res) => {
    app.db.saveProviders([]);
    res.end('{"data":[{"id":"minimax-m4"}]}');
  };
  expect((await post('sync-models')).status).toBe(409);
  expect(app.db.getModels()).toEqual(previous);
});

it('checks only GLM and MiniMax on an isolated gateway and detects local fallback', async () => {
  const ids = ['glm-5.4', 'minimax-m4', 'deepseek-v4.1-flash', 'kimi-k3.1-pro'];
  const expected = [ids[0], ids[1], ids[0]];
  const called: string[] = [];
  let failure: 'none' | 'review' | 'after-tool' = 'none';
  reply = (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + key) return res.writeHead(401).end();
    if (req.url === '/v1/models' && req.method === 'GET') {
      return res.end(JSON.stringify({ data: ids.map(id => ({ id })) }));
    }
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') return res.writeHead(404).end();
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const { model, stream, messages } = JSON.parse(raw);
      if (!stream || !ids.includes(model) || !messages.some((m: { role: string }) => m.role === 'user')) {
        res.writeHead(400).end();
        return;
      }
      called.push(model);
      const review = called.length === 3 && model === expected[2];
      if (failure === 'review' && review) return res.writeHead(403).end();
      if (failure === 'after-tool' && model === ids[1]) {
        if (messages.some((m: { role: string }) => m.role === 'tool')) return res.writeHead(403).end();
        const delta = { tool_calls: [{
          index: 0, id: 'echo-call', type: 'function',
          function: { name: 'run_command', arguments: JSON.stringify({ command: 'echo WORKBUDDY_OK' }) },
        }] };
        return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(
          `data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`,
        );
      }
      const content = review ? '输出通过。\n{"passed":true,"blockers":[],"suggestions":[]}' : model === ids[0] ? JSON.stringify({
        message: '安排终端验证', adjustmentRequested: false, continueTask: true, assignments: [],
      }) : '输出 WORKBUDDY_OK';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`);
    });
  };
  const run = () => promisify(execFile)(process.execPath, [
    '--import', 'tsx', 'scripts/verify-workbuddy.ts', '--fixture',
  ], {
    env: {
      PATH: process.env.PATH, HOME: root, FRANKENSTEIN_DISABLE_KEYCHAIN: '1',
      FRANKENSTEIN_PORT: new URL(url).port, WORKBUDDY_FIXTURE_KEY: key,
    },
    timeout: 10000,
  });
  const { stdout } = await run();
  expect(stdout).toContain('协作通过 WORKBUDDY_OK exit 0');
  expect(stdout).not.toContain(key);
  expect(called).toEqual(expected);
  called.length = 0;
  failure = 'review';
  await expect(run()).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('local-engine') });
  expect(called).toEqual(expected);
  called.length = 0;
  failure = 'after-tool';
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(called.slice(-2)).toEqual([ids[1], ids[1]]);
  failure = 'none';
  called.length = 0;
  await restart([ids[0], ids[2], ids[3]]);
  await expect(run()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('minimax-m4') });
  expect(called).toEqual([]);
}, 35000);

it('preserves newly synced models on a late edit from another window', async () => {
  reply = (_req, res) => res.end('{"data":[{"id":"minimax-m4"},{"id":"glm-5.4"}]}');
  await post('sync-models');
  const [first, second] = app.db.getModels().filter(m => m.providerId === providerId);
  const edited = { ...first, effectiveContextTokens: 42000 };
  const response = await fetch(url + '/api/state/sync', {
    method: 'PUT', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modelEdits: [edited] }),
  });
  expect(response.ok).toBe(true);
  expect(app.db.getModels().filter(m => m.providerId === providerId)).toEqual([edited, second]);
});

it('offers a locked Flash team only on the direct channel and leaves the three-model default intact',()=>{
  const direct={...INITIAL_MODELS[0],providerId:'deepseek',modelId:'deepseek-flash',id:'deepseek:deepseek-flash'};
  const options=availablePresets([direct]);
  expect(options.map(p=>p.id)).toEqual(['frankenstein-flash']);
  const assigned=buildAssignmentsFromPreset(options[0]);
  for(const slot of Object.values(assigned))
    expect(slot).toMatchObject({modelId:direct.id,backupModelId:null,locked:true});
  expect(availablePresets([{...direct,providerId:'proxy',id:'proxy:deepseek-flash'}])).toEqual([]);
  expect(DEFAULT_RIG.assignments.torso.modelId).toBe('workbuddy-gateway:glm-5.4');
});

it('narrows packaged WorkBuddy discovery to the free channel and keeps old configuration for rollback', async()=>{
  const old={...INITIAL_MODELS[0],id:'saved',providerId,modelId:'old-entry',effectiveContextTokens:42000};
  app.db.saveModels([old]);
  await app.close();
  app=createFrankensteinServer({dataDir:path.join(root,'db'),defaultWorkspace:root,serveDist:true,channel:'hy4-free'});
  url=await listen(app.server);
  const initial=await (await fetch(url+'/api/bootstrap')).json();
  expect(initial.models).toEqual([]);
  expect(initial.workBuddyModelIds).toEqual(['hy4flash-free']);
  reply=(_req,res)=>res.end(JSON.stringify({data:[{id:'hy4flash-free'},{id:'hy4flash'},{id:'not-allowed'}]}));
  const synced=await (await post('sync-models')).json();
  expect(synced.models.map((m:{modelId:string})=>m.modelId)).toEqual(['hy4flash-free']);
  const after=await (await fetch(url+'/api/bootstrap')).json();
  expect(after.models).toHaveLength(1);
  expect(after.models[0].modelId).toBe('hy4flash-free');
  await restart();
  expect(app.db.getModels()).toEqual(expect.arrayContaining([old,...synced.models]));
});

it('does not override an explicitly narrower development gateway list',async()=>{
  await app.close();
  app=createFrankensteinServer({dataDir:path.join(root,'db'),defaultWorkspace:root,channel:'hy4-free',
    workBuddyModelIds:['different-entry']});
  url=await listen(app.server);
  expect(app.db.getProviders()[0].allowedModelIds).toEqual([]);
});
