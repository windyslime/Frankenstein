// Offline promotion gate for declarative strategy releases.
//
// The staged protocol is:
//   discovery freeze -> paid discovery series -> bills -> nomination
//   -> holdout freeze pinned to that nomination -> paid holdout series -> bills
//   -> one-sided evidence check (one-sided alpha, Bonferroni across conditions)
//   -> full regression run bound to code + decision digests -> regression seal
//   -> prepare release (also checks target config alignment)
//   -> explicit approval + compare-and-swap install, rollback or disable.
//
// Nothing in this module makes a model call. Only `runSeries` in trials.ts can
// dispatch, and it requires an explicit profile/count/cap authorization.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { parseStrategy, releaseVersion, StrategyStore, type Release } from '../../server/strategy';
import { modelVersion } from '../../server/learning';
import type { ModelConfig, ProviderConfig } from '../../src/types/domain';
import { fingerprint, openSeal, seal, sha256, sources } from './integrity';
import { checkDisjoint, readFreeze, versions, type Condition, type Freeze } from './registration';
import { collect, type Result } from './trials';
import { metrics, paired } from './report';

export interface Comparison {
  condition: Condition;
  pair: ReturnType<typeof paired>;
  noRegression: boolean;
  primaryGain: number;
  successGain: number;
  deltaMs: number;
  deltaCost: number | null;
}

// One comparison per pre-registered condition. "No regression" deliberately
// requires complete, billed, violation-free paired cells: missing bills or
// missing repeats can never be read as an improvement.
export function comparisons(f: Freeze, results: Result[], arm: string): Comparison[] {
  return (Object.keys(f.experiment.conditions) as Condition[]).map(condition => {
    const rows = results.filter(r => r.key.condition === condition);
    const base = metrics(f, rows.filter(r => r.key.arm === 'G'));
    const changed = metrics(f, rows.filter(r => r.key.arm === arm));
    const pair = paired(f, rows, arm, 'G');
    const sameCost = condition !== 'same-cost' ||
      (changed.billedCny !== null && base.billedCny !== null && changed.billedCny <= base.billedCny + 1e-8);
    const sameTime = condition !== 'same-time' || changed.totalMs <= base.totalMs;
    const noRegression = pair.valid && pair.billed && base.complete && changed.complete &&
      changed.passed >= base.passed &&
      changed.requirements.covered >= base.requirements.covered &&
      changed.detection.missed + changed.detection.unansweredPositive <=
        base.detection.missed + base.detection.unansweredPositive &&
      changed.detection.falsePositives <= base.detection.falsePositives &&
      changed.detection.unanswered <= base.detection.unanswered &&
      changed.domains.every((d, i) => d.passed >= base.domains[i].passed) &&
      sameCost && sameTime;
    return {
      condition, pair, noRegression,
      primaryGain: pair.armOnly - pair.baselineOnly,
      successGain: changed.passed - base.passed,
      deltaMs: changed.totalMs - base.totalMs,
      deltaCost: pair.billed ? changed.billedCny! - base.billedCny! : null,
    };
  });
}

function sealedResults(f: Freeze, results: Result[]) {
  return fingerprint({ profile: fingerprint(f), results });
}

function data(root: string, split: Freeze['split']) {
  const f = readFreeze(root, true);
  if (f.split !== split || f.comparisonOnly || !f.experiment.variants)
    throw new Error('需要完整、已对账、无越限的独立策略试验');
  const { results, pending } = collect(root, f);
  if (pending.length || results.some(r => !r.bill || !r.flow.complete || r.violations.length || r.error))
    throw new Error('需要完整、已对账、无越限的独立策略试验');
  return { f, results, hash: sealedResults(f, results) };
}

// Discovery may nominate one variant. No holdout observation participates in
// that choice. A tie is resolved deterministically by the frozen name.
export function recommend(f: Freeze, results: Result[]) {
  const options = Object.keys(f.experiment.variants ?? {}).map(name => {
    const tests = comparisons(f, results, 'G.' + name);
    return { name, tests, gain: tests.reduce((n, t) => n + t.primaryGain, 0) };
  });
  return options.filter(o => o.gain > 0 && o.tests.every(c => c.noRegression && c.primaryGain >= 0))
    .sort((a, b) => b.gain - a.gain || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))[0];
}

