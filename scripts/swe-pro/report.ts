import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assess, type Attempt } from './assess';
import { revision, sha256 } from './catalog';
import { benchmarkModels, flashUrl } from './rig';
import type { Config } from './worker';

export function report(base: string, ids: string[]) {
  const plan = JSON.parse(readFileSync(join(base, 'plan.json'), 'utf8'));
  if (plan.revision !== revision) throw new Error('题集版本不一致');
  const { profile, ...settings } = plan;
  if (plan.harness && (sha256(JSON.stringify(settings)) !== profile ||
      sha256(readFileSync(join(base, 'agent.mjs'))) !== plan.worker)) throw new Error('冻结的配置或执行器校验失败');
  const config: Config = plan.config;
  const names = config.models.map(m => m.modelId);
  // Frozen profiles are read-only. The live relay never accepts their old roster.
  const legacy = !config.deepseekProvider;
  if (legacy) {
    const archived = ['kimi-k3.1-pro', 'deepseek-v4.1-flash', 'minimax-m4', 'glm-5.4'];
    if (names.length !== archived.length || archived.some(name =>
      !config.models.some(m => m.modelId === name && m.providerId === config.provider.id))) {
      throw new Error('历史模型配置不一致');
    }
  } else {
    const selected = benchmarkModels(config.models, names);
    if (names.length !== selected.length || config.provider.id !== 'workbuddy-gateway' ||
        config.deepseekProvider.id !== 'deepseek' || plan.flash?.model !== 'deepseek-flash' ||
        plan.flash.url !== flashUrl) throw new Error('模型配置不一致');
  }
  const flashId = legacy ? 'deepseek-v4.1-flash' : 'deepseek-flash';
  const attempts: Attempt[] = [];
  const paths = new Set<string>();
  const images = new Map<string, string>();
  const pending: string[] = [];
  let invalid = 0;
  let tokens = 0, pricedCny = 0, unpricedTrials = 0;
  for (const id of ids) {
    if (!existsSync(join(base, id))) continue;
    for (let repetition = 1; repetition <= 5; repetition++) {
      const path = join(base, id, String(repetition));
      if (!existsSync(path)) continue;
      if (!existsSync(join(path, 'result.json'))) {
        pending.push(id + '/' + repetition);
        continue;
      }
      const result = JSON.parse(readFileSync(join(path, 'result.json'), 'utf8'));
      if (result.profile !== plan.profile || result.revision !== revision || result.id !== id ||
          result.repetition !== repetition || result.patchHash !== sha256(readFileSync(join(path, 'model.patch'))) ||
          String(result.score) !== readFileSync(join(path, 'reward.txt'), 'utf8').trim() ||
          (images.has(id) && images.get(id) !== result.imageId)) throw new Error('证据不一致 ' + path);
      images.set(id, result.imageId);
      const trace = join(path, 'trace.jsonl');
      const calls = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(c => c.verification !== true) : [];
      if (calls.some(c => !names.includes(c.model) || c.status === 409)) throw new Error('模型不符合白名单 ' + path);
      if (plan.flash && calls.some(c => c.model === flashId && c.status === 200 &&
          (c.upstream !== 'deepseek-flash' || c.verifiedFingerprint !== plan.flash.fingerprint))) {
        throw new Error('DeepSeek 响应版本不一致 ' + path);
      }
      const key = [result.id, result.start].join('/');
      if (paths.has(key)) throw new Error('同一次作答被多次计分');
      paths.add(key);
      if (calls.length !== result.engine.requests || calls.some(c => c.status === 408 || c.status === 504) || !calls.some(c => c.status === 200)) invalid++;
      tokens += result.engine.tokens ?? 0;
      pricedCny += result.engine.pricedCny ?? 0;
      if (result.engine.costUnknown !== false || result.engine.pricedCny == null) unpricedTrials++;
      attempts.push(result);
    }
  }
  const stats = assess(ids, attempts);
  return {
    revision, profile: plan.profile, models: names, head: config.slots.head.modelId, flash: plan.flash,
    ...stats, invalid, pending, tokens, pricedCny, unpricedTrials,
    stable: stats.stable && !invalid && !pending.length,
    tasks: images.size, graded: attempts.length, passed: attempts.filter(a => a.score === 1).length,
  };
}
