// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { syncModelsFromProviderEndpoint } from '../../server/adapters';
import { createHistoricalReplayServer } from '../../scripts/replay/server';
import { createEmptyRig } from '../data/anatomicalSlots';
import { INITIAL_TASKS } from './initialTasks';

it('persists unpriced, free and sub-cent calls separately across resyncs and price edits', async () => {
  vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
  const dir = mkdtempSync(join(tmpdir(), 'frankenstein-cost-'));
  const app = createHistoricalReplayServer({ dataDir: dir, defaultWorkspace: dir });
  try {
    const provider = {
      ...app.db.getProviders()[0], id: 'example', protocol: 'openai-compatible' as const,
      apiKeyRef: 'TEST_PRICE', baseUrl: 'https://example.invalid/v1', status: 'connected' as const,
    };
    app.db.saveProviders([provider]);
    app.vault.setSecret(provider.apiKeyRef, 'test');
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/models')) return Response.json({ data: [
        { id: 'alpha' },
        { id: 'beta', currency: 'CNY', inputPricePer1M: 2, cachedInputPricePer1M: 0, outputPricePer1M: 12 },
        { id: 'gamma', currency: 'USD', inputPricePer1M: 3 },
        { id: 'delta', currency: 'CNY', inputPricePer1M: 0, cachedInputPricePer1M: 0, outputPricePer1M: 0 },
      ] });
      const content = JSON.stringify({ message: '收到', continueTask: false, assignments: [], adjustmentRequested: false });
      const usage = { prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 40 } };
      return new Response('data: ' + JSON.stringify({ choices: [{ delta: { content } }], usage }) + '\n\ndata: [DONE]\n\n');
    });
    const sync = async () => {
      const result = await syncModelsFromProviderEndpoint(provider, app.db.getModels(), app.vault);
      expect(result.ok).toBe(true);
      app.db.saveModels(result.models);
      return result.models[0];
    };
    const model = await sync();
    expect(model.inputPricePer1M).toBeNull();
    expect(app.db.getModels().map(m => m.inputPricePer1M)).toEqual([null, 2, null, 0]);
    const slots = createEmptyRig();
    slots.head.modelId = model.id;
    app.db.saveRigSlots(slots);
    app.db.saveTask({
      ...INITIAL_TASKS[0], id: 'billing', workspacePath: dir, ledger: [], stream: [], spentCny: 0,
      turnCount: 0, coordinatorModelId: model.id, pendingCoordinatorModelId: null,
    });
    await app.orchestrator.runTaskTurn('billing', '请确认');
    const free = {
      ...model, priceSource: 'manual' as const, inputPricePer1M: 0, cachedInputPricePer1M: 0, outputPricePer1M: 0,
    };
    app.db.saveModels([free]);
    expect((await sync()).inputPricePer1M).toBe(0);
    await app.orchestrator.runTaskTurn('billing', '请确认');
    app.db.saveModels([{ ...free, inputPricePer1M: 10, cachedInputPricePer1M: 2, outputPricePer1M: 20 }]);
    await app.orchestrator.runTaskTurn('billing', '请确认');
    const saved = app.db.getTask('billing')!;
    expect(saved.spentCny).toBeCloseTo(0.0007, 9);
    expect(saved.ledger.reduce((sum, event) => sum + event.tokens, 0)).toBe(303);
    const events = saved.ledger.filter(event => event.type === 'usage');
    expect(events).toHaveLength(3);
    // An unknown price is distinct from an unknown cache split.
    for (const event of events) expect(event).toMatchObject({
      tokens:101, inputTokens:100, cachedInputTokens:40, outputTokens:1,
    });
    expect(events[0]).toMatchObject({ costCny: null, excluded: [expect.stringContaining('alpha')] });
    expect(events[1]).toMatchObject({ costCny: 0, free: true });
    expect(events[2].costCny).toBeCloseTo(0.0007, 9);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