export function nominate(root: string, create = false) {
  const { f, results, hash } = data(root, 'discovery');
  const chosen = recommend(f, results);
  if (!chosen) throw new Error('发现集没有满足门槛的策略，保留原配置');
  const record = { discovery: hash, chosen };
  const file = path.join(root, 'nomination.json');
  if (!fs.existsSync(file)) {
    if (!create) throw new Error('尚未创建提名记录，请显式运行 nominate --create');
    seal(file, record);
  }
  if (fingerprint(openSeal(file)) !== fingerprint(record)) throw new Error('发现集、提名或账单已变化');
  return { ...record, hash: fingerprint(record) };
}

export const CONFIRMATION_ALPHA = 0.05;

export interface ConfirmationFailure {
  condition: Condition;
  reason: 'no-regression-or-billing-gate' | 'not-superior' | 'not-significant' | 'multiplicity-adjusted-significance';
  oneSidedP: number | null;
  threshold: number;
}

export interface ConfirmationGate {
  tests: Comparison[];
  familySize: number;
  alpha: number;
  threshold: number;
  failures: ConfirmationFailure[];
  passed: boolean;
}

// One-sided paired McNemar p-values are corrected for the number of
// pre-registered conditions (Bonferroni: alpha / familySize). The holdout is
// only allowed to confirm the single nominated variant; selection happened
// on the independent discovery series, so that family is not re-tested here.
export function confirmationStats(f: Freeze, results: Result[], name: string): ConfirmationGate {
  const tests = comparisons(f, results, 'G.' + name);
  const threshold = CONFIRMATION_ALPHA / Math.max(1, tests.length);
  const failures: ConfirmationFailure[] = [];
  for (const t of tests) {
    let reason: ConfirmationFailure['reason'] | null = null;
    if (!t.noRegression) reason = 'no-regression-or-billing-gate';
    else if (!(t.primaryGain > 0)) reason = 'not-superior';
    else if (t.pair.oneSidedP === null) reason = 'not-significant';
    else if (t.pair.oneSidedP > threshold) reason = 'multiplicity-adjusted-significance';
    if (reason) failures.push({ condition: t.condition, reason, oneSidedP: t.pair.oneSidedP, threshold });
  }
  return {
    tests, familySize: tests.length, alpha: CONFIRMATION_ALPHA, threshold, failures,
    passed: tests.length > 0 && failures.length === 0,
  };
}

export function confirmed(f: Freeze, results: Result[], name: string) {
  const gate = confirmationStats(f, results, name);
  if (!gate.passed)
    throw new Error('独立留出结果未满足发布门槛：' + gate.failures.map(x => x.condition + '/' + x.reason).join('，'));
  return gate.tests;
}

// `decision` re-reads every sealed input. It rejects a holdout that is not
// pinned to the discovery freeze, the current nomination and the same
// experiment/source/environment before looking at any holdout result.
export function decision(discovery: string, holdout: string) {
  const prior = readFreeze(discovery, true);
  if (prior.split !== 'discovery') throw new Error('发现集登记无效');
  const nomination = nominate(discovery);
  const f = readFreeze(holdout, true);
  if (f.split !== 'holdout' || f.parent !== fingerprint(prior) || f.nomination !== nomination.hash ||
      fingerprint(f.experiment) !== fingerprint(prior.experiment) ||
      fingerprint(f.source) !== fingerprint(prior.source) ||
      fingerprint(f.environment) !== fingerprint(prior.environment) ||
      fingerprint(f.memory) !== fingerprint(prior.memory) || f.permissions !== prior.permissions)
    throw new Error('提名与独立留出登记不符');
  checkDisjoint(f.cases, prior.cases);
  const { results, pending } = collect(holdout, f);
  if (pending.length || results.some(r => !r.bill || r.violations.length || r.error))
    throw new Error('需要完整、已对账、无越限的独立策略试验');
  const name = nomination.chosen.name;
  const variants = f.experiment.variants;
  if (!variants || !Object.hasOwn(variants, name)) throw new Error('提名策略不在留出实验登记中');
  const gate = confirmationStats(f, results, name);
  if (!gate.passed)
    throw new Error('独立留出结果未满足发布门槛：' + gate.failures.map(x => x.condition + '/' + x.reason).join('，'));
  return {
    summary: {
      settings: variants[name], models: versions(f.experiment),
      discovery: nomination.discovery, holdout: sealedResults(f, results), source: fingerprint(f.source),
    },
    tests: gate.tests, familySize: gate.familySize, alpha: gate.alpha, threshold: gate.threshold,
    variant: name, nomination: nomination.hash, parent: f.parent,
  };
}

