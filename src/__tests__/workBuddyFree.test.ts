// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { INITIAL_MODELS } from './models';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { describe, expect, it, vi } from 'vitest';
import { clearPlaceholderPrices } from '../data/legacyData';
import {
  checkFreeChannel,
  freeModel,
  freeRate,
  freeChannel,
  freeTransport,
  freeRig,
} from '../../scripts/autonomy/workBuddyFree';
import type { ProviderConfig, ModelConfig } from '../types/domain';

const now = Date.UTC(2026, 11, 20, 6);
const key = 'cn|hy4flash-free';
function source(now = Date.UTC(2026, 11, 20, 6)) {
  return {
    schema: 5,
    fetchedAt: now / 1000,
    catalogs: {
      cn: [
        {
          id: 'hy4flash-free',
          credits: 'x0.00',
          fromLive: true,
          hasMultiplier: true,
          rateCheckedAt: now,
          rateChangedAt: now - 12000,
          promoExpired: true,
        },
      ],
      intl: [] as { id: string; credits: string }[],
    },
    rateUsage: {
      [key]: {
        class: 'free',
        credit: 0,
        tokens: 501,
        at: now - 9000,
        freeUntil: new Date(now + 60_000).toISOString(),
      },
    },
    probes: { [key]: { verdict: 'free', tokens: 100, verdictAt: now / 1000 } },
  };
}
const provider: ProviderConfig = {
  ...INITIAL_PROVIDERS[0],
  id: 'workbuddy-gateway',
  gateway: 'workbuddy',
  protocol: 'openai-compatible',
  allowedModelIds: ['hy4flash-free'],
  baseUrl: 'http://127.0.0.1:8317/v1',
};
const model = {
  id: freeModel,
  modelId: 'hy4flash-free',
  providerId: provider.id,
  capabilities: { toolCalls: true, streaming: true },
} as ModelConfig;
const catalog = {
  data: [
    {
      id: model.modelId,
      owned_by: 'workbuddy',
      max_output_tokens: 64000,
      context_length: 960000,
      default_context_length: 300000,
    },
  ],
};
const url = provider.baseUrl + '/chat/completions';
const init = { method: 'POST', body: JSON.stringify({ model: 'hy4flash-free', stream: true, messages: [] }) };
const sse = (data: object) =>
  new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
  });

