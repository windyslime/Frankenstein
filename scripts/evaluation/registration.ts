
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { parsePreferences } from '../../server/budget';
import { parseStrategy } from '../../server/strategy';
import type { StrategyOptions } from '../../src/types/runtime';
import { hasPublicTests, publicTests } from './publicChecks';
import { tracks, type Track } from './ablation';
import { diagnostics, publicPrompt, type SuiteCase } from './cases';
import { validateControls, type Control } from './controls';
import { validateSuite } from './grader';
import { fingerprint, sources, openSeal, seal } from './integrity';

export const memories = {
  contracts: '保持公开接口与目录结构稳定，先检查使用方和边界条件。',
  evidence: '在本地复现后核对修复，区分已验证与尚未验证的结果。',
  minimal: '保留已有工作，优先使用现有依赖。避免对无关文件做格式化修改。',
};
export interface Pin {
  id: string;
  provider: string;
  protocol: 'openai-compatible' | 'anthropic-messages';
  baseUrl: string;
  env: string;
  model: string;
  version: string;
  context: number;
  concurrency: number;
  prices: [number,number,number];
  vision: boolean;
}
export interface Limits { budgetCny: number; timeoutMs: number; tokenLimit?: number | null }
export type Condition = 'same-cost' | 'same-time' | 'full';
export interface Experiment {
  tracks: Track[];
  variants?: Record<string,StrategyOptions>;
  conditions: Partial<Record<Condition,Limits>>;
  fullReference?: Limits;
  repeats: number;
  models: Pin[];
  roles: { primary: string; rival?: string; reviewer?: string; coordinator?: string; reference?: string };
  memory: (keyof typeof memories)[];
  referenceLabel?: string;
}
export interface Pack { cases: SuiteCase[]; controls: Record<string,Control> }
export type Split = 'public' | 'discovery' | 'holdout';
export interface Freeze {
  format: 1 | 2;
  experiment: Experiment;
  controls: Awaited<ReturnType<typeof validateControls>>;
  split: Split;
  cases: SuiteCase[];
  parent?: string;
  nomination?: string;
  comparisonOnly?: true;
  salt: string;
  source: Record<string,string>;
  environment: ReturnType<typeof environment>;
  permissions: 'sandbox-local-v1';
  memory: string[];
}
export interface Key { profile: string; condition: Condition; id: string; arm: string; repeat: number }

const safeId = (s: unknown): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9_-]{0,55}$/.test(s);
const exact = (v: object, keys: string) => {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !keys.split(' ').includes(k)))
    throw new Error('登记字段无效。请勿写入密钥、答案或未定义的选项');
};
const positive = (n: number, limit: number) => Number.isSafeInteger(n) && n > 0 && n <= limit;
export const versions = (e: Experiment) => e.models.filter(m => m.id !== e.roles.reference)
  .map(m => [m.provider,m.model,m.version].join('/')).sort();
export const arms = (e: Experiment) => [...e.tracks, ...Object.keys(e.variants ?? {}).map(name => 'G.' + name)];
export function limits(e: Experiment, k: Key) {
  return k.condition === 'full' && k.arm === 'reference' && e.fullReference ? e.fullReference : e.conditions[k.condition]!;
}

