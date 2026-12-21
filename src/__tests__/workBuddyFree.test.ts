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
function liveStatus(active=true, known=true) {
  const updatedAt=Math.floor(Date.now()/1000);
  const account={state:'paid_exhausted',quotaKnown:true,quotaRemaining:0,schedulingEnabled:true,
    modelStates:{[model.modelId]:{costClass:known?'free':'unknown',observedAt:updatedAt}}};
  return {updatedAt,accounts:[account,{...account,state:'disabled',
    modelStates:{[model.modelId]:{costClass:'free',observedAt:updatedAt}}}],
    models:[{id:model.modelId,cnMultiplier:'0.00x',cnFree:'是',enabled:active,availableAccounts:1}]};
}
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
      send = vi.fn(async () => sse({ model: model.modelId, choices:[{finish_reason:'stop'}],usage: { credit: 0,total_tokens:30 } }));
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
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens:30, credit: outcome === 'valid' ? 0 : 2 },
        choices: [
          {
            finish_reason: 'tool_calls',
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
      fs.writeFileSync(path.join(rateDir,'workbuddy-status.json'),JSON.stringify(liveStatus()));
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
it('decodes chunked UTF-8 but stops when a complete tool call has undisclosed billing', async () => {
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
  await expect((await run(url, init)).text()).rejects.toThrow();
  await expect(run(url,init)).rejects.toThrow();
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({ responseCredit: null, observed: model.modelId }));
});

it.each(['ready','wire','old-invoice','quota-mismatch','unbilled','missing-quota','disabled','account-unknown','metered','other-model'] as const)('enforces the free host policy through the product orchestrator · %s',async outcome=>{
  const {createFrankensteinServer}=await import('../../server/index');
  const {INITIAL_TASKS}=await import('./initialTasks');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'frank-policy-'));
  const ws=path.join(root,'work'), dataDir=path.join(root,'db');
  const rateDir=path.join(root,'workbuddy-gateway');
  fs.mkdirSync(ws); fs.mkdirSync(rateDir);
  const input=path.join(ws,'ui.json');
  fs.writeFileSync(input,'{"tabs":2}\n');
  vi.spyOn(os,'homedir').mockReturnValue(root);
  vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN','1');
  const live={...provider,apiKeyRef:'TEST_ONLY',status:'connected' as const};
  const requests:string[]=[];
  vi.stubGlobal('fetch',async (input:string,init?:RequestInit)=>{
    if(input===provider.baseUrl+'/models')return Response.json(catalog);
    if(input!==url||!init||typeof init.body!=='string')throw Error('wrong destination');
    const body=JSON.parse(init.body);
    requests.push(body.model);
    const wire=['wire','quota-mismatch','missing-quota'].includes(outcome);
    return sse({model:wire?'hy4-flash-free':outcome==='other-model'?'misrouted':model.modelId,
      usage:{prompt_tokens:11,completion_tokens:20,total_tokens:31,original_credit:0.07,
        quota:wire&&outcome!=='missing-quota'?{model:outcome==='wire'?model.modelId:'other'}:undefined,
        credit:outcome==='metered'?1:outcome==='unbilled'?undefined:0},
      choices:[{finish_reason:'tool_calls',delta:{tool_calls:[{id:'a',index:0,type:'function',function:{name:'write_file',
        arguments:JSON.stringify({path:'ui.json',content:'{"tabs":4}\n'})}}]}}]});
  });
  const engine=createFrankensteinServer({dataDir,defaultWorkspace:ws,channel:'hy4-free'});
  try {
    const {db,vault,orchestrator}=engine;
    vault.setSecret(live.apiKeyRef,'test-value');
    db.saveSettings({mode:'frankenstein',activePermissionTier:'turbo'});
    db.saveProviders([live]);
    db.saveModels([{...INITIAL_MODELS[0],...model,providerName:live.name,name:'free',
      inputPricePer1M:null,outputPricePer1M:null,cachedInputPricePer1M:null}]);
    const before=db.getRigSlots();
    fs.writeFileSync(path.join(rateDir,'wb-models-cache.json'),JSON.stringify(source(Date.now())));
    fs.writeFileSync(path.join(rateDir,'workbuddy-status.json'),JSON.stringify(liveStatus(outcome!=='disabled',outcome!=='account-unknown')));
    db.saveTask({...structuredClone(INITIAL_TASKS[0]),id:'host',workspacePath:ws,mode:'frankenstein',state:'新建',workflowVersion:2,
      running:false,paused:false,turnCount:0,budgetCny:5,spentCny:0,stream:[],ledger:[],coordinatorModelId:'legacy-model',pendingCoordinatorModelId:null});
    if (outcome==='old-invoice') {
      const previous='model/interrupted/free/'+freeModel;
      db.runs.begin('interrupted',previous,{});
      db.runs.settle('interrupted',previous,'unknown');
    }
    const done=await orchestrator.runTaskTurn('host','把 ui.json 的 tabs 改为 4。');
    expect(done?.runtime?.coordinatorId).toBe(freeModel);
    expect(requests).toEqual(outcome==='disabled'||outcome==='account-unknown'||outcome==='old-invoice'?[]:[model.modelId]);
    const passed=outcome==='ready'||outcome==='wire';
    expect(fs.readFileSync(input,'utf8')).toBe(passed?'{"tabs":4}\n':'{"tabs":2}\n');
    expect(db.getRigSlots()).toEqual(before);
    expect(!!done?.delivery?.published).toBe(passed);
    if(!passed){
      expect(done?.runtime?.state).toBe('Paused');
      expect(done?.delivery?.candidates??[]).toHaveLength(0);
      expect(done?.runtime?.errors.at(-1)?.message).not.toMatch(/连续两轮/);
    }
    if(passed){
      expect(done?.runtime?.channel?.receipts).toHaveLength(1);
      expect(done?.runtime?.channel?.receipts[0]).toMatchObject({verified:true,responseCredit:0,observed:outcome==='wire'?'hy4-flash-free':model.modelId});
      expect(done?.ledger.find(l=>l.type==='usage')?.identityUnconfirmed).toBe(false);
      expect(done?.ledger.filter(l=>l.type==='usage').map(l=>l.modelId)).toEqual([freeModel]);
    }
  } finally {
    await engine.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();vi.unstubAllEnvs();
    fs.rmSync(root,{recursive:true,force:true});
  }
});