export interface TargetConfig {
  models: ModelConfig[];
  providers: ProviderConfig[];
}

// The target project's live model/provider configuration must be exactly the
// configuration the holdout actually measured. Reference-only pins are not
// installed at runtime and therefore not compared.
export function verifyAlignment(f: Freeze, target: TargetConfig) {
  if (!target || !Array.isArray(target.models) || !Array.isArray(target.providers))
    throw new Error('目标项目缺少模型或提供方配置');
  for (const pin of f.experiment.models) {
    if (pin.id === f.experiment.roles.reference) continue;
    const expected = [pin.provider, pin.model, pin.version].join('/');
    const matches = target.models.filter(m => modelVersion(m) === expected);
    if (matches.length === 0) throw new Error('目标项目模型配置与验证环境不同：缺少 ' + expected);
    if (matches.length > 1) throw new Error('目标项目模型配置存在重复版本：' + expected);
    const model = matches[0];
    const provider = target.providers.find(p => p.id === pin.provider);
    if (!provider || provider.baseUrl !== pin.baseUrl || provider.protocol !== pin.protocol)
      throw new Error('目标项目提供方与验证环境不同：' + pin.provider);
    if (model.providerId !== pin.provider || model.modelId !== pin.model || model.version !== pin.version ||
        model.effectiveContextTokens !== pin.context || model.maxConcurrency !== pin.concurrency ||
        !!model.capabilities.vision !== pin.vision || !model.capabilities.toolCalls || !model.capabilities.streaming ||
        fingerprint([model.inputPricePer1M, model.cachedInputPricePer1M, model.outputPricePer1M]) !== fingerprint(pin.prices))
      throw new Error('目标项目模型配置与验证环境不同：' + expected);
  }
}

function targetFromDb(db: DatabaseSync): TargetConfig {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='kv_store'").get())
    throw new Error('目标数据库缺少 kv_store 配置表');
  const read = (key: string) => {
    const row = db.prepare('SELECT value_json FROM kv_store WHERE key=?').get(key);
    if (!row) throw new Error('目标项目缺少 ' + key + ' 配置');
    try { return JSON.parse(String(row.value_json)); }
    catch { throw new Error('目标项目 ' + key + ' 配置损坏'); }
  };
  const models = read('models');
  const providers = read('providers');
  if (!Array.isArray(models) || !Array.isArray(providers)) throw new Error('目标项目模型或提供方配置格式无效');
  return { models: models as ModelConfig[], providers: providers as ProviderConfig[] };
}

export function readTargetConfig(dbPath: string): TargetConfig {
  if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) throw new Error('请指定已存在的数据库');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='kv_store'").get())
      throw new Error('目标数据库缺少 kv_store 配置表');
    return targetFromDb(db);
  } finally { db.close(); }
}

export const regressionSource = () => fingerprint(sources(['src', 'scripts/qa', 'vite.config.ts']));

export const REGRESSION_CHECKS: readonly (readonly string[])[] = [
  ['exec', 'tsc', '--noEmit'],
  ['build'],
  ['exec', 'vitest', 'run', '--testTimeout=90000'],
];

// Explicit boundary for the regression commands. Production uses the real
// pnpm commands below; tests may inject a runner to exercise success/failure
// handling without paying for a full repository regression run.
export type RegressionRunner = (args: string[], env: NodeJS.ProcessEnv) => string;

export interface RegressionLog { args: string[]; output: string; summary: string }
export interface RegressionRecord { format: 1; at: string; code: string; decision: string; logs: RegressionLog[] }

