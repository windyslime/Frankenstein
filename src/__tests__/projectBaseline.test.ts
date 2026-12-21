// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, afterEach } from 'vitest';
import { Snapshots, workspaceRevision } from '../../server/snapshots';
import { RunStore } from '../../server/runStore';
import { SecretVault } from '../../server/keychain';
import { buildProjectVerifier, projectCheckName } from '../../server/projectVerifier';
import { measureBaseline, compareWithBaseline } from '../../server/projectBaseline';
import { collectEvidence } from '../../server/verification';
import type { ToolExecutionContext } from '../../server/tools';
const clean: (() => void)[] = [];
afterEach(() => {
  for (const f of clean.splice(0)) f();
});
const metric = { id: 'latency', label: 'CPU', direction: 'min' as const, samples: 5 };
const commands = [projectCheckName];
const key = 'trial';
function example() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baseline-'));
  const db = new DatabaseSync(':memory:');
  const runs = new RunStore(db, () => {});
  fs.writeFileSync(path.join(dir, 'data.js'), 'before');
  const pool = new Snapshots(dir);
  const calls: string[] = [];
  clean.push(() => {
    pool.close();
    db.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });
  const command = (reuse = true, ok = true) =>
    buildProjectVerifier(
      'example',
      async (command, cwd) => {
        const value = fs.readFileSync(path.join(cwd, 'data.js'), 'utf8');
        calls.push(value);
        fs.writeFileSync(path.join(cwd, 'build.tmp'), 'disposable');
        return {
          command,
          exitCode: ok ? 0 : 1,
          durationMs: 10,
          lines: ['value=9999'],
          measurement: {
            ...metric,
            value: value === 'before' ? 44 : 12,
            feedback: value === 'before' ? 'five groups' : 'fresh result',
          },
        };
      },
      { objective: metric, reuse, timeoutMs: 12000 },
    );
  const ctx: ToolExecutionContext = {
    mode: 'frankenstein',
    workspacePath: dir,
    isolatedCommand: command(),
    activeTier: 'turbo',
    modelName: 'test',
    roleTitle: 'test',
    rules: [],
    vault: new SecretVault(dir),
    signal: new AbortController().signal,
    touchedFiles: new Set(),
    taskApprovedResources: new Set(),
    requestPermission: async () => false,
  };
  return { pool, ctx, runs, calls, command };
}
it('isolates, persists and compares the immutable input without qualifying it as a candidate check', async () => {
  const { pool, ctx, runs, calls } = example();
  const draft = pool.fork();
  fs.writeFileSync(path.join(draft, 'data.js'), 'after');
  const read = () => measureBaseline(pool, commands, ctx, runs, key, 60000);
  const observation = await read();
  expect(observation).toMatchObject({ revision: pool.revision, measurement: { value: 44 } });
  expect(await read()).toEqual(observation);
  expect(calls).toEqual(['before']);
  expect(workspaceRevision(ctx.workspacePath)).toBe(pool.revision);
  const binding = {
    candidateId: 'proposal',
    requirementVersion: 1,
    workspaceRevision: workspaceRevision(draft),
    verifiedAt: new Date().toISOString(),
  };
  const run = () =>
    collectEvidence(
      pool,
      draft,
      undefined,
      [],
      { commands, noCommands: false, browser: false, replay: false },
      ctx,
      ctx.workspacePath,
      async () => {},
      { runs, runId: key, binding },
    );
  for (const data of [await run(), await run()]) {
    const results = data.filter((x) => x.kind === 'command');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ exitCode: 0, ok: true, measurement: { value: 12 } });
    expect(results[0].log).toContain('five groups');
    expect(results[0].log).toContain('fresh result');
    expect(results[0].log).toContain('44');
    expect(results[0].log).toContain('12');
  }
  expect(calls).toEqual(['before', 'after']);
});
it('never runs unregistered, non-reusable, unapproved or unaffordable baselines', async () => {
  const { pool, ctx, runs, calls, command } = example();
  expect(await measureBaseline(pool, [], ctx, runs, '1', 60000)).toBeUndefined();
  expect(
    await measureBaseline(pool, commands, { ...ctx, isolatedCommand: command(false) }, runs, '2', 60000),
  ).toBeUndefined();
  expect(
    await measureBaseline(pool, commands, { ...ctx, activeTier: 'review' }, runs, '3', 60000),
  ).toBeUndefined();
  expect(await measureBaseline(pool, commands, ctx, runs, '4', 20000)).toBeUndefined();
  expect(await measureBaseline(pool, commands, ctx, runs, '4', 60000)).toBeUndefined();
  expect(calls).toEqual([]);
});
it('keeps a negative original result for replay but never compares it, even with a convincing stdout', async () => {
  const { pool, ctx, runs, calls, command } = example();
  ctx.isolatedCommand = command(true, false);
  for (let i = 0; i < 2; i++) expect(await measureBaseline(pool, commands, ctx, runs, key, 60000)).toBeUndefined();
  expect(calls).toEqual(['before']);
});
it('rejects a change of input, tool registration, units, sample count or metric direction', async () => {
  const { pool, ctx, runs } = example();
  const base = (await measureBaseline(pool, commands, ctx, runs, key, 60000))!;
  const sample = { ...metric, value: 41, feedback: 'current' };
  const compare = (b = base, value = sample) => compareWithBaseline(b, pool.revision, ctx.isolatedCommand!, value);
  expect(compare()).toContain('44');
  expect(compare({ ...base, revision: 'elsewhere' })).toBe('');
  expect(compare({ ...base, check: 'different' })).toBe('');
  for (const patch of [{ id: 'paint' }, { label: 'fps' }, { samples: 1 }, { direction: 'max' }, { value: NaN }])
    expect(compare(base, { ...sample, ...patch } as typeof sample)).toBe('');
});