describe('free-only WorkBuddy trial', () => {
  it('pins every role to a single model, without touching the direct preset', () => {
    const slots = Object.values(freeRig());
    expect(slots.length).toBe(8);
    expect(
      slots.every((s) => s.modelId === 'workbuddy-gateway:hy4flash-free' && s.locked && !s.backupModelId),
    ).toBe(true);
    expect(freeRate(source(), now).credit).toBe(0);
    expect(freeChannel(provider, model, catalog)).toMatchObject({
      modelId: 'hy4flash-free',
      maxOutputTokens: 64000,
      effectiveContextTokens: 300000,
    });
  });
  it.each([
    [
      'previous price period',
      (c: ReturnType<typeof source>) => {
        c.catalogs.cn[0].rateChangedAt = now - 2000;
      },
    ],
    [
      'missing rate change time',
      (c: ReturnType<typeof source>) => Reflect.deleteProperty(c.catalogs.cn[0], 'rateChangedAt'),
    ],
    ['missing billing evidence', (c: ReturnType<typeof source>) => Reflect.deleteProperty(c.rateUsage, key)],
    [
      'freshly paid',
      (c: ReturnType<typeof source>): void => {
        c.rateUsage[key].credit = 1;
      },
    ],
    [
      'insufficient sample',
      (c: ReturnType<typeof source>): void => {
        c.rateUsage[key].tokens = 99;
      },
    ],
    [
      'stale price',
      (c: ReturnType<typeof source>): void => {
        c.catalogs.cn[0].rateCheckedAt = now - 86400_000;
      },
    ],
    [
      'expired window',
      (c: ReturnType<typeof source>): void => {
        c.rateUsage[key].freeUntil = new Date(now).toISOString();
      },
    ],
    [
      'paid catalog',
      (c: ReturnType<typeof source>): void => {
        c.catalogs.cn[0].credits = 'x1.00';
      },
    ],
    [
      'only a promotional badge',
      (c: ReturnType<typeof source>): void => {
        c.catalogs.cn[0].hasMultiplier = false;
      },
    ],
    [
      'cached static row',
      (c: ReturnType<typeof source>): void => {
        c.catalogs.cn[0].fromLive = false;
      },
    ],
    [
      'conflicting site price',
      (c: ReturnType<typeof source>): void => {
        c.catalogs.intl.push({ ...c.catalogs.cn[0], credits: 'x1.00' });
      },
    ],
    [
      'conflicting verdict',
      (c: ReturnType<typeof source>): void => {
        c.probes[key].verdict = 'paid';
      },
    ],
    [
      'typo',
      (c: ReturnType<typeof source>): void => {
        c.catalogs.cn[0].id = 'hy4-flash-free';
      },
    ],
  ] as const)('refuses %s', (_, mutate) => {
    const c = source();
    mutate(c);
    expect(() => freeRate(c, now)).toThrow();
  });
  it('rejects an alias, a remote address, a changed rate and a missing allowlist entry', () => {
    for (const p of [
      { ...provider, baseUrl: 'https://example.com/v1' },
      { ...provider, allowedModelIds: [] },
      { ...provider, baseUrl: 'http://127.0.0.1:8317/other/v1' },
    ])
      expect(() => freeChannel(p, model, catalog)).toThrow();
    expect(() => freeChannel(provider, { ...model, modelId: 'hy4flash' }, catalog)).toThrow();
    expect(() => freeChannel(provider, { ...model, inputPricePer1M: 1 }, catalog)).toThrow();
    expect(() => freeChannel(provider, model, { data: [] })).toThrow();
    expect(() => freeChannel(provider, model, { data: [{ ...catalog.data[0], owned_by: 'other' }] })).toThrow();
  });
  it('denies a different URL, auto routing, nonstream requests and paid variants in advance', async () => {
    for (const [u, body] of [
      [url, { stream: true, model: 'auto' }],
      [url, { stream: true, model: 'hy4flash' }],
      [url, { model: model.modelId }],
      [url, { model: model.modelId, stream: true, models: ['auto'] }],
      [url + '/extra', JSON.parse(init.body)],
    ] as const) {
      const send = vi.fn(async () => sse({ model: model.modelId }));
      const transport = freeTransport(
        provider,
        send,
        () => freeRate(source(), now),
        () => {},
      );
      await expect(transport(u, { ...init, body: JSON.stringify(body) })).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
    }
  });
  it('rechecks the live rate and trips permanently when it changes', async () => {
    const c = source(),
      send = vi.fn(async () => sse({ model: model.modelId, usage: { credit: 0 } }));
    const audit = vi.fn();
    const transport = freeTransport(provider, send, () => freeRate(c, now), audit);
    await (await transport(url, init)).text();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ responseCredit: 0 }));
    c.rateUsage[key].credit = 1;
    await expect(transport(url, init)).rejects.toThrow();
    c.rateUsage[key].credit = 0;
    await expect(transport(url, init)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([
    { model: 'hy4flash' },
    { model: model.modelId, usage: { credit: 0.05 } },
    { model: model.modelId, usage: { credit: 'unknown' } },
    { error: { code: 'quota' } },
  ])('blocks later requests on a conflicting upstream signal %j', async (data) => {
    const send = vi.fn(async () => sse(data));
    const transport = freeTransport(
      provider,
      send,
      () => freeRate(source(), now),
      () => {},
    );
    await expect((await transport(url, init)).text()).rejects.toThrow();
    await expect(transport(url, init)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

it.each(['valid', 'metered', 'unavailable'] as const)(
  'runs a complete isolated trial against a fake gateway · %s',
  async (outcome) => {
    const { firstRun } = await import('../../scripts/evaluation/coding');
    const { manifest } = await import('../../scripts/evaluation/decathlon/session');
    const { FrankensteinDatabase } = await import('../../server/db');
    const { SecretVault } = await import('../../server/keychain');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'test-free-only-'));
    const ws = path.join(root, 'work'),
      dbDir = path.join(root, 'configuration'),
      record = path.join(root, 'record');
    const p = { ...provider, apiKeyRef: 'TEST_ONLY', status: 'connected' as const };
    const seen: string[] = [];
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    vi.stubEnv('FRANKENSTEIN_DATA_DIR', dbDir);
    vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
    vi.stubEnv('NODE_ENV', 'production');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      seen.push(input);
      if (input === provider.baseUrl + '/models') return Response.json(catalog);
      if (input !== url || init?.redirect !== 'error' || !init.body || typeof init.body !== 'string')
        throw Error('unexpected route');
      const body = JSON.parse(init.body);
      if (body.model !== model.modelId || body.max_tokens !== 64000 || !body.stream) throw Error('misrouted call');
      if (outcome === 'unavailable') return new Response('no quota', { status: 503 });
      return sse({
        model: model.modelId,
        usage: { prompt_tokens: 10, completion_tokens: 20, credit: outcome === 'valid' ? 0 : 2 },
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  id: 'call1',
                  index: 0,
                  type: 'function',
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({ path: 'ui.json', content: '{"tabs":4}\n' }),
                  },
                },
              ],
            },
          },
        ],
      });
    });
    try {
      fs.mkdirSync(ws);
      const rateDir = path.join(root, 'workbuddy-gateway');
      fs.mkdirSync(rateDir);
      fs.writeFileSync(path.join(rateDir, 'wb-models-cache.json'), JSON.stringify(source(Date.now())));
      fs.writeFileSync(path.join(ws, 'ui.json'), '{"tabs":2}\n');
      const db = new FrankensteinDatabase(dbDir, ws);
      try {
        new SecretVault(db.dataDir).setSecret('TEST_ONLY', 'test-value');
        db.saveProviders([p]);
        db.saveModels([
          {
            ...INITIAL_MODELS[0],
            ...model,
            providerName: p.name,
            name: 'free test',
            inputPricePer1M: null,
            outputPricePer1M: null,
            cachedInputPricePer1M: null,
          },
        ]);
      } finally {
        db.close();
      }
      const request = {
        name: 'local test',
        directOnly: false,
        freeOnly: true,
        minutes: 1,
        prompt: '把 ui.json 的 tabs 改为 4。',
        material: manifest(ws),
        editOnly: ['ui.json'],
      };
      await expect(firstRun(root, record, { ...request, directOnly: true })).rejects.toThrow(
        'Conflicting provider',
      );
      expect(seen).toEqual([]);
      await firstRun(root, record, request);
      const reg = JSON.parse(fs.readFileSync(path.join(record, 'registration.json'), 'utf8'));
      const result = JSON.parse(fs.readFileSync(path.join(record, 'frozen.json'), 'utf8'));
      expect(new Set(Object.values(reg.roles))).toEqual(new Set([freeModel]));
      expect(reg.fallback).toBe(false);
      expect(seen).toEqual([p.baseUrl + '/models', url]);
      expect(result.users).toBe(1);
      expect(result.admitted).toBe(outcome === 'valid');
      expect(JSON.parse(fs.readFileSync(path.join(ws, 'ui.json'), 'utf8')).tabs).toBe(outcome === 'valid' ? 4 : 2);
      await expect(firstRun(root, record, request)).rejects.toThrow('already admitted');
      expect(seen).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      fs.rmSync(root, { force: true, recursive: true });
    }
  },
  15000,
);

