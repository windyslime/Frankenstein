// @vitest-environment node
import { it, expect } from 'vitest';
import { assess } from '../../server/delivery';

it('requires a real evidence reference for each required check and never trusts bulk approval', () => {
  const criteria = ['入口', '导出', '边界'].map((text, i) => ({ id: String(i), text, met: true }));
  const result = assess(
    criteria,
    JSON.stringify({
      passed: true,
      blockers: [],
      checks: [
        { id: '0', status: 'passed', evidence: ['E1'] },
        { id: '1', status: 'passed', evidence: ['invented'] },
      ],
    }),
    [{ id: 'E1', kind: 'command', label: 'node --check app.js', log: 'ok', ok: true }],
  );
  expect(result.passed).toBe(false);
  expect(result.checks.map((c) => c.status)).toEqual(['passed', 'unverified', 'unverified']);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Snapshots } from '../../server/snapshots';

it('isolates dirty input, rejects colliding writes and refuses to overwrite a concurrent edit', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-test-'));
  const file = path.join(root, 'a.js');
  fs.writeFileSync(file, 'dirty');
  const pool = new Snapshots(root);
  try {
    const a = pool.fork(),
      b = pool.fork();
    fs.writeFileSync(path.join(a, 'a.js'), 'one');
    expect(fs.readFileSync(path.join(b, 'a.js'), 'utf8')).toBe('dirty');
    fs.writeFileSync(path.join(b, 'a.js'), 'two');
    expect(() => pool.merge(a, b)).toThrow(/冲突/);
    fs.writeFileSync(file, 'user');
    expect(() => pool.publish(a)).toThrow(/变更/);
    expect(fs.readFileSync(file, 'utf8')).toBe('user');
  } finally {
    pool.close();
    fs.rmSync(root, { recursive: true });
  }
});

import { executeWorkspaceCommand } from '../../server/policy';
import type { SecretVault } from '../../server/keychain';

it.runIf(process.platform === 'darwin')('limits verification scripts to the disposable tree', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scope-test-'));
  try {
    const cwd = path.join(root, 'test');
    fs.mkdirSync(cwd);
    const run = (cmd: string) =>
      executeWorkspaceCommand(cmd, cwd, { redact: (s: string) => s } as SecretVault, 5000, undefined, true);
    expect((await run('node -e "console.log(1)"')).exitCode).toBe(0);
    expect((await run('echo ok > result')).exitCode).toBe(0);
    expect((await run('echo no > ../other')).exitCode).not.toBe(0);
    expect(fs.existsSync(path.join(root, 'other'))).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});
