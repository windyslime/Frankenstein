import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const targetUrl = process.env.VITE_DEV_SERVER_URL || 'http://127.0.0.1:5173';

async function waitForUrl(url, maxWaitMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // Wait for Vite to come up
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

await waitForUrl(targetUrl);

const electronBin = path.join(rootDir, 'node_modules', '.bin', 'electron');
const child = spawn(electronBin, [path.join(rootDir, 'electron', 'main.mjs')], {
  cwd: rootDir,
  stdio: 'inherit',
  env: { ...process.env, VITE_DEV_SERVER_URL: targetUrl },
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