describe('isolated screenshot capability check', () => {
  it('only accepts a complete match to the actual random grid from this gateway and price period', async () => {
    const { gridProof, visionForTest, colorChart } = await import('../../scripts/autonomy/freeVision');
    const rate = freeRate(source(), now);
    const receipt = { ...rate, responseCredit: 0 as const, observed: model.modelId };
    const reply = {
      responseModels: [model.modelId],
      tokens: 116,
      toolCalls: [],
      text: 'RYGGBBYRBB',
      usedRealApi: true,
      source: 'cloud-api' as const,
      latencyMs: 10,
      reasoning: '',
    };
    const grid = reply.text;
    expect(colorChart(grid).slice(1, 4).toString()).toBe('PNG');
    const original = freeChannel(provider, model, catalog);
    const proof = gridProof(provider, grid, reply, receipt);
    expect(visionForTest(original, provider, rate, proof).capabilities.vision).toBe(true);
    expect(original.capabilities.vision).toBeFalsy();
    for (const altered of [
      { ...reply, text: 'BBGRYRYBGR' },
      { ...reply, error: 'rejected' },
      { ...reply, responseModels: ['other'] },
      { ...reply, tokens: 0 },
      { ...reply, text: 'I saw RYGGBBYRBB' },
      { ...reply, incompleteStream: true },
    ]) {
      expect(() => gridProof(provider, grid, altered, receipt)).toThrow();
    }
    for (const altered of [
      { ...proof, model: 'hy4flash' },
      { ...proof, digest: 'old' },
      { ...proof, observed: 'unknown' },
      { ...proof, responseCredit: 1 },
    ])
      expect(() => visionForTest(original, provider, rate, altered)).toThrow();
    expect(() =>
      visionForTest(original, provider, { ...rate, checkedAt: now + 72000000, rateChangedAt: now + 1 }, proof),
    ).toThrow();
    expect(() =>
      visionForTest(original, { ...provider, baseUrl: 'http://localhost:8311/v1' }, rate, proof),
    ).toThrow();
  });
  it('rejects image generation, external attachments and unapproved gateway options before dispatch', async () => {
    for (const update of [
      { tools: [{ type: 'image_generation' }] },
      {
        messages: [
          { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/file.png' } }] },
        ],
      },
      { messages: [{ role: 'user', content: [{ type: 'input_video' }] }] },
      { modalities: ['image'] },
      {
        messages: [
          { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }] },
        ],
      },
    ]) {
      const send = vi.fn(async () => sse({ model: model.modelId }));
      const transport = freeTransport(
        provider,
        send,
        () => freeRate(source(), now),
        () => {},
      );
      await expect(
        transport(url, { ...init, body: JSON.stringify({ ...JSON.parse(init.body), ...update }) }),
      ).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
    }
  });
});

