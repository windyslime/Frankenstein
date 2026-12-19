// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { testProviderConnection } from '../../server/adapters';
import { createFrankensteinServer } from '../../server/index';

vi.mock('../data/beta', () => ({ isBeta: true }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('isolates the beta catalog and never falls back to environment credentials or plaintext', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'frank-beta-'));
  vi.stubEnv('OPENAI_API_KEY', 'unused-test-value');
  const secretStorage = {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn(() => Buffer.from('opaque')),
    decryptString: vi.fn(() => 'test-value'),
  };
  const options = { dataDir: dir, defaultWorkspace: dir, serveDist: true, secretStorage };
  let engine = createFrankensteinServer(options);
  try {
    expect(engine.db.getProviders()).toEqual([]);
    expect(engine.db.getModels()).toEqual([]);
    const request = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ data: [] }));
    vi.stubGlobal('fetch', request);
    const result = await testProviderConnection({
      id: 'custom', protocol: 'anthropic-messages', name: 'Test', baseUrl: 'https://offline.invalid/v1',
      apiKeyRef: 'KEYCHAIN://TEST', accentColor: '#000', status: 'untested',
      cacheProfile: { verifiedDate: '', sessionContinuity: '', responseIdTtl: '', cacheType: 'stateless', cacheTtl: '', notes: '' },
    }, engine.vault, 'test-value');
    expect(result.ok).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0];
    expect(url).toBe('https://offline.invalid/v1/models');
    expect(init.method ?? 'GET').toBe('GET');
    expect(init.body).toBeUndefined();
    expect(init.headers).toMatchObject({ 'x-api-key': 'test-value' });
    expect(engine.db.getModels()).toEqual([]);
    const ref = 'KEYCHAIN://OPENAI_API_KEY';
    expect(engine.vault.getSecret(ref)).toBeNull();
    secretStorage.isEncryptionAvailable.mockReturnValueOnce(false);
    expect(() => engine.vault.setSecret(ref, 'test-value')).toThrow('未保存');
    expect(engine.vault.getSecret(ref)).toBeNull();
    engine.vault.setSecret(ref, 'test-value');
    expect(readFileSync(join(dir, 'secrets.encrypted.json'), 'utf8')).not.toContain('test-value');
    await engine.close();
    engine = createFrankensteinServer(options);
    expect(engine.vault.getSecret(ref)).toBe('test-value');
    engine.vault.deleteSecret(ref);
    expect(engine.vault.getSecret(ref)).toBeNull();
  } finally {
    await engine.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