it('rejects old runner plans before reading configuration or creating an attempt', async () => {
  const { firstRun } = await import('../../scripts/evaluation/coding');
  const { openTeam } = await import('../../scripts/evaluation/decathlon/session');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'stopped-plans-'));
  try {
    fs.mkdirSync(path.join(root,'work'));
    vi.stubEnv('FRANKENSTEIN_DATA_DIR',path.join(root,'absent'));
    await expect(firstRun(root,path.join(root,'registered'),{
      name:'unused',minutes:1,prompt:'unused',material:{},directOnly:true
    })).rejects.toThrow('HY4 Flash');
    expect(()=>openTeam({lab:root,output:root,tag:'retired',key:'old',protocol:'old',code:'retired'})).toThrow('HY4 Flash');
    expect(fs.readdirSync(root)).toEqual(['work']);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(root,{recursive:true,force:true});
  }
});

it('requires a current bill and the dated December extension for a refreshed gateway row without freeUntil',()=>{
  const cache=source(now);
  Reflect.deleteProperty(cache.rateUsage[key],'freeUntil');
  expect(()=>freeRate(cache,now)).toThrow();
  Object.assign(cache.catalogs.cn[0],{promoUntil:'2026-12-01T00:00:00+08:00',promoFrom:'2026-11-16T00:00:00+08:00'});
  expect(freeRate(cache,now).freeUntil).toBe(Date.parse('2027-01-01T00:00:00+08:00'));
  Object.assign(cache.catalogs.cn[0],{rateChangedAt:now-5*3600000});
  cache.rateUsage[key].at=now-4*3600000;
  expect(()=>freeRate(cache,now)).toThrow();
});

it.each(['paired','different','old','count','credit','conflict'] as const)(
  'joins only the same new gateway bill to a zero-cost wire response without a quota model · %s',async state=>{
    const c=source(now);
    const trace='55555555-1111-4222-b333-444444444444';
    const updated=structuredClone(c);
    Object.assign(updated.rateUsage[key],{request:302,traceId:state==='different'?'other':trace,at:state==='old'?now-1000:now+10,
      tokens:state==='count'?510:501});
    let completed=false;
    const audit=vi.fn();
    const run=freeTransport(provider,async()=>{
      const res=sse({model:'hy4-flash-free',usage:{credit:state==='credit'?0.1:0,total_tokens:501,
        quota:state==='conflict'?{model:'different'}:undefined},choices:[{finish_reason:'stop'}]});
      res.headers.set('x-trace-id',trace);completed=true;return res;
    },()=>completed?freeRate(updated,now+20):freeRate(c,now),audit);
    const result=(await run(url,init)).text();
    if(state==='paired'){
      expect(await result).toContain('hy4-flash-free');
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({gatewayRequest:302,responseCredit:0}));
      expect(JSON.stringify(audit.mock.calls)).not.toContain(trace);
    }else await expect(result).rejects.toThrow();
  });

