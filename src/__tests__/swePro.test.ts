// @vitest-environment node
import { expect, it } from 'vitest';
import { readCatalog, pilotId } from '../../scripts/swe-pro/catalog';
import { commandShell } from '../../server/policy';
import { verdict } from '../../scripts/swe-pro/docker';
import { benchmarkModels, benchmarkRig, confirmResponse } from '../../scripts/swe-pro/rig';
import { assess, type Attempt } from '../../scripts/swe-pro/assess';
import { queue } from '../../scripts/swe-pro/series';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

it('only accepts the pinned Scale V2 manifest and selects a deterministic Python smoke task', () => {
  expect(() => readCatalog(Buffer.from('fake  tasks/instance_1/instruction.md'))).toThrow(/SHA256SUMS/);
  const ids = ['instance_ansible__ansible-abc', 'instance_NodeBB__NodeBB-123'];
  expect(pilotId(ids)).toBe(ids[0]);
});

it('runs sandbox commands on Linux images with only POSIX sh or bash', () => {
  expect(commandShell('linux', () => false)).toBe('/bin/sh');
  expect(commandShell('linux', file => file === '/bin/bash')).toBe('/bin/bash');
  expect(commandShell('darwin', () => true)).toBe('/bin/zsh');
  expect(commandShell('win32', () => false)).toBe('cmd.exe');
});

it('keeps verifier failures separate from unresolved patches and refuses conflicting rewards', () => {
  expect(verdict(0, 'Required tests: 1\nRESULT: PASSED\n', '1\n')).toBe(1);
  expect(verdict(1, 'Required tests: 2\nRESULT: FAILED\n', '0\n')).toBe(0);
  expect(() => verdict(1, 'missing dependency', '0')).toThrow();
  expect(() => verdict(1, 'Required tests: 3\nRESULT: FAILED', '1')).toThrow();
  expect(() => verdict(0, 'Required tests: 0\nRESULT: PASSED', '1')).toThrow();
});

it('exposes only the four approved model IDs and pins every role to this pool', () => {
  const allowed = ['kimi-k3.1-pro', 'deepseek-v4.1-flash', 'minimax-m4', 'glm-5.4'];
  const models = [...allowed, 'glm-5.3', 'kimi-k3.1-pro-preview', 'auto'].map(modelId =>
    ({ modelId, id: 'wb:' + modelId, providerId: 'wb' }));
  const selected = benchmarkModels(models, 'wb', models.map(m => m.modelId));
  expect(selected.map(m => m.modelId)).toEqual(allowed);
  expect(() => benchmarkModels(models, 'wb', allowed.slice(1))).toThrow();
  const roles = Object.values(benchmarkRig(selected));
  expect(new Set(roles.map(s => s.modelId))).toEqual(new Set(allowed.map(m => 'wb:' + m)));
  expect(roles.every(s => s.locked && !s.backupModelId)).toBe(true);
});

const ids = Array.from({ length: 642 }, (_, i) => 'task-' + i);
function trials(passed: number): Attempt[] {
  return ids.flatMap((id, i) => Array.from({ length: 5 }, (_, r) => ({
    id, profile: 'frozen', repetition: r + 1, score: i < passed ? 1 as const : 0 as const,
  })));
}

it('requires five full rounds above 93% plus a lower confidence bound computed over tasks', () => {
  expect(assess(ids, trials(640)).stable).toBe(true);
  expect(assess(ids, trials(598)).stable).toBe(false);
  expect(assess(ids, trials(640).slice(1)).stable).toBe(false);
  const unstable = trials(640);
  unstable.forEach(a => { if (a.repetition === 1 && ids.indexOf(a.id) >= 590) a.score = 0; });
  expect(assess(ids, unstable).stable).toBe(false);
  expect(() => assess(ids, [unstable[0], unstable[0]])).toThrow();
  expect(() => assess(ids, [unstable[0], { ...unstable[1], profile: 'different' }])).toThrow();
});

it('rejects an unverified or silently substituted model response before it can be used', () => {
  const frame = (id: string) => 'data: ' + JSON.stringify({ model: id, choices: [{ delta: { content: 'ok' } }] }) + '\n';
  expect(confirmResponse(frame('glm-5.4') + 'data: [DONE]\n', 'glm-5.4')).toBe(true);
  expect(confirmResponse(frame('glm-5.4') + frame('glm-5.3'), 'glm-5.4')).toBe(false);
  expect(confirmResponse('data: {}\n', 'minimax-m4')).toBe(false);
});

