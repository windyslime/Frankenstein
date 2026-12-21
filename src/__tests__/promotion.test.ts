// @vitest-environment node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { StrategyStore, releaseVersion } from '../../server/strategy';
import { main } from '../../scripts/evaluation/cli';
import { publicPrompt } from '../../scripts/evaluation/cases';
import { grade, type Submission } from '../../scripts/evaluation/grader';
import { fingerprint, openSeal, seal, sha256 } from '../../scripts/evaluation/integrity';
import {
  applyRelease, confirmationStats, decision, disableRelease, nominate, prepareRelease,
  REGRESSION_CHECKS, regressionSource, rollbackRelease, verifyAlignment, verifyRelease,
  type TargetConfig,
} from '../../scripts/evaluation/promotion';
import {
  grid, readFreeze, register, type Condition, type Experiment, type Freeze, type Key,
  type Limits, type Pack, type Pin,
} from '../../scripts/evaluation/registration';
import { cell, collect, importBill } from '../../scripts/evaluation/trials';
import type { StrategyOptions } from '../../src/types/runtime';

const BUDGET: Limits = { budgetCny: 5, timeoutMs: 30000, tokenLimit: 100000 };

let root = '';
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'frank-promotion-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function pin(id: string): Pin {
  return {
    id, model: 'unit-' + id, provider: 'lab', version: 'v1', protocol: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:9/v1', env: 'FRANK_EVAL_KEY_TEST', context: 65536,
    concurrency: 2, prices: [1, 1, 3], vision: false,
  };
}

function makeExperiment(overrides: {
  variants?: Record<string, StrategyOptions>;
  conditions?: Partial<Record<Condition, Limits>>;
  repeats?: number;
} = {}): Experiment {
  const models = [pin('p'), pin('r'), pin('v')];
  return {
    tracks: ['G'],
    variants: overrides.variants ?? { better: { contextItems: 12, recall: 'off' } },
    conditions: overrides.conditions ?? { 'same-cost': { ...BUDGET } },
    repeats: overrides.repeats ?? 1,
    models,
    roles: { primary: models[0].id, rival: models[1].id, reviewer: models[2].id },
    memory: [],
  };
}

