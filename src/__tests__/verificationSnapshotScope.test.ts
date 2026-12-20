// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { executeWorkspaceCommand } from '../../server/policy';
import { Snapshots } from '../../server/snapshots';
import { aliasWorkspaceCommand, executeAgentTool, type ToolExecutionContext } from '../../server/tools';
import type { SecretVault } from '../../server/keychain';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('rewrites only complete references to the visible workspace root', () => {
  const origin = '/app';
  const snapshot = '/tmp/frank-snapshot/deadbeef';
  expect(aliasWorkspaceCommand('cd /app && python -c "import sample"', origin, snapshot))
    .toBe('cd ' + snapshot + ' && python -c "import sample"');
  expect(aliasWorkspaceCommand("python -c \"import sys; sys.path.insert(0, '/app')\"", origin, snapshot))
    .toBe("python -c \"import sys; sys.path.insert(0, '" + snapshot + "')\"");
  expect(aliasWorkspaceCommand('git -C /app diff HEAD~1 -- /app/sample.py', origin, snapshot))
    .toBe('git -C ' + snapshot + ' diff HEAD~1 -- ' + snapshot + '/sample.py');
  expect(aliasWorkspaceCommand('cat /application/config /app-other/file /app.py', origin, snapshot))
    .toBe('cat /application/config /app-other/file /app.py');
  expect(aliasWorkspaceCommand('cd /app&&echo ok', origin, snapshot))
    .toBe('cd ' + snapshot + '&&echo ok');
  expect(aliasWorkspaceCommand('echo no-origin', origin, snapshot)).toBe('echo no-origin');
});

it('runs validation commands in the snapshot even when they cd to the visible workspace path', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-scope-'));
  roots.push(root);
  const origin = path.join(root, 'app');
  fs.mkdirSync(origin);
  fs.writeFileSync(path.join(origin, 'sample.py'), 'def answer():\n    return 1\n');
  const pool = new Snapshots(origin);
  try {
    const snapshot = pool.fork();
    fs.writeFileSync(path.join(snapshot, 'sample.py'), 'def answer():\n    return 2\n');
    const vault = { redact: (value: string) => value } as SecretVault;
    const ctx: ToolExecutionContext = {
      workspacePath: snapshot,
      originWorkspacePath: origin,
      isolateCommand: true,
      mode: 'frankenstein',
      roleTitle: '统一验证',
      modelName: '本地引擎',
      activeTier: 'turbo',
      rules: INITIAL_POLICY_RULES,
      taskApprovedResources: new Set(),
      vault,
      signal: new AbortController().signal,
      touchedFiles: new Set(),
      requestPermission: async () => true,
      // A Linux task container has no sandbox-exec. Its custom isolatedCommand
      // therefore relies on the command alias and the snapshot cwd alone.
      isolatedCommand: (command, cwd, timeoutMs, signal) =>
        executeWorkspaceCommand(command, cwd, vault, timeoutMs, signal, false),
    };
    const command = `cd ${origin} && python3 -c "import sample; assert sample.answer() == 2; print('snapshot-ok')"`;
    const out = await executeAgentTool(
      { id: 'scope-check', name: 'run_command', arguments: { command } },
      ctx,
    );
    expect(out.status, out.outputForModel).toBe('done');
    expect(out.outputForModel).toContain('snapshot-ok');
    // The original workspace still has its old source and no Python cache
    // created by running an import against `/app`.
    expect(fs.readFileSync(path.join(origin, 'sample.py'), 'utf8')).toContain('return 1');
    expect(fs.readdirSync(origin).sort()).toEqual(['sample.py']);
  } finally {
    pool.close();
  }
});