it.each(['missing-stop','missing-eof','after-eof','ambiguous-usage','missing-tokens'])(
  'requires a complete, unambiguous zero-credit receipt before accepting a stream · %s', async defect=>{
    const frames=[
      {model:model.modelId,choices:[{delta:{content:'done'},finish_reason:defect==='missing-stop'?null:'stop'}]},
      {usage:{credit:0,total_tokens:defect==='missing-tokens'?undefined:17}},
      ...(defect==='ambiguous-usage'?[{usage:{credit:0,total_tokens:21}}]:[]),
    ];
    const data=frames.map(f=>'data: '+JSON.stringify(f)+'\n\n').join('')+
      (defect==='missing-eof'?'':'data: [DONE]\n\n')+
      (defect==='after-eof'?'data: {"choices":[{"delta":{"content":"late"}}]}\n\n':'');
    const send=vi.fn(async()=>new Response(data,{headers:{'content-type':'text/event-stream'}}));
    const dispatch=freeTransport(provider,send,()=>freeRate(source(),now),()=>{});
    await expect((await dispatch(url,init)).text()).rejects.toThrow();
    await expect(dispatch(url,init)).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });

it.each(['incomplete','no-usage','no-bill','fresh','other','rolled','invalid'] as const)(
  'does not reuse a stale successful invoice in a different task database · %s',async outcome=>{
  const {activeFreeRate}=await import('../../server/freeChannel');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rate-gap-'));
  try{
    vi.spyOn(os,'homedir').mockReturnValue(root);
    const now=new Date(2026,11,20,0,0,5).getTime();
    vi.spyOn(Date,'now').mockReturnValue(now);
    const dir=path.join(root,'workbuddy-gateway'),logs=path.join(dir,'logs');
    fs.mkdirSync(logs,{recursive:true});
    fs.writeFileSync(path.join(dir,'wb-models-cache.json'),JSON.stringify(source(now)));
    fs.writeFileSync(path.join(dir,'workbuddy-status.json'),JSON.stringify(liveStatus()));
    const prior=outcome==='rolled'?'2026/12/19 23:59:58':outcome==='fresh'?'2026/12/19 23:59:50':'2026/12/20 00:00:01';
    const label=outcome==='other'?'another':model.modelId;
    const counts=outcome==='invalid'?'未知格式':'状态=200 完整='+(outcome!=='incomplete'&&outcome!=='fresh'&&outcome!=='other'&&outcome!=='rolled')+
      ' 有Token='+(outcome!=='no-usage')+' 有积分='+(outcome!=='no-bill');
    const name='gateway-'+prior.slice(0,10).replaceAll('/','-')+'.log';
    fs.writeFileSync(path.join(logs,name),prior+' [请求统计] 账号=private-account 模型='+label+' '+counts+' 总耗时ms=55\n');
    if(outcome==='fresh'||outcome==='other')expect(activeFreeRate().credit).toBe(0);
    else expect(()=>activeFreeRate()).toThrow('未能核实 WorkBuddy');
  }finally{
    vi.restoreAllMocks();
    fs.rmSync(root,{force:true,recursive:true});
  }
});

it('uses exactly the live gate in the no-inference diagnosis and reveals only the failing stage',async()=>{
  const {billingStatus}=await import('../../server/freeChannel');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'rate-stage-'));
  try{
    const noNetwork=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>{throw Error('unexpected dispatch')});
    vi.spyOn(os,'homedir').mockReturnValue(root);
    vi.spyOn(Date,'now').mockReturnValue(now);
    const dir=path.join(root,'workbuddy-gateway'),logs=path.join(dir,'logs');
    fs.mkdirSync(logs,{recursive:true});
    expect(billingStatus().reason).toBe('rate');
    fs.writeFileSync(path.join(dir,'wb-models-cache.json'),JSON.stringify(source(now)));
    const state=path.join(dir,'workbuddy-status.json');
    expect(billingStatus().reason).toBe('status');
    fs.writeFileSync(state,JSON.stringify(liveStatus(true,false)));
    expect(billingStatus().reason).toBe('account');
    fs.writeFileSync(state,JSON.stringify(liveStatus()));
    expect(billingStatus(()=>now)).toMatchObject({eligible:false,reason:'unresolved'});
    expect(billingStatus()).toMatchObject({eligible:true,reason:'verified',requests:0,checkedAt:now});
    const dt=new Date(now),d=[dt.getFullYear(),dt.getMonth()+1,dt.getDate()].map(n=>String(n).padStart(2,'0')).join('-');
    fs.writeFileSync(path.join(logs,'gateway-'+d+'.log'),'invalid [请求统计] 账号=private-account 模型='+model.modelId+' 完整=false\n');
    expect(billingStatus().reason).toBe('gap');
    expect(JSON.stringify(billingStatus())).not.toMatch(/private|trace|root|账号=|workbuddy-gateway\//);
    expect(noNetwork).not.toHaveBeenCalled();
  }finally{vi.restoreAllMocks();fs.rmSync(root,{force:true,recursive:true})}
});