const regressionEnv = () => ({
  ...process.env,
  FRANKENSTEIN_ALLOW_PAID: '0',
  FRANKENSTEIN_WORKBENCH_E2E: '1',
  FRANKENSTEIN_REAL_ELECTRON_PROBE: '1',
});

const defaultRegressionRunner: RegressionRunner = (args, env) => {
  const run = spawnSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', args, {
    encoding: 'utf8', env, timeout: 20 * 60 * 1000, maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (run.error) throw run.error;
  if (run.status !== 0)
    throw new Error((run.stderr || run.stdout || ('退出码 ' + String(run.status))).trim().slice(-2000));
  return String(run.stdout ?? '') + (run.stderr ? '\n[stderr]\n' + run.stderr : '');
};

function readRegression(holdout: string, hash: string, decisionHash: string): RegressionRecord {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('无效回归摘要');
  const file = path.join(holdout, 'regression-' + hash + '.json');
  if (!fs.existsSync(file)) throw new Error('缺少回归检查记录 ' + path.basename(file));
  const record = openSeal<RegressionRecord>(file);
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      Object.keys(record).sort().join(',') !== 'at,code,decision,format,logs' ||
      record.format !== 1 || typeof record.at !== 'string' || !record.at ||
      !/^[a-f0-9]{64}$/.test(record.code) || !/^[a-f0-9]{64}$/.test(record.decision) ||
      !Array.isArray(record.logs) || record.logs.length !== REGRESSION_CHECKS.length)
    throw new Error('回归检查记录格式无效');
  for (const [i, log] of record.logs.entries()) {
    if (!log || typeof log !== 'object' || Array.isArray(log) ||
        Object.keys(log).sort().join(',') !== 'args,output,summary' ||
        !Array.isArray(log.args) || log.args.length !== REGRESSION_CHECKS[i].length ||
        log.args.some((a, j) => a !== REGRESSION_CHECKS[i][j]) ||
        typeof log.output !== 'string' || !/^[a-f0-9]{64}$/.test(log.output) ||
        typeof log.summary !== 'string' || log.summary.length > 4000)
      throw new Error('回归检查记录无效');
  }
  if (fingerprint(record) !== hash) throw new Error('回归记录摘要不匹配');
  if (record.decision !== decisionHash)
    throw new Error('回归记录与当前留出决定不一致，请重新运行 verify-release');
  if (record.code !== regressionSource())
    throw new Error('回归记录与当前代码不一致，请重新运行 verify-release');
  return record;
}

export interface VerifyOptions {
  target: TargetConfig;
  run?: RegressionRunner;
  at?: string;
}

export function verifyRelease(discovery: string, holdout: string, options: VerifyOptions) {
  const input = decision(discovery, holdout);
  const decisionHash = fingerprint(input);
  verifyAlignment(readFreeze(discovery, true), options.target);
  const code = regressionSource();
  const run = options.run ?? defaultRegressionRunner;
  const env = regressionEnv();
  const logs: RegressionLog[] = [];
  for (const expected of REGRESSION_CHECKS) {
    const args = [...expected];
    let output: string;
    try { output = run(args, env); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error('回归检查失败（' + args.join(' ') + '）：' + message);
    }
    if (typeof output !== 'string') throw new Error('回归检查没有返回文本输出：' + args.join(' '));
    logs.push({
      args, output: sha256(output),
      summary: output.trim().split('\n').slice(-6).join('\n').slice(0, 4000),
    });
  }
  if (code !== regressionSource() || decisionHash !== fingerprint(decision(discovery, holdout)))
    throw new Error('回归过程中代码或实验记录发生变化');
  const record: RegressionRecord = {
    format: 1, at: options.at ?? new Date().toISOString(), code, decision: decisionHash, logs,
  };
  const hash = fingerprint(record);
  const file = path.join(holdout, 'regression-' + hash + '.json');
  if (fs.existsSync(file)) {
    if (fingerprint(openSeal(file)) !== hash) throw new Error('回归记录已存在且不一致');
  } else seal(file, record);
  const prepared = prepareRelease(discovery, holdout, hash, options.target);
  return { ...prepared, code, logs };
}