export function validateExperiment(e: Experiment) {
  exact(e,'tracks variants conditions fullReference repeats models roles memory referenceLabel');
  if (!Array.isArray(e.tracks) || !e.tracks.length || new Set(e.tracks).size !== e.tracks.length ||
      e.tracks.some(t => !tracks.includes(t)) || !positive(e.repeats,20) ||
      !Array.isArray(e.models) || !positive(e.models.length,32) ||
      !Array.isArray(e.memory) || new Set(e.memory).size !== e.memory.length ||
      e.memory.some(m => !Object.hasOwn(memories,m)) || (e.tracks.includes('F') && !e.memory.length))
    throw new Error('检查实验组、重复次数、模型和冻结偏好');
  exact(e.conditions,'same-cost same-time full');
  if (!Object.keys(e.conditions).length || (e.fullReference && (!e.conditions.full || !e.tracks.includes('reference'))))
    throw new Error('必须登记对应条件和共同预算');
  for (const l of [...Object.values(e.conditions), ...(e.fullReference !== undefined ? [e.fullReference] : [])]) {
    exact(l,'budgetCny timeoutMs tokenLimit');
    if (!Number.isFinite(l.budgetCny) || l.budgetCny <= 0 || !l.timeoutMs) throw new Error('缺少明确预算');
    parsePreferences({timeoutMs:l.timeoutMs, tokenLimit:l.tokenLimit ?? undefined});
  }
  const providers = new Map<string,string>();
  const envs = new Map<string,string>();
  const modelIds = new Set<string>();
  const aliases = new Set<string>();
  for (const p of e.models) {
    exact(p,'id provider protocol baseUrl env model version context concurrency prices vision');
    const endpoint = new URL(p.baseUrl);
    const local = ['127.0.0.1','localhost','[::1]'].includes(endpoint.hostname);
    const provider = fingerprint([p.protocol,p.baseUrl,p.env]);
    if (!safeId(p.id) || !safeId(p.provider) || aliases.has(p.id) || modelIds.has(p.model) ||
        (providers.has(p.provider) && providers.get(p.provider) !== provider) ||
        (envs.has(p.env) && envs.get(p.env) !== endpoint.origin) ||
        !['openai-compatible','anthropic-messages'].includes(p.protocol) ||
        ![p.model,p.version].every(id => typeof id === 'string' && /^[\w.+:/-]{1,160}$/.test(id) && !/^(?:latest|auto|unknown|unspecified)$/i.test(id)) ||
        !/^FRANK_EVAL_KEY_[A-Z0-9_]{1,60}$/.test(p.env) || endpoint.username || endpoint.password ||
        endpoint.search || endpoint.hash || !/^\/[\w./-]*$/.test(endpoint.pathname) ||
        !(endpoint.protocol === 'https:' || (local && endpoint.protocol === 'http:')) ||
        !Array.isArray(p.prices) || p.prices.length !== 3 || p.prices.some(n => !Number.isFinite(n) || n < 0) ||
        !positive(p.context,100000000) || p.context < 1024 || !positive(p.concurrency,32) || typeof p.vision !== 'boolean')
      throw new Error('模型、冻结版本、端点或价格不正确');
    aliases.add(p.id); modelIds.add(p.model); providers.set(p.provider,provider); envs.set(p.env,endpoint.origin);
  }
  exact(e.roles,'primary rival reviewer coordinator reference');
  const { primary, rival, reviewer, reference } = e.roles;
  const competing = e.tracks.some(t => ['C','D','E','F','G'].includes(t));
  if (!aliases.has(primary) || Object.values(e.roles).some(id => !aliases.has(id)) ||
      (competing && !rival) || ((competing || e.tracks.includes('B')) && !reviewer) ||
      (e.tracks.includes('reference') !== !!reference) || (reference && (!e.referenceLabel?.trim() || reference === e.roles.coordinator)) ||
      (e.referenceLabel !== undefined && (!reference || !/^[\p{L}\p{N} ._-]{1,100}$/u.test(e.referenceLabel))))
    throw new Error('模型角色或参照名称未登记');
  const roles = [primary,rival,reviewer,reference].filter(Boolean);
  if (new Set(roles).size !== roles.length) throw new Error('执行、竞争、审查和参照须为不同模型');
  if (e.variants !== undefined) {
    if (!e.tracks.includes('G') || !e.variants || typeof e.variants !== 'object' || Array.isArray(e.variants) ||
        !positive(Object.keys(e.variants).length,16)) throw new Error('策略实验必须包含完整 G 基线');
    const seen = new Set<string>();
    for (const [name,options] of Object.entries(e.variants)) {
      if (!safeId(name) || seen.has(fingerprint(options))) throw new Error('策略名无效或策略重复');
      parseStrategy(options,versions(e));
      seen.add(fingerprint(options));
    }
  }
}

export function environment() {
  return { os:process.platform, release:os.release(), arch:process.arch, node:process.version,
    electron:createRequire(import.meta.url)('electron/package.json').version as string,
    locale:Intl.DateTimeFormat().resolvedOptions().locale, timezone:Intl.DateTimeFormat().resolvedOptions().timeZone };
}

const normalize = (s: string) => s.normalize('NFKC').replace(/[\p{P}\s]/gu,'').toLowerCase();
export function checkDisjoint(cases: SuiteCase[], prior: SuiteCase[]) {
  const seen = new Set<string>();
  for (const c of [...prior,...cases]) {
    const keys = ['id/' + c.id, 'request/' + fingerprint(normalize(c.request)),
      'prompt/' + fingerprint(normalize(publicPrompt(c)))];
    if (Object.keys(c.initial).length) keys.push('initial/' + fingerprint(c.initial));
    if (keys.some(key => seen.has(key))) throw new Error('题号、原文或初始文件与已有样本重叠 ' + c.id);
    keys.forEach(k => seen.add(k));
  }
}

export function grid(f: Freeze): Key[] {
  const e = f.experiment;
  const profile = fingerprint(f);
  const cells: Key[] = [];
  for (const condition of Object.keys(e.conditions) as Condition[])
    for (const c of f.cases) for (let repeat=1; repeat<=e.repeats; repeat++)
      for (const arm of arms(e)) cells.push({profile,condition,id:c.id,arm,repeat});
  return cells.map(k => ({k,order:fingerprint([f.salt,k])})).sort((a,b) => a.order.localeCompare(b.order)).map(v=>v.k);
}

export function registerAt(name: string) {
  if (!safeId(name)) throw new Error('实验名称无效');
  const root = path.resolve('.frank-eval');
  const dir = path.join(root,name);
  for (const d of [root,dir]) if (fs.existsSync(d) && fs.lstatSync(d).isSymbolicLink()) throw new Error('实验目录不能是符号链接');
  return dir;
}