it('distinguishes a verified zero price from an absent price, even after profile reload', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'free-channel-price-'));
  const file = path.join(root, 'workbuddy-gateway', 'wb-models-cache.json');
  const unpriced = { ...model, inputPricePer1M: null, outputPricePer1M: null, cachedInputPricePer1M: null };
  const cache = source(Date.now());
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(cache));
  let changed = false;
  try {
    vi.spyOn(os, 'homedir').mockReturnValue(root);
    vi.stubGlobal('fetch', async () => {
      if (changed) {
        cache.catalogs.cn[0].credits = 'x1.00';
        fs.writeFileSync(file, JSON.stringify(cache));
      }
      return Response.json(catalog);
    });
    const profile = await checkFreeChannel(provider, unpriced, 'local-test');
    expect(clearPlaceholderPrices(profile)).toMatchObject({
      inputPricePer1M: 0,
      cachedInputPricePer1M: 0,
      outputPricePer1M: 0,
      priceSource: 'catalog',
    });
    expect(unpriced.inputPricePer1M).toBeNull();
    changed = true;
    await expect(checkFreeChannel(provider, unpriced, 'local-test')).rejects.toThrow();
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it.each(['disconnect', 'eof', 'cancel'] as const)(
  'stops the entire free run after an unverified stream · %s',
  async (mode) => {
    let cancelled = false,
      sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(new TextEncoder().encode('data: {"model":"hy4flash-free"}\n\n'));
        } else if (mode === 'disconnect') controller.error(new Error('offline'));
        else if (mode === 'eof') controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const send = vi.fn(async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
    const audit = vi.fn();
    const run = freeTransport(provider, send, () => freeRate(source(), now), audit);
    const response = await run(url, init);
    if (mode === 'cancel') {
      await response.body!.cancel();
      expect(cancelled).toBe(true);
    } else await expect(response.text()).rejects.toThrow();
    expect(audit).not.toHaveBeenCalled();
    await expect(run(url, init)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  },
);
it('allows chunked UTF-8 with a complete tool-call ending and records undisclosed billing as unknown', async () => {
  const data = new TextEncoder().encode(
    'data: {"model":"hy4flash-free","choices":[{"delta":{"content":"配置"},"finish_reason":"tool_calls"}]}\r\n\r\n',
  );
  const send = vi.fn(
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(c) {
            for (const n of data) c.enqueue(Uint8Array.of(n));
            c.close();
          },
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      ),
  );
  const audit = vi.fn();
  const run = freeTransport(provider, send, () => freeRate(source(), now), audit);
  expect(await (await run(url, init)).text()).toContain('配置');
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ responseCredit: null, observed: model.modelId }));
});
