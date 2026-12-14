// @vitest-environment node
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SecretVault } from '../../server/keychain';
import { executeAgentTool } from '../../server/tools';

let root: string;
const realProbe = process.env.FRANKENSTEIN_REAL_ELECTRON_PROBE === '1';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'frankenstein-probe-test-'));
  mkdirSync(join(root, 'demo'));
  writeFileSync(join(root, 'demo/index.html'),
    '<title>Tour</title><script src="./tour.js?v=2#test"></script><body style="background:white"></body>');
  writeFileSync(join(root, 'demo/tour.js'), 'window.duration = 60;');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function probe(evalScript: string) {
  const tool = await executeAgentTool({
    id: 'shot', name: 'inspect_webpage', arguments: {
      entryPath: 'demo/index.html?x=2#t=35', waitMs: 200, evalScript,
      screenshotPath: 'scratch/shot.png',
    },
  }, {
    workspacePath: root, mode: 'frankenstein', roleTitle: '测试', modelName: 'mock',
    activeTier: 'auto', rules: [], taskApprovedResources: new Set(), touchedFiles: new Set(),
    vault: new SecretVault(root), signal: new AbortController().signal, allowHostRepoEdits: false,
    requestPermission: async () => false,
  });
  return JSON.parse(tool.outputForModel);
}

it('uses only the pathname for static lookups and never claims to have evaluated or captured', async () => {
  vi.stubEnv('FRANKENSTEIN_REAL_ELECTRON_PROBE', '0');
  const result = await probe('return 123');
  expect(result).toMatchObject({
    ok: true, mode: 'static-fallback', canvasInfo: { title: 'Tour' },
    screenshotSaved: null, screenshotTiming: null, notFoundPaths: [],
  });
  writeFileSync(join(root, 'demo/index.html'), '<script src="./missing.js?rev=3#x"></script>');
  expect((await probe('')).notFoundPaths).toEqual(['./missing.js']);
});

it.runIf(realProbe)('keeps query and hash in Chromium, then captures the post-eval pixels', async () => {
  const result = await probe(`
    document.body.style.background = 'linear-gradient(to right, blue, red)';
    return { search: location.search, hash: location.hash, seconds: 0.35 * window.duration };
  `);
  expect(result).toMatchObject({
    ok: true, mode: 'electron-webgl', notFoundPaths: [],
    evalResult: { search: '?x=2', hash: '#t=35', seconds: 21 },
    visualCheck: { nonBlank: true }, screenshotSaved: 'scratch/shot.png',
    screenshotTiming: 'after-eval',
  });
  expect(result.screenshotNote).toContain('evalScript');
  expect(existsSync(join(root, 'scratch/shot.png'))).toBe(true);
  const failure = await probe("throw new Error('bad frame')");
  expect(failure).toMatchObject({ ok: false, screenshotTiming: 'after-eval-error' });
  expect(failure.evalError).toContain('bad frame');
}, 60_000);