function makePack(prefix: string, count: number): Pack {
  const cases = Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i + 1}`,
    domain: 'requirements' as const,
    request: `请把 ${prefix} 第 ${i + 1} 题的结果写入 answer.json，x 字段必须是 1。`,
    initial: {},
    criteria: [{ label: `第 ${i + 1} 题的 x 等于 1`, file: 'answer.json', kind: 'json' as const,
      pointer: '/x', expected: 1 }],
  }));
  const controls = Object.fromEntries(cases.map(c => [c.id, {
    positive: { 'answer.json': '{"x": 1}' },
    negative: { 'answer.json': '{"x": 0}' },
  }]));
  return { cases, controls };
}

function targetFor(e: Experiment): TargetConfig {
  return {
    models: e.models.map(m => ({
      id: m.provider + ':' + m.model, name: m.model, providerId: m.provider, providerName: m.provider,
      modelId: m.model, version: m.version, accentColor: '#477052',
      maxContextTokens: m.context, effectiveContextTokens: m.context, maxConcurrency: m.concurrency,
      benchLatencyMs: 0, benchTokPerSec: 0, tierLabel: 'registered',
      capabilities: { toolCalls: true, streaming: true, reasoning: false, localCli: false,
        promptCache: false, vision: m.vision },
      priceSource: 'manual', inputPricePer1M: m.prices[0], cachedInputPricePer1M: m.prices[1],
      outputPricePer1M: m.prices[2],
    })),
    providers: [...new Map(e.models.map(m => [m.provider, {
      id: m.provider, name: m.provider, protocol: m.protocol, baseUrl: m.baseUrl,
      apiKeyRef: m.env, accentColor: '#477052', status: 'connected' as const,
      cacheProfile: { verifiedDate: '', sessionContinuity: '', responseIdTtl: '',
        cacheType: 'stateless' as const, cacheTtl: '', notes: '' },
    }])).values()],
  };
}

function makeDatabase(target: TargetConfig, name = 'frankenstein.db'): string {
  const dbPath = path.join(root, name);
  const raw = new DatabaseSync(dbPath);
  raw.exec('CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const insert = raw.prepare('INSERT OR REPLACE INTO kv_store(key,value_json,updated_at) VALUES(?,?,?)');
  insert.run('models', JSON.stringify(target.models), new Date().toISOString());
  insert.run('providers', JSON.stringify(target.providers), new Date().toISOString());
  raw.close();
  const init = new DatabaseSync(dbPath);
  new StrategyStore(init);
  init.close();
  return dbPath;
}

async function cli(...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: line => out.push(line), err: line => err.push(line) });
  const text = out.join('\n');
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* help is plain text */ }
  return { code, out: text, err: err.join('\n'), json };
}

interface SeedOptions {
  passes: (key: Key) => boolean;
  select?: (key: Key) => boolean;
  importBills?: boolean;
  billedCny?: number;
  durationMs?: number;
}

// Sealed trial fixtures: every dispatch/attempt/result record is written the
// same way a real run writes it, grades go through the real grader, bills go
// through importBill. Only model traffic is omitted (no network, no paid API).
async function seed(dir: string, f: Freeze, options: SeedOptions) {
  const primary = f.experiment.models.find(m => m.id === f.experiment.roles.primary)!;
  const modelId = primary.provider + ':' + primary.model;
  const reviewerModel = f.experiment.models.find(m=>m.id===f.experiment.roles.reviewer)!;
  const reviewer = reviewerModel.provider+':'+reviewerModel.model;
  const receipts = path.join(dir, 'receipts');
  fs.mkdirSync(receipts, { recursive: true });
  for (const key of grid(f)) {
    if (options.select && !options.select(key)) continue;
    const c = f.cases.find(x => x.id === key.id)!;
    const passed = options.passes(key);
    const submission: Submission = {
      files: { 'answer.json': passed ? '{"x": 1}\n' : '{"x": 0}\n' }, tools: [],
    };
    const graded = await grade(c, submission);
    if (graded.passed !== passed) throw new Error('fixture grade mismatch');
    const start = '2026-01-01T00:00:00.000Z';
    const workspace = 'rev-' + key.id;
    const durationMs = options.durationMs ?? 50;
    const cost = 0.01;
    const metering = {
      usageEvents: 2, tokens: 200, pricedCny: cost*2, identityUnconfirmed: false, costUnknown: false,
      models: [modelId,reviewer], state: passed?'Completed':'PartiallyCompleted', reworks: 0,
    };
    const call = {
      modelId, responseModels: [primary.model], costCny: cost, inputTokens: 70, outputTokens: 30,
      tokens: 100, candidateId:'fixture', operation: 'execute/1/main',
    };
    const attempt = {
      key, start, durationMs, metering, calls: [call,{...call,modelId:reviewer,responseModels:[reviewerModel.model],operation:'blind/fixture'}],
      timedOut: false, final: submission, selected:'fixture', reviewerAccepted:passed,
      flow:{mode:'standard',candidates:[{id:'fixture',wave:1,authors:[modelId],reviewer,reviewed:passed,passed,deferred:false,checked:true}]},
      workspaceRevision: workspace, memoryCount: 0,
    };
    const dirCell = cell(dir, key);
    fs.mkdirSync(dirCell, { recursive: true, mode: 0o700 });
    seal(path.join(dirCell, 'dispatch.json'), { key, start, workspace, prompt: fingerprint(publicPrompt(c)) });
    seal(path.join(dirCell, 'attempt.json'), attempt);
    const result = {
      key, attempt: fingerprint(attempt), first: undefined, final: graded,
      artifactAccepted: graded.passed, metering, durationMs, violations: [] as string[],
      flow:{missing:[],complete:true,delivered:passed,firstPassed:false},
      reviewerAccepted: passed, stop: undefined, error: undefined, bill: undefined,
    };
    seal(path.join(dirCell, 'result.json'), result);
    if (options.importBills !== false) {
      const receipt = path.join(receipts, fingerprint(attempt) + '.txt');
      fs.writeFileSync(receipt, 'synthetic supplier receipt for ' + fingerprint(attempt));
      importBill(dir, fingerprint(attempt), options.billedCny ?? 0.02, receipt);
    }
  }
}

async function stage(label: string, options: {
  count?: number;
  variants?: Record<string, StrategyOptions>;
  conditions?: Partial<Record<Condition, Limits>>;
  repeats?: number;
  passesDiscovery?: (key: Key) => boolean;
  passesHoldout?: (key: Key) => boolean;
  seedHoldout?: boolean;
} = {}) {
  const experiment = makeExperiment(options);
  const target = targetFor(experiment);
  const discovery = path.join(root, label, 'discovery');
  const holdout = path.join(root, label, 'holdout');
  const dFreeze = await register(discovery, experiment, 'discovery',
    makePack(label + '-d', options.count ?? 6));
  await seed(discovery, dFreeze, { passes: options.passesDiscovery ?? (key => key.arm === 'G.better') });
  const nomination = nominate(discovery, true);
  const hFreeze = await register(holdout, experiment, 'holdout',
    makePack(label + '-h', options.count ?? 6), readFreeze(discovery), nomination.hash);
  if (options.seedHoldout !== false)
    await seed(holdout, hFreeze, { passes: options.passesHoldout ?? (key => key.arm === 'G.better') });
  return { experiment, target, discovery, holdout, nomination, holdoutFreeze: hFreeze, discoveryFreeze: dFreeze };
}

const okRunner = (args: string[]) => 'ok ' + args.join(' ');

it('nominates from discovery only and rejects holdouts not pinned to that nomination', async () => {
  const staged = await stage('leak', {
    count: 6,
    variants: { alpha: { contextItems: 12 }, beta: { contextItems: 27 } },
    passesDiscovery: key => key.arm === 'G.alpha',
    passesHoldout: key => key.arm === 'G.beta',
  });
  expect(staged.nomination.chosen.name).toBe('alpha');
  // The holdout winner (beta) must not replace the pre-registered nomination.
  expect(() => decision(staged.discovery, staged.holdout)).toThrow(/not-superior/);
  // A holdout registered against a different nomination hash is rejected.
  const wrong = path.join(root, 'leak', 'holdout-wrong');
  await register(wrong, staged.experiment, 'holdout', makePack('leak-w', 2),
    readFreeze(staged.discovery), 'a'.repeat(64));
  expect(() => decision(staged.discovery, wrong)).toThrow(/提名与独立留出登记不符/);
  expect(() => nominate(wrong)).toThrow(/需要完整/);
  // A holdout experiment must match the pre-registered discovery experiment.
  await expect(register(path.join(root, 'leak', 'holdout-diff'), makeExperiment({ repeats: 2 }),
    'holdout', makePack('leak-diff', 2), readFreeze(staged.discovery), staged.nomination.hash))
    .rejects.toThrow(/留出评测配置与发现集不符/);
  // A holdout seal whose frozen source no longer matches the workspace is rejected.
  const freezeFile = path.join(staged.holdout, 'freeze.json');
  const originalFreeze = fs.readFileSync(freezeFile, 'utf8');
  const parsed = JSON.parse(originalFreeze) as { value: { source: Record<string, string> }; hash: string };
  parsed.value.source['server/strategy.ts'] = '0'.repeat(64);
  parsed.hash = fingerprint(parsed.value);
  fs.writeFileSync(freezeFile, JSON.stringify(parsed));
  expect(() => decision(staged.discovery, staged.holdout)).toThrow(/冻结后代码|变更/);
  fs.writeFileSync(freezeFile, originalFreeze);
  // Editing the sealed nomination is detected.
  const nominationFile = path.join(staged.discovery, 'nomination.json');
  const original = fs.readFileSync(nominationFile, 'utf8');
  fs.writeFileSync(nominationFile, original.replace('"chosen"', '"tampered": true, "chosen"'));
  expect(() => decision(staged.discovery, staged.holdout)).toThrow(/摘要/);
  fs.writeFileSync(nominationFile, original);
}, 60000);

it('requires each condition to clear a Bonferroni-corrected one-sided significance threshold', async () => {
  const limits = { ...BUDGET };
  const staged = await stage('multiplicity', {
    count: 5,
    conditions: { 'same-cost': limits, 'same-time': { ...limits, timeoutMs: 45000 } },
  });
  const results = collect(staged.holdout, staged.holdoutFreeze).results;
  const gate = confirmationStats(staged.holdoutFreeze, results, 'better');
  expect(gate.familySize).toBe(2);
  expect(gate.threshold).toBeCloseTo(0.025, 12);
  expect(gate.tests.map(t => t.pair.oneSidedP)).toEqual([0.03125, 0.03125]);
  expect(gate.failures.map(f => f.reason)).toEqual([
    'multiplicity-adjusted-significance', 'multiplicity-adjusted-significance',
  ]);
  expect(gate.passed).toBe(false);
  // Uncorrected alpha=0.05 would have accepted both conditions; the gate does not.
  expect(() => decision(staged.discovery, staged.holdout))
    .toThrow(/multiplicity-adjusted-significance/);
}, 60000);

it('gates promotion on missing bills, violations, incomplete repeats and sealed tamper', async () => {
  const repeated = makeExperiment({ repeats: 2 });
  const repeatDir = path.join(root, 'repeats', 'discovery');
  const rFreeze = await register(repeatDir, repeated, 'discovery', makePack('repeat-d', 2));
  await seed(repeatDir, rFreeze, {
    select: key => key.repeat === 1, passes: key => key.arm === 'G.better',
  });
  const partial = collect(repeatDir, rFreeze).results;
  expect(partial.length).toBe(4);
  expect(confirmationStats(rFreeze, partial, 'better').passed).toBe(false);
  expect(() => nominate(repeatDir, true)).toThrow(/需要完整/);

  const staged = await stage('gates', { count: 6 });
  const f = staged.holdoutFreeze;
  const results = collect(staged.holdout, f).results;
  expect(confirmationStats(f, results, 'better').passed).toBe(true);
  const withoutBill = results.map((r, i) => i === 0 ? { ...r, bill: undefined } : r);
  expect(confirmationStats(f, withoutBill, 'better').failures[0].reason)
    .toBe('no-regression-or-billing-gate');
  const violated = results.map((r, i) => i === 0 ? { ...r, violations: ['费用超额'] } : r);
  expect(confirmationStats(f, violated, 'better').passed).toBe(false);
  expect(confirmationStats(f, results.slice(1), 'better').passed).toBe(false);
  // A same-cost regression relative to the baseline gates promotion too.
  const variantRow = results.find(r => r.key.arm === 'G.better')!;
  const costlier = results.map(r => r === variantRow
    ? { ...r, bill: { ...r.bill!, billedCny: 0.5 } } : r);
  expect(confirmationStats(f, costlier, 'better').failures[0].reason)
    .toBe('no-regression-or-billing-gate');

  // Sealed result tampering is rejected before the gate.
  const accepted = results.find(r => r.artifactAccepted)!;
  const resultFile = path.join(cell(staged.holdout, accepted.key), 'result.json');
  const original = fs.readFileSync(resultFile, 'utf8');
  fs.writeFileSync(resultFile, original.replace('"artifactAccepted": true', '"artifactAccepted": false'));
  expect(() => decision(staged.discovery, staged.holdout)).toThrow(/摘要/);
  fs.writeFileSync(resultFile, original);

  // Missing bill file fails the real sealed path.
  const first = results[0];
  fs.unlinkSync(path.join(cell(staged.holdout, first.key), 'bill.json'));
  expect(() => decision(staged.discovery, staged.holdout)).toThrow(/需要完整/);
  // Re-importing an over-budget bill turns the trial into a gated violation.
  const receipt = path.join(root, 'late-receipt.txt');
  fs.writeFileSync(receipt, 'late receipt');
  importBill(staged.holdout, first.attempt, 999, receipt);
  expect(() => decision(staged.discovery, staged.holdout)).toThrow(/需要完整/);
  expect(collect(staged.holdout, f).results.find(r => r.key.id === first.key.id)!.violations)
    .toContain('费用超额');
}, 60000);

it('runs regression commands, binds results to code and evidence, and rejects stale or forged records', async () => {
  const staged = await stage('regression', { count: 6 });
  const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const run = (args: string[], env: NodeJS.ProcessEnv) => {
    calls.push({ args: [...args], env });
    return 'ok ' + args.join(' ');
  };
  const verified = verifyRelease(staged.discovery, staged.holdout, {
    run, target: staged.target, at: '2026-01-01T00:00:00.000Z',
  });
  expect(calls.map(c => c.args)).toEqual(REGRESSION_CHECKS.map(args => [...args]));
  expect(calls).toHaveLength(3);
  expect(calls[0].env.FRANKENSTEIN_ALLOW_PAID).toBe('0');
  expect(calls[0].env.FRANKENSTEIN_WORKBENCH_E2E).toBe('1');
  expect(calls[0].env.FRANKENSTEIN_REAL_ELECTRON_PROBE).toBe('1');
  const release = verified.release;
  expect(release.version).toBe(releaseVersion(release));
  expect(release.regression).toBe(verified.regression);
  expect(release.settings).toEqual(staged.experiment.variants!.better);
  expect(release.models).toEqual(staged.experiment.models
    .filter(m => m.id !== staged.experiment.roles.reference)
    .map(m => [m.provider, m.model, m.version].join('/')).sort());
  expect(release.source).toBe(fingerprint(readFreeze(staged.discovery).source));
  expect(release.discovery).toBe(staged.nomination.discovery);
  expect(verified.tests[0].pair.oneSidedP).toBeCloseTo(1 / 64, 12);
  expect(verified.threshold).toBe(0.05);
  const recordFile = path.join(staged.holdout, 'regression-' + verified.regression + '.json');
  const record = openSeal<{ code: string; decision: string }>(recordFile);
  expect(record.code).toBe(regressionSource());
  expect(record.decision).toBe(verified.decision);
  expect(prepareRelease(staged.discovery, staged.holdout, verified.regression, staged.target).release)
    .toEqual(release);
  expect(() => prepareRelease(staged.discovery, staged.holdout, 'b'.repeat(64), staged.target))
    .toThrow(/缺少回归/);

  // A failing command aborts the regression and seals nothing new.
  const before = fs.readdirSync(staged.holdout).filter(n => n.startsWith('regression-')).length;
  expect(() => verifyRelease(staged.discovery, staged.holdout, {
    target: staged.target, at: '2026-01-01T00:00:01.000Z',
    run: args => { if (args.includes('build')) throw new Error('build exploded'); return 'ok'; },
  })).toThrow(/回归检查失败.*build/);
  expect(fs.readdirSync(staged.holdout).filter(n => n.startsWith('regression-')).length).toBe(before);

  // Editing the sealed record is rejected.
  const originalRecord = fs.readFileSync(recordFile, 'utf8');
  fs.writeFileSync(recordFile, originalRecord.replace('"format": 1', '"format": 2'));
  expect(() => prepareRelease(staged.discovery, staged.holdout, verified.regression, staged.target))
    .toThrow(/摘要/);
  fs.writeFileSync(recordFile, originalRecord);

  // A regression run that races a still-valid evidence change is rejected.
  let mutated = false;
  expect(() => verifyRelease(staged.discovery, staged.holdout, {
    target: staged.target, at: '2026-01-01T00:00:02.000Z',
    run: args => {
      if (!mutated) {
        mutated = true;
        for (const r of collect(staged.holdout, staged.holdoutFreeze).results) {
          const file = path.join(cell(staged.holdout, r.key), 'bill.json');
          const bill = openSeal<{ key: Key; attempt: string; billedCny: number; receipt: string }>(file);
          fs.unlinkSync(file);
          seal(file, { ...bill, billedCny: 0.022 });
        }
      }
      return 'ok ' + args.join(' ');
    },
  })).toThrow(/回归过程中/);
  expect(mutated).toBe(true);
  expect(() => decision(staged.discovery, staged.holdout)).not.toThrow();
  expect(() => prepareRelease(staged.discovery, staged.holdout, verified.regression, staged.target))
    .toThrow(/当前留出决定不一致/);

  // A valid seal for the same decision but a different code digest is rejected.
  const current = decision(staged.discovery, staged.holdout);
  const logs = REGRESSION_CHECKS.map(args => ({
    args: [...args], output: sha256('forged'), summary: 'forged',
  }));
  const forged = {
    format: 1, at: '2026-01-01T00:00:00.000Z', code: '0'.repeat(64),
    decision: fingerprint(current), logs,
  };
  const forgedHash = fingerprint(forged);
  seal(path.join(staged.holdout, 'regression-' + forgedHash + '.json'), forged);
  expect(() => prepareRelease(staged.discovery, staged.holdout, forgedHash, staged.target))
    .toThrow(/当前代码不一致/);
}, 60000);

it('prepares and applies a release only for the aligned target, explicit approval and current prior', async () => {
  const experiment = makeExperiment();
  const target = targetFor(experiment);
  const base = path.join(root, 'apply');
  const discovery = path.join(base, 'discovery');
  const holdout = path.join(base, 'holdout');
  const project = path.join(root, 'project');
  fs.mkdirSync(base, { recursive: true });
  fs.mkdirSync(project, { recursive: true });
  const experimentFile = path.join(base, 'experiment.json');
  const discPackFile = path.join(base, 'discovery-pack.json');
  const holdPackFile = path.join(base, 'holdout-pack.json');
  fs.writeFileSync(experimentFile, JSON.stringify(experiment));
  fs.writeFileSync(discPackFile, JSON.stringify(makePack('apply-d', 6)));
  fs.writeFileSync(holdPackFile, JSON.stringify(makePack('apply-h', 6)));

  const reg = await cli('register', '--split', 'discovery', '--dir', discovery,
    '--experiment', experimentFile, '--pack', discPackFile);
  expect(reg.code, reg.err).toBe(0);
  await seed(discovery, readFreeze(discovery), { passes: key => key.arm === 'G.better' });
  const nom = await cli('nominate', '--dir', discovery, '--create');
  expect(nom.code, nom.err).toBe(0);
  expect(nom.json.chosen.name).toBe('better');
  const hold = await cli('register', '--split', 'holdout', '--dir', holdout,
    '--experiment', experimentFile, '--pack', holdPackFile,
    '--prior', discovery, '--nomination', nom.json.hash);
  expect(hold.code, hold.err).toBe(0);
  const hFreeze = readFreeze(holdout);
  await seed(holdout, hFreeze, { passes: key => key.arm === 'G.better' });
  const reportRun = await cli('report', '--dir', holdout);
  expect(reportRun.code, reportRun.err).toBe(0);
  expect(reportRun.json.observed).toBe(12);

  const verified = verifyRelease(discovery, holdout, {
    target, run: okRunner, at: '2026-01-01T00:00:00.000Z',
  });
  const release = verified.release;
  const dbPath = makeDatabase(target);
  const releaseFile = path.join(base, 'release.json');
  const prepared = await cli('prepare-release', '--discovery', discovery, '--holdout', holdout,
    '--regression', verified.regression, '--db', dbPath, '--out', releaseFile);
  expect(prepared.code, prepared.err).toBe(0);
  expect(prepared.json.release).toEqual(release);
  expect(JSON.parse(fs.readFileSync(releaseFile, 'utf8'))).toEqual(release);

  // Target alignment: context, price and provider URL are all checked.
  const badContext: TargetConfig = {
    ...target,
    models: target.models.map(m => m.id === 'lab:unit-p' ? { ...m, effectiveContextTokens: m.effectiveContextTokens + 1 } : m),
  };
  expect(() => verifyAlignment(hFreeze, badContext)).toThrow(/模型配置/);
  expect(() => prepareRelease(discovery, holdout, verified.regression, badContext)).toThrow(/模型配置/);
  expect(() => verifyAlignment(hFreeze, {
    ...target,
    models: target.models.map(m => m.id === 'lab:unit-p'
      ? { ...m, outputPricePer1M: (m.outputPricePer1M ?? 0) + 1 } : m),
  })).toThrow(/模型配置/);
  expect(() => verifyAlignment(hFreeze, {
    ...target, providers: target.providers.map(p => ({ ...p, baseUrl: p.baseUrl + '/other' })),
  })).toThrow(/提供方/);
  const badDb = makeDatabase(badContext, 'bad-frankenstein.db');
  const misaligned = await cli('apply', '--release', releaseFile, '--discovery', discovery,
    '--holdout', holdout, '--db', badDb, '--project', project,
    '--prior', 'none', '--approve', release.version);
  expect(misaligned.code).toBe(1);
  expect(misaligned.err).toMatch(/模型配置/);

  // Tampered release: recomputing the version still fails evidence comparison;
  // leaving the old version also fails its own digest.
  const tampered = { ...release, settings: { ...release.settings, contextItems: 13 } };
  tampered.version = releaseVersion(tampered);
  const tamperedFile = path.join(base, 'tampered.json');
  fs.writeFileSync(tamperedFile, JSON.stringify(tampered));
  const tamperedApply = await cli('apply', '--release', tamperedFile, '--discovery', discovery,
    '--holdout', holdout, '--db', dbPath, '--project', project,
    '--prior', 'none', '--approve', tampered.version);
  expect(tamperedApply.code).toBe(1);
  expect(tamperedApply.err).toMatch(/发布文件与当前验证证据/);
  expect(() => applyRelease({
    dbPath, project, discovery, holdout, prior: null, approve: release.version,
    release: { ...release, settings: { ...release.settings, contextItems: 13 } },
  })).toThrow(/摘要/);

  // Explicit approval and CAS on the prior version are required.
  const noApprove = await cli('apply', '--release', releaseFile, '--discovery', discovery,
    '--holdout', holdout, '--db', dbPath, '--project', project, '--prior', 'none');
  expect(noApprove.code).toBe(1);
  expect(noApprove.err).toMatch(/缺少 --approve/);
  const wrongApprove = await cli('apply', '--release', releaseFile, '--discovery', discovery,
    '--holdout', holdout, '--db', dbPath, '--project', project,
    '--prior', 'none', '--approve', 'b'.repeat(64));
  expect(wrongApprove.code).toBe(1);
  expect(wrongApprove.err).toMatch(/明确核准/);
  const wrongPrior = await cli('apply', '--release', releaseFile, '--discovery', discovery,
    '--holdout', holdout, '--db', dbPath, '--project', project,
    '--prior', 'c'.repeat(64), '--approve', release.version);
  expect(wrongPrior.code).toBe(1);
  expect(wrongPrior.err).toMatch(/项目策略已变化/);

  const applied = await cli('apply', '--release', releaseFile, '--discovery', discovery,
    '--holdout', holdout, '--db', dbPath, '--project', project,
    '--prior', 'none', '--approve', release.version);
  expect(applied.code, applied.err).toBe(0);
  expect(applied.json.current.version).toBe(release.version);
  expect(applied.json.history).toHaveLength(1);
  expect(applied.json.audit[0]).toMatchObject({
    action: 'install', prior: null, approved: release.version, version: release.version,
  });
  const status = await cli('status', '--db', dbPath, '--project', project);
  expect(status.code, status.err).toBe(0);
  expect(status.json.current.version).toBe(release.version);
  const repeat = await cli('apply', '--release', releaseFile, '--discovery', discovery,
    '--holdout', holdout, '--db', dbPath, '--project', project,
    '--prior', 'none', '--approve', release.version);
  expect(repeat.code).toBe(1);
  expect(repeat.err).toMatch(/项目策略已变化/);
}, 90000);

it('rolls back and disables a release reversibly with an audit trail and CAS checks', async () => {
  const a = await stage('roll-a', { count: 6 });
  const b = await stage('roll-b', { count: 6, variants: { better: { contextItems: 27, recall: 'off' } } });
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const dbPath = makeDatabase(a.target);
  const va = verifyRelease(a.discovery, a.holdout, { run: okRunner, target: a.target, at: '2026-01-01T00:00:00.000Z' });
  const vb = verifyRelease(b.discovery, b.holdout, { run: okRunner, target: b.target, at: '2026-01-01T00:00:00.000Z' });
  const releaseA = va.release;
  const releaseB = vb.release;
  expect(releaseA.version).not.toBe(releaseB.version);
  applyRelease({ dbPath, project, discovery: a.discovery, holdout: a.holdout,
    release: releaseA, prior: null, approve: releaseA.version });
  const afterB = applyRelease({ dbPath, project, discovery: b.discovery, holdout: b.holdout,
    release: releaseB, prior: releaseA.version, approve: releaseB.version });
  expect(afterB.current!.version).toBe(releaseB.version);

  expect(() => rollbackRelease(dbPath, project, releaseA.version, null, releaseA.version))
    .toThrow(/已变化/);
  expect(() => rollbackRelease(dbPath, project, 'f'.repeat(64), releaseB.version, 'f'.repeat(64)))
    .toThrow(/没有可回滚/);
  expect(() => rollbackRelease(dbPath, project, releaseA.version, releaseB.version, releaseB.version))
    .toThrow(/核准/);

  const rolled = await cli('rollback', '--db', dbPath, '--project', project,
    '--to', releaseA.version, '--prior', releaseB.version, '--approve', releaseA.version);
  expect(rolled.code, rolled.err).toBe(0);
  expect(rolled.json.current.version).toBe(releaseA.version);
  expect(rolled.json.audit[0]).toMatchObject({
    action: 'rollback', prior: releaseB.version, approved: releaseA.version, version: releaseA.version,
  });
  expect(rolled.json.history).toHaveLength(3);

  expect(() => disableRelease(dbPath, project, releaseA.version, releaseA.version)).toThrow(/核准/);
  expect(() => disableRelease(dbPath, project, releaseB.version, 'disabled')).toThrow(/已变化/);
  const disabled = await cli('disable', '--db', dbPath, '--project', project,
    '--prior', releaseA.version, '--approve', 'disabled');
  expect(disabled.code, disabled.err).toBe(0);
  expect(disabled.json.current).toBeNull();
  expect(disabled.json.history[0].version).toBeNull();
  expect(disabled.json.audit[0]).toMatchObject({
    action: 'disable', prior: releaseA.version, approved: 'disabled', version: null,
  });
  expect(() => disableRelease(dbPath, project, null, 'disabled')).toThrow(/没有核准|重复/);

  // Disabling stays reversible, but only through the same CAS and approval.
  expect(() => rollbackRelease(dbPath, project, releaseA.version, releaseA.version, releaseA.version))
    .toThrow(/已变化/);
  const restored = await cli('rollback', '--db', dbPath, '--project', project,
    '--to', releaseA.version, '--prior', 'none', '--approve', releaseA.version);
  expect(restored.code, restored.err).toBe(0);
  expect(restored.json.current.version).toBe(releaseA.version);
  expect(restored.json.audit[0]).toMatchObject({
    action: 'rollback', prior: null, approved: releaseA.version, version: releaseA.version,
  });

  const status = await cli('status', '--db', dbPath, '--project', project);
  expect(status.code, status.err).toBe(0);
  expect(status.json.current.version).toBe(releaseA.version);
  expect(status.json.audit[0].action).toBe('rollback');
  expect(status.json.history).toHaveLength(5);
}, 120000);

it('never dispatches without explicit run authorization and validates profile, count and cap', async () => {
  const experiment = makeExperiment();
  const dir = path.join(root, 'run', 'discovery');
  const freeze = await register(dir, experiment, 'discovery', makePack('run-d', 2));
  const profile = fingerprint(freeze);
  const plain = await cli('run', '--dir', dir);
  expect(plain.code, plain.err).toBe(0);
  expect(plain.json).toMatchObject({ dispatched: 0, authorized: false, pendingAfter: 4 });

  const partial = await cli('run', '--dir', dir, '--profile', profile, '--count', '1', '--cap-cny', '1');
  expect(partial.code).toBe(1);
  expect(partial.err).toMatch(/authorize/);
  const missingCap = await cli('run', '--dir', dir, '--authorize', '--profile', profile, '--count', '1');
  expect(missingCap.code).toBe(1);
  expect(missingCap.err).toMatch(/cap-cny/);
  const wrongProfile = await cli('run', '--dir', dir, '--authorize', '--profile', 'a'.repeat(64),
    '--count', '1', '--cap-cny', '1');
  expect(wrongProfile.code).toBe(1);
  expect(wrongProfile.err).toMatch(/须明确核准/);
  const retired = await cli('run', '--dir', dir, '--authorize', '--profile', profile,
    '--count', '1', '--cap-cny', '1');
  expect(retired.code).toBe(1);
  expect(retired.err).toMatch(/旧版派发已停用/);

  expect(collect(dir, freeze).results).toEqual([]);
  expect(collect(dir, freeze).pending.every(p => p.stage === 'unstarted')).toBe(true);

  const packFile = path.join(root, 'run', 'pack.json');
  fs.writeFileSync(packFile, JSON.stringify(makePack('controls', 2)));
  const controls = await cli('controls', '--pack', packFile);
  expect(controls.code, controls.err).toBe(0);
  expect(controls.json).toMatchObject({ type: 'grader-controls', modelTrials: 0 });
  expect(controls.json.results).toHaveLength(2);
}, 60000);

it('exports a blind ballot and records votes through the CLI without exposing arm labels', async () => {
  const staged = await stage('blind', { count: 2 });
  const exported = await cli('blind', '--dir', staged.holdout, '--condition', 'same-cost',
    '--arm', 'G.better', '--other', 'G');
  expect(exported.code, exported.err).toBe(0);
  expect(exported.json).toMatchObject({ eligible: 2, total: 2 });
  const raw = fs.readFileSync(exported.json.packet, 'utf8');
  expect(raw).not.toMatch(/G\.better|"arm"|unit-p|artifactAccepted/);
  const body = JSON.parse(raw) as { ballot: string; votes: { code: string; pick: string }[] };
  body.votes = body.votes.map(v => ({ ...v, pick: 'left' }));
  const input = path.join(root, 'ballot-input.json');
  fs.writeFileSync(input, JSON.stringify(body));
  const recorded = await cli('votes', '--dir', staged.holdout, '--condition', 'same-cost',
    '--arm', 'G.better', '--other', 'G', '--input', input);
  expect(recorded.code, recorded.err).toBe(0);
  expect(recorded.json.recorded).toBe(2);
  const summary = await cli('report', '--dir', staged.holdout);
  expect(summary.code, summary.err).toBe(0);
  expect(summary.json.blind[0]).toMatchObject({ votes: 2, eligible: 2 });
}, 60000);

it('imports bills through the CLI and rejects duplicate receipts or re-imports', async () => {
  const dir = path.join(root, 'bills', 'discovery');
  const freeze = await register(dir, makeExperiment(), 'discovery', makePack('bills-d', 1));
  await seed(dir, freeze, { passes: key => key.arm === 'G.better', importBills: false });
  const attempts = collect(dir, freeze).results.map(r => r.attempt);
  expect(attempts).toHaveLength(2);
  const receipt0 = path.join(root, 'receipt-0.txt');
  const receipt1 = path.join(root, 'receipt-1.txt');
  fs.writeFileSync(receipt0, 'receipt zero');
  fs.writeFileSync(receipt1, 'receipt one');
  const first = await cli('import-bill', '--dir', dir, '--attempt', attempts[0],
    '--billed-cny', '0.02', '--receipt', receipt0);
  expect(first.code, first.err).toBe(0);
  expect(first.json).toMatchObject({ attempt: attempts[0], billedCny: 0.02 });
  const again = await cli('import-bill', '--dir', dir, '--attempt', attempts[0],
    '--billed-cny', '0.02', '--receipt', receipt1);
  expect(again.code).toBe(1);
  const reused = await cli('import-bill', '--dir', dir, '--attempt', attempts[1],
    '--billed-cny', '0.02', '--receipt', receipt0);
  expect(reused.code).toBe(1);
  expect(reused.err).toMatch(/凭据|重复/);
  const second = await cli('import-bill', '--dir', dir, '--attempt', attempts[1],
    '--billed-cny', '0.02', '--receipt', receipt1);
  expect(second.code, second.err).toBe(0);
  expect(collect(dir, freeze).results.every(r => r.bill?.billedCny === 0.02)).toBe(true);
}, 60000);
