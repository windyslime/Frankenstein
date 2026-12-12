// @vitest-environment node
import { INITIAL_MODELS } from './models';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { streamModelCompletion } from '../../server/adapters';
import { createFrankensteinServer } from '../../server/index';
import { INITIAL_PROVIDERS } from '../data/initialProviders';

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

it('runs the live checker against an isolated OpenAI-compatible gateway and detects local fallback', async () => {
  const ids = ['minimax-m4', 'deepseek-v4-pro', 'glm-5.4'];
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
      if (failure === 'review' && model === ids[2]) return res.writeHead(403).end();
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
      const content = model === ids[0] ? JSON.stringify({
        message: '安排终端验证', adjustmentRequested: false, continueTask: true, assignments: [],
      }) : model === ids[1] ? '输出 WORKBUDDY_OK' : '输出通过。\n{"passed":true,"blockers":[],"suggestions":[]}';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`);
    });
  };
  const run = () => promisify(execFile)(process.execPath, [
    '--import', 'tsx', 'scripts/verify-workbuddy.ts', '--live',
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
  expect(called).toEqual(ids);
  failure = 'review';
  await expect(run()).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining('local-engine') });
  failure = 'after-tool';
  await expect(run()).rejects.toMatchObject({ code: 1 });
  expect(called.slice(-2)).toEqual([ids[1], ids[1]]);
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