// A fixed, pre-registered comparison is not a strategy-selection experiment.
// It still needs an independent discovery manifest and all three budgets.
export function referenceStudy(e: Experiment) {
  return e.variants === undefined && e.tracks.includes('G') && e.tracks.includes('reference') &&
    !!e.conditions['same-cost'] && !!e.conditions['same-time'] && !!e.conditions.full;
}

export async function register(dir: string, experiment: Experiment, split: Split, pack?: Pack, prior?: Freeze, nomination?: string) {
  validateExperiment(experiment);
  const comparisonOnly = split === 'holdout' && referenceStudy(experiment);
  if (!['public','discovery','holdout'].includes(split) || (split === 'public' ? pack || prior : !pack?.controls) ||
      (prior && (split !== 'holdout' || prior.split !== 'discovery' || prior.format !== 2)))
    throw new Error('题集与预登记用途不符');
  const cases = pack ? pack.cases : diagnostics;
  validateSuite(cases);
  if (experiment.tracks.some(t => ['D','E','F'].includes(t))) {
    const unsupported = cases.find(c => !hasPublicTests(publicTests(c)));
    if (unsupported) throw new Error('D/E/F 缺少可运行的公开检查 ' + unsupported.id);
  }
  checkDisjoint(cases,[...(pack ? diagnostics : []), ...(prior?.cases ?? [])]);
  if ((split === 'holdout' || nomination) && !prior) throw new Error('缺少独立发现集');
  if (comparisonOnly && nomination !== undefined) throw new Error('纯对照实验不接受策略提名');
  if (prior && !comparisonOnly && (!experiment.variants || !nomination || !/^[a-f0-9]{64}$/.test(nomination)))
    throw new Error('策略试验需要已登记的变体与提名，纯对照需 G、reference 和三组预算');
  if (prior && fingerprint(experiment) !== fingerprint(prior.experiment)) throw new Error('留出评测配置与发现集不符');
  if (fs.existsSync(dir)) throw new Error('实验已存在，请选择新名称');
  const source = sources();
  const controls = await validateControls(cases,pack?.controls);
  if (comparisonOnly && prior) {
    const answers = new Set(prior.controls.results.map(r => r.referenceHash));
    if (controls.results.some(r => answers.has(r.referenceHash)))
      throw new Error('留出题标准提交与发现集重叠');
  }
  const value: Freeze = { format:2, experiment, controls, split, cases, parent:prior && fingerprint(prior), nomination,
    ...(comparisonOnly && {comparisonOnly:true as const}),
    salt:randomUUID(), source, environment:environment(), permissions:'sandbox-local-v1', memory:experiment.memory.map(m=>memories[m]) };
  if (fingerprint(sources()) !== fingerprint(source)) throw new Error('登记期间源码变化');
  if (prior && (fingerprint(source) !== fingerprint(prior.source) || fingerprint(value.environment) !== fingerprint(prior.environment)))
    throw new Error('留出评测源码或运行环境已变化');
  fs.mkdirSync(path.dirname(dir),{recursive:true,mode:0o700});
  fs.mkdirSync(dir,{mode:0o700});
  seal(path.join(dir,'freeze.json'),value);
  return value;
}

export function readFreeze(dir: string, checkRuntime = false) {
  const f = openSeal<Freeze>(path.join(dir,'freeze.json'));
  if (checkRuntime && f.format === 1) throw new Error('旧登记缺少候选调用绑定，仅允许查阅历史记录');
  if (![1,2].includes(f.format) || f.permissions !== 'sandbox-local-v1' || f.controls.suite !== fingerprint(f.cases) ||
      f.controls.results.length !== f.cases.length || f.controls.results.some((r,n) =>
        r.id !== f.cases[n].id || r.positive !== true || r.negative !== false)) throw new Error('题目或评分器校验记录不完整');
  const hash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
  validateExperiment(f.experiment);
  const comparison = f.format === 2 && f.split === 'holdout' && referenceStudy(f.experiment);
  if (!['public', 'discovery', 'holdout'].includes(f.split) || typeof f.salt !== 'string' || !f.salt ||
      f.comparisonOnly !== (comparison ? true : undefined) ||
      (f.split === 'holdout' ? !hash(f.parent) || (comparison ? f.nomination !== undefined : !hash(f.nomination))
        : f.parent !== undefined || f.nomination !== undefined))
    throw new Error('独立来源、对照用途或提名摘要异常');
  validateSuite(f.cases);
  if (checkRuntime && (fingerprint(sources()) !== fingerprint(f.source) ||
      fingerprint(environment()) !== fingerprint(f.environment) ||
      fingerprint(f.experiment.memory.map(m=>memories[m])) !== fingerprint(f.memory)))
    throw new Error('冻结后代码、环境或记忆已变化');
  return f;
}
