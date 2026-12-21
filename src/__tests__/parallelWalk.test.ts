// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { RunStore } from '../../server/runStore';
import { Snapshots } from '../../server/snapshots';
import { collectEvidence } from '../../server/verification';
import * as renderer from '../../server/headlessInspect';
import type { ToolExecutionContext } from '../../server/tools';
import type { UserFlow, WalkPage } from '../../server/userFlows';

it.each(['normal', 'abort', 'failed'] as const)(
  'runs independent input paths two at a time with ordered receipts and replay · %s',
  async (mode) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-qa-'));
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-reports-'));
    fs.writeFileSync(path.join(root, 'index.html'), '<body>test</body>');
    const pool = new Snapshots(root);
    const sql = new DatabaseSync(':memory:');
    const runs = new RunStore(sql, () => {});
    const binding = { candidateId: 'c', workspaceRevision: 'w', requirementVersion: 1, verifiedAt: '' };
    const journal = { binding, runs, runId: 'run' };
    const fork = pool.fork();
    const plan = {
      browser: true,
      commands: [],
      noCommands: true,
      replay: false,
      obligations: [],
      pages: [{ kind: 'browser' as const, entry: 'index.html', id: 'p' }],
    };
    const controller = new AbortController();
    const context = {
      signal: controller.signal,
      activeTier: 'turbo',
      rules: [],
      taskApprovedResources: new Set(),
      vault: { redact: (s: string) => s },
    } as unknown as ToolExecutionContext;
    const step = (value: string): UserFlow => ({ goal: value, steps: [{ act: 'key', value }] });
    const walk: WalkPage = async () => ['A', 'B', 'C', 'D'].map(step);
    walk.extend = async () => [step('A'), step('D')];
    const calls: string[] = [];
    const folders = new Set<string>();
    const finished: string[] = [];
    let current = 0,
      peak = 0,
      first = true;
    const inspect = vi.spyOn(renderer, 'inspectWorkspaceWebpage').mockImplementation(async (opts) => {
      const action = opts.driveInput
        ? JSON.parse(opts.evalScript!.split(' = ')[1].split(';')[0])[0].value
        : 'open';
      calls.push(action);
      folders.add(opts.workspacePath);
      peak = Math.max(++current, peak);
      try {
        if (action === 'A') await new Promise((resolve) => setTimeout(resolve, 40));
        if (first && action === 'A') {
          if (mode === 'abort') controller.abort();
          if (mode === 'failed') throw Error('probe unavailable');
        }
        fs.writeFileSync(opts.screenshotAbsPath!, 'mock image');
        return {
          mode: 'electron-webgl',
          ok: true,
          entryPath: 'index.html',
          visualCheck: { nonBlank: true, width: 1, height: 1, uniqueColorsSampled: 8 },
          consoleErrors: [],
          consoleWarnings: [],
          pageErrors: [],
          notFoundPaths: [],
          loadErrors: [],
          screenshotSaved: opts.screenshotAbsPath,
          evalResult: { body: action, controls: [], complete: true, trace: [] },
        };
      } finally {
        finished.push(action);
        current--;
      }
    });
    const run = () =>
      collectEvidence(pool, fork, undefined, [], plan, context, out, async () => {}, journal, undefined, walk);
    try {
      if (mode !== 'normal') {
        await expect(run()).rejects.toThrow();
        expect(current).toBe(0);
        expect(finished).toEqual(['open', 'B', 'A']);
        expect(runs.unknown('run')).toEqual([]);
        first = false;
        context.signal = new AbortController().signal;
      }
      const results = await run();
      expect(peak).toBe(2);
      expect(calls).toEqual(mode === 'normal' ? ['open', 'A', 'B', 'C', 'D'] : ['open', 'A', 'B', 'A', 'C', 'D']);
      expect(calls.length).toBe(folders.size);
      expect(results.map((e) => [e.id, JSON.parse(e.log).evalResult.body])).toEqual(
        ['open', 'A', 'B', 'C', 'D'].map((name, i) => ['E' + (i + 1), name]),
      );
      const checkpointed = calls.length;
      const saved = await run();
      expect(calls.length).toBe(checkpointed);
      expect(saved.map((s) => s.log)).toEqual(results.map((s) => s.log));
      expect(runs.unknown('run')).toEqual([]);
      fs.writeFileSync(saved[2].screenshot!, 'changed image');
      await expect(run()).rejects.toThrow(/检查点/);
      expect(calls.length).toBe(checkpointed);
    } finally {
      inspect.mockRestore();
      runs.close();
      sql.close();
      pool.close();
      for (const dir of [out, root]) fs.rmSync(dir, { force: true, recursive: true });
    }
  },
);