it('uses the local catalog default window before authorization, never raising a lower role budget',async()=>{
  const {syncModelsFromProviderEndpoint}=await import('../../server/adapters');
  const {modelContext}=await import('../../server/modelLimits');
  const {SecretVault}=await import('../../server/keychain');
  const vault=new SecretVault(os.tmpdir());
  try{
    vi.spyOn(vault,'getSecret').mockReturnValue('fixture');
    vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json(catalog));
    const [entry]=(await syncModelsFromProviderEndpoint(provider,[],vault)).models;
    expect(entry).toMatchObject({maxContextTokens:960000,effectiveContextTokens:300000,defaultContextTokens:300000});
    const [resynced]=(await syncModelsFromProviderEndpoint(provider,[{...entry,effectiveContextTokens:960000}],vault)).models;
    expect(resynced.effectiveContextTokens).toBe(300000);
    const smaller={...entry,effectiveContextTokens:47200};
    expect(freeChannel(provider,smaller,catalog).effectiveContextTokens).toBe(47200);
    expect(modelContext({...entry,effectiveContextTokens:960000})).toBe(300000);
    expect((await syncModelsFromProviderEndpoint(provider,[smaller],vault)).models[0].effectiveContextTokens).toBe(47200);
  }finally{vi.restoreAllMocks()}
});

it('separates live parallel requests from abandoned dispatches before reopening or cancelling a task',async()=>{
  const {FrankensteinDatabase,readUnconfirmed}=await import('../../server/db');
  const {newBoard}=await import('../../server/lifecycle');
  const {INITIAL_TASKS}=await import('./initialTasks');
  const {freeBilling}=await import('../services/freeBilling');
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'channel-ownership-'));
  let db=new FrankensteinDatabase(root,root);
  try{
    const task={...structuredClone(INITIAL_TASKS[0]),id:'exclusive-qa',ledger:[],running:true,paused:false};
    const b=task.runtime=newBoard(task,'change file',root,'snapshot');
    b.channel={model:freeModel,endpoint:'http://localhost/v1',receipts:[]};
    db.runs.record(task,'TaskCreated','begin');
    db.runs.record(task,'StateChanged','reading',{next:'Understanding'});
    const op='model/review/1/'+freeModel;
    db.runs.begin(b.runId,op,{});
    expect(readUnconfirmed(freeModel,root)).toBe(0);
    expect(db.runs.lastUnconfirmedModel(freeModel)).toBe(0);
    db.close();
    // A read-only preflight must notice the closed owner before any migration
    // has a chance to turn pending into unknown, even with a newer rate.
    const preflight=readUnconfirmed(freeModel,root);
    db=new FrankensteinDatabase(root,root);
    expect(preflight).toBeGreaterThan(Date.now());
    const paused=db.getTask(task.id)!;
    expect(freeBilling(paused)?.state).toBe('unknown');
    paused.runtime!.recovery=undefined;
    db.runs.record(paused,'TaskCancelled','user cancelled',{next:'Cancelled'});
    expect(freeBilling(paused)?.state).toBe('unknown');
    expect(freeBilling(db.getTasks().find(t=>t.id===task.id)!)?.state).toBe('unknown');
    const restored=db.getTask(task.id)!;
    expect(freeBilling(restored)?.state).toBe('unknown');
    expect(db.runs.unknown(b.runId)).toEqual([op]);
    expect(readUnconfirmed('unrelated',root)).toBe(0);
  }finally{db.close();fs.rmSync(root,{force:true,recursive:true})}
});
