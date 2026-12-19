// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createFrankensteinServer } from '../../server/index';
import { INITIAL_MODELS } from './models';
import { INITIAL_PROVIDERS } from '../data/initialProviders';

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}

afterEach(() => vi.unstubAllEnvs());

it.each(['anthropic-messages', 'responses-api', 'openai-compatible'] as const)(
  '%s checks the catalog only, including when a local model is already configured',
  async protocol => {
    const dir = mkdtempSync(join(tmpdir(), 'catalog-check-'));
    vi.stubEnv('FRANKENSTEIN_DISABLE_KEYCHAIN', '1');
    const calls: string[] = [];
    let redirect = false;
    const upstream = createServer((req, res) => {
      calls.push(req.method + ' ' + req.url);
      if (redirect && req.url === '/v1/models') return res.writeHead(302, { location: '/other' }).end();
      const valid = protocol === 'anthropic-messages'
        ? req.headers['x-api-key'] === 'fixture' && !!req.headers['anthropic-version']
        : req.headers.authorization === 'Bearer fixture';
      if (!valid) return res.writeHead(401).end();
      res.end(JSON.stringify({ data: [{ id: 'remote-only' }] }));
    });
    const app = createFrankensteinServer({ dataDir: dir, defaultWorkspace: dir });
    try {
      const baseUrl = await listen(upstream) + '/v1/';
      const provider = { ...INITIAL_PROVIDERS[0], id: 'custom', apiKeyRef: 'KEYCHAIN://TEST_ONLY', protocol, baseUrl };
      app.db.saveProviders([provider]);
      app.db.saveModels([{ ...INITIAL_MODELS[0], id: 'custom:local', providerId: 'custom', modelId: 'local' }]);
      const route = await listen(app.server) + '/api/providers/custom/';
      const post = async (name: string, body = {}) =>
        (await fetch(route + name, { method: 'POST', body: JSON.stringify(body) })).json();
      expect((await post('test')).result.status).toBe('untested');
      expect((await post('secret', { secret: 'fixture', verify: true })).ok).toBe(true);
      expect((await post('test')).result.ok).toBe(true);
      redirect = true;
      expect((await post('test')).result.ok).toBe(false);
      expect(calls).toEqual(Array(4).fill('GET /v1/models'));
      expect(app.db.getModels().map(model => model.modelId)).toEqual(['local']);
    } finally {
      await app.close();
      upstream.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
