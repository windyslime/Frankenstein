// @vitest-environment node
import { expect, it, vi } from 'vitest';
import { streamModelCompletion, syncModelsFromProviderEndpoint } from '../../server/adapters';
import { SecretVault } from '../../server/keychain';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import { tmpdir } from 'node:os';

it('syncs the official DeepSeek catalog and streams Flash with its own key', async () => {
  const provider = INITIAL_PROVIDERS.find(p => p.id === 'deepseek')!;
  const vault = new SecretVault(tmpdir());
  const lookup = vi.spyOn(vault, 'getSecret').mockReturnValue('fixture');
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] }))
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'));
  vi.stubGlobal('fetch', fetchMock);
  try {
    const { models } = await syncModelsFromProviderEndpoint(provider, [], vault);
    expect(models).toMatchObject([true, false].map(vision => ({
      maxContextTokens: 1000000, capabilities: { reasoning: true, vision, toolCalls: true },
    })));
    const result = await streamModelCompletion({
      provider, model: models[0], vault, signal: new AbortController().signal,
      systemPrompt: 'test', userPrompt: 'hello', onDelta: vi.fn(),
    });
    expect(result.text).toBe('ok');
    expect(lookup).toHaveBeenCalledWith('KEYCHAIN://DEEPSEEK_API_KEY');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      'https://api.deepseek.com/v1/models', 'https://api.deepseek.com/v1/chat/completions',
    ]);
    expect(fetchMock.mock.calls[1][1].headers.authorization).toBe('Bearer fixture');
  } finally {
    vi.unstubAllGlobals();
  }
});