// A release is created only from the sealed decision, a regression record
// sealed for that exact decision and the current code digest, and (when
// supplied, as the operator CLI always does) an aligned target config.
export function prepareRelease(discovery: string, holdout: string, hash: string, target: TargetConfig) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('无效回归摘要');
  const input = decision(discovery, holdout);
  const decisionHash = fingerprint(input);
  readRegression(holdout, hash, decisionHash);
  const f = readFreeze(discovery, true);
  verifyAlignment(f, target);
  const details = { ...input.summary, regression: hash };
  const release: Release = { ...details, version: releaseVersion(details) };
  parseStrategy(release.settings, release.models);
  return {
    release, tests: input.tests, threshold: input.threshold, familySize: input.familySize,
    decision: decisionHash, variant: input.variant, regression: hash, nomination: input.nomination,
  };
}

export interface StrategyChange {
  prior: string | null;
  approve: string;
  action: string | Release | null;
  f?: Freeze;
  target?: TargetConfig;
}

// Use the existing database explicitly requested by the operator. Avoid
// constructing the normal daemon, which would also migrate unrelated tasks.
export function strategyCommand(dbPath: string, project: string, change?: StrategyChange) {
  if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) throw new Error('请指定已存在的数据库');
  if (!fs.existsSync(project) || !fs.statSync(project).isDirectory()) throw new Error('请指定已存在的项目目录');
  const db = new DatabaseSync(dbPath, { readOnly: !change });
  try {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='strategy_history'").get())
      throw new Error('请先完成本地引擎升级（缺少 strategy_history 表）');
    const store = new StrategyStore(db);
    if (change) {
      const action = change.action;
      if (change.f) {
        const liveTarget = targetFromDb(db);
        verifyAlignment(change.f, liveTarget);
        if (change.target && fingerprint(liveTarget) !== fingerprint(change.target)) {
          throw new Error('目标项目配置在发布校验期间已变化，请重新核验');
        }
        if (action && typeof action === 'object') {
          if (action.source !== fingerprint(change.f.source) ||
              fingerprint(action.models) !== fingerprint(versions(change.f.experiment)) ||
              !Object.values(change.f.experiment.variants ?? {})
                .some(v => fingerprint(v) === fingerprint(action.settings)))
            throw new Error('发布对象与实验登记不符');
        }
      }
      store.change(project, change.prior, change.approve, action);
    }
    return {
      project: fs.realpathSync(project), current: store.current(project) ?? null,
      history: store.history(project), audit: store.audit(project),
    };
  } finally { db.close(); }
}

export interface ApplyRequest {
  dbPath: string;
  project: string;
  discovery: string;
  holdout: string;
  release: Release;
  prior: string | null;
  approve: string;
}

// Apply re-derives the release from the sealed evidence instead of trusting
// the operator-supplied JSON, then performs the CAS install.
export function applyRelease(request: ApplyRequest) {
  const { dbPath, project, discovery, holdout, release, prior, approve } = request;
  if (!release || typeof release !== 'object' || Array.isArray(release))
    throw new Error('缺少待发布版本');
  if (release.version !== releaseVersion(release)) throw new Error('发布版本摘要与内容不符');
  if (approve !== release.version) throw new Error('发布需要明确核准目标版本');
  const target = readTargetConfig(dbPath);
  const prepared = prepareRelease(discovery, holdout, release.regression, target);
  if (fingerprint(prepared.release) !== fingerprint(release))
    throw new Error('发布文件与当前验证证据或目标配置不一致');
  const f = readFreeze(discovery, true);
  return strategyCommand(dbPath, project, { prior, approve, action: prepared.release, f, target });
}

export function rollbackRelease(dbPath: string, project: string, to: string, prior: string | null, approve: string) {
  if (!/^[a-f0-9]{64}$/.test(to)) throw new Error('回滚目标版本无效');
  if (approve !== to) throw new Error('回滚需要明确核准目标版本');
  return strategyCommand(dbPath, project, { prior, approve, action: to });
}

export function disableRelease(dbPath: string, project: string, prior: string | null, approve: string) {
  if (approve !== 'disabled') throw new Error('停用需要明确核准 disabled');
  return strategyCommand(dbPath, project, { prior, approve, action: null });
}

export function statusRelease(dbPath: string, project: string) {
  return strategyCommand(dbPath, project);
}