it('resumes an interrupted verifier with the existing patch and never reruns a graded failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pro-series-'));
  try {
    mkdirSync(join(dir, 'task', '1'), { recursive: true });
    mkdirSync(join(dir, 'task', '2'), { recursive: true });
    writeFileSync(join(dir, 'task', '1', 'result.json'), '{"score":0}');
    writeFileSync(join(dir, 'task', '2', 'attempt.json'), '{}');
    expect(queue(['task'], dir).map(j => [j.repetition, j.mode])).toEqual([
      ['2', 'regrade'], ['3', 'run'], ['4', 'run'], ['5', 'run'],
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('bounds concurrent trials and drains active workers before releasing the shared image on error', async () => {
  const { runBatch } = await import('../../scripts/swe-pro/dispatch');
  const events: string[] = [];
  let active = 0;
  let peak = 0;
  await expect(runBatch([1, 2, 3, 4, 5], 2, async n => {
    events.push('start' + n);
    peak = Math.max(peak, ++active);
    if (n === 2) throw new Error('interrupted');
    await new Promise(resolve => setTimeout(resolve, 10));
    active--;
    events.push('end' + n);
  })).rejects.toThrow('interrupted');
  expect(peak).toBe(2);
  expect(events).toEqual(['start1', 'start2', 'end1']);
  const seen: number[] = [];
  await runBatch([1, 2, 3, 4, 5], 2, async n => { seen.push(n); });
  expect(seen).toEqual([1, 2, 3, 4, 5]);
});

it('archives an unavailable gateway only when no model ever answered and there is no patch', async () => {
  const { quarantineOutages } = await import('../../scripts/swe-pro/dispatch');
  const base = mkdtempSync(join(tmpdir(), 'pro-outages-'));
  try {
    for (const [n, statuses] of [[502, 502], [502, 200], [409], [503], [200]].entries()) {
      const dir = join(base, 'task', String(n + 1));
      mkdirSync(dir, { recursive: true });
      const engine = { requests: statuses.length, usageEvents: 0, timeout: false };
      writeFileSync(join(dir, 'result.json'), JSON.stringify({ start: '2026-12-14T00:00:00.000Z', engine, score: 0 }));
      writeFileSync(join(dir, 'trace.jsonl'), statuses.map(status => JSON.stringify({ status })).join('\n'));
      writeFileSync(join(dir, 'model.patch'), n === 3 ? 'patch' : '');
    }
    expect(quarantineOutages(base, ['task'])).toBe(1);
    expect(quarantineOutages(base, ['task'])).toBe(0);
    expect(queue(['task'], base)).toEqual([{ id: 'task', mode: 'run', repetition: '1' }]);
    const { readFileSync } = await import('node:fs');
    const log = join(base, 'outages', 'task', '1', '1797206400000', 'trace.jsonl');
    expect(readFileSync(log, 'utf8')).toContain('502');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

it('changes only the head in a paired trial and rejects any other head selection', () => {
  const models = ['kimi-k3.1-pro', 'deepseek-v4.1-flash', 'minimax-m4', 'glm-5.4']
    .map(modelId => ({ id: 'wb:' + modelId, modelId, providerId: 'wb' }));
  const baseline = benchmarkRig(models);
  const challenger = benchmarkRig(models, 'deepseek-v4.1-flash');
  expect(challenger).toEqual({ ...baseline, head: { ...baseline.head, modelId: 'wb:deepseek-v4.1-flash' } });
  expect(() => benchmarkRig(models, 'auto')).toThrow();
});

it('only accepts the official Flash alias for the pinned Flash backend with its matching fingerprint', () => {
  const fingerprint = 'a'.repeat(32);
  const frame = (model: string, system_fingerprint?: string) =>
    'data: ' + JSON.stringify({ model, system_fingerprint, choices: [{ delta: { content: 'ok' } }] }) + '\n';
  const exact = frame('deepseek-flash', fingerprint);
  const flash = 'deepseek-v4.1-flash';
  expect(confirmResponse(exact, flash, fingerprint)).toBe(true);
  expect(confirmResponse(exact, flash)).toBe(false);
  expect(confirmResponse(exact, 'minimax-m4', fingerprint)).toBe(false);
  expect(confirmResponse(exact + frame('deepseek-flash', 'b'.repeat(32)), flash, fingerprint)).toBe(false);
  expect(confirmResponse(frame('deepseek-flash'), flash, fingerprint)).toBe(false);
  expect(confirmResponse(frame('deepseek-v4-pro', fingerprint), flash, fingerprint)).toBe(false);
});

it('validates paid Pro commands before catalog, image or series access', async () => {
  const { proOptions, dispatchOptions } = await import('../../scripts/swe-pro/options');
  expect(proOptions(['regrade', 'study', 'instance_1', '3'], undefined)).toMatchObject({repetition:'3'});
  expect(proOptions(['check'], undefined).action).toBe('check');
  expect(() => proOptions(['run', 'study'], undefined)).toThrow(/ALLOW_PAID/);
  expect(() => proOptions(['series', 'study'], undefined)).toThrow(/ALLOW_PAID/);
  expect(() => proOptions(['series', 'study', '--limit=1'], '1')).toThrow();
  expect(() => proOptions(['run', 'study', 'instance_1', '1', '--cap-cny=1'], '1')).toThrow();
  expect(() => dispatchOptions(['study', '1'], undefined)).toThrow(/ALLOW_PAID/);
  expect(() => dispatchOptions(['study', '1', '--limit=1'], '1')).toThrow();
  expect(() => dispatchOptions(['study', '1'], '1', '1.5')).toThrow();
  expect(dispatchOptions(['study', '2'], '1', '3')).toEqual({ name:'study', parallel:2, taskParallel:3 });
});
