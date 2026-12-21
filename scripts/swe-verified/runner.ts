import { retiredDispatch } from '../legacyModels';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createEmptyRig } from '../../src/data/anatomicalSlots';
import type { ModelConfig, ProviderConfig, TaskRecord } from '../../src/types/domain';
import { FrankensteinDatabase } from '../../server/db';
import { SecretVault } from '../../server/keychain';
import { loadWorkBuddyModelIds } from '../../server/localWorkBuddy';
import { workBuddyConfigError } from '../../src/services/workbuddy';
import { containerVerifier, localImage } from '../evaluation/container';
import { EvaluationEngine, copyGradingTree, usage } from '../evaluation/engine';
import { runAblation } from '../evaluation/ablation';
import { sources, fingerprint, openSeal, seal } from '../evaluation/integrity';
import { verifiedOptions, verifiedTrials } from './options';
import { readAttempt, dispatchTrial, compatibleShards, cachedTrial, saveAttempt, gradeAttempt, type EvalMode, type TrialResult } from './trials';
import {
  extractCleanModelPatch,
  extractZeroLeakageWorkspace,
  getFreeDiskBytes,
  makeTempWorkspaceRoot,
  releaseCachedTaskImages,
  type SweVerifiedInstance,
  withTaskImage,
} from './docker';
import {
  ensurePreRegisteredManifests,
  loadDataset,
  orderEntriesForLayerLocality,
  sha256,
} from './sampler';
import {
  binomialUpperTail,
  clopperPearsonLower,
  clopperPearsonTwoSided,
  clusterBootstrapLower95,
  pairedMcNemar,
} from './stats';

const series=process.env.SWE_VERIFIED_SERIES ?? 'vnext';
if (!/^[a-z0-9][a-z0-9_-]*$/.test(series)) throw new Error('无效的实验名称');
const RUNS_ROOT = path.resolve('.swe-verified/runs',series);
// No artificial per-task limits. The engine's Budget requires a finite
// budgetCny, so use a sentinel that cannot be reached by real spending; do
// not set preferences.timeoutMs or preferences.tokenLimit.
const budgetCny=1_000_000_000_000;
const limits={ budgetCny, timeoutMs:null, tokenLimit:null };

const VERIFIED_WORKBUDDY_MODELS = [
  'minimax-m4',
  'glm-5.4',
] as const;
const VERIFIED_DEEPSEEK_MODEL_ID = 'deepseek:deepseek-flash';

interface HostVerifiedAuth {
  provider: ProviderConfig;
  deepseekProvider: ProviderConfig;
  vault: SecretVault;
  models: ModelConfig[];
}

function loadHostVerifiedAuth(): HostVerifiedAuth {
  retiredDispatch();
  const hostDataDir = process.env.FRANKENSTEIN_DATA_DIR || path.join(os.homedir(), '.frankenstein');
  const dbPath = path.join(hostDataDir, 'frankenstein.db');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const readKv = <T>(key: string): T => {
      const row = db.prepare('SELECT value_json FROM kv_store WHERE key = ?').get(key) as
        | { value_json: string }
        | undefined;
      if (!row) throw new Error(`Missing kv_store key: ${key}`);
      return JSON.parse(row.value_json) as T;
    };
    const providers = readKv<ProviderConfig[]>('providers');
    const wb = providers.find((p) => p.id === 'workbuddy-gateway');
    if (!wb) throw new Error('workbuddy-gateway provider not configured in ~/.frankenstein');
    const vault = new SecretVault(hostDataDir);
    if (workBuddyConfigError(wb) || !['127.0.0.1','localhost','[::1]'].includes(new URL(wb.baseUrl).hostname))
      throw new Error('只允许本机 WorkBuddy 网关');
    const allow=loadWorkBuddyModelIds() ?? wb.allowedModelIds;
    if (!allow || VERIFIED_WORKBUDDY_MODELS.some(m=>!allow.includes(m)))
      throw new Error('所需模型不在本机开发白名单');
    const secret = vault.getSecret(wb.apiKeyRef);
    if (!secret) throw new Error('workbuddy-gateway secret missing in Keychain/Vault');
    const ds = providers.find((p) => p.id === 'deepseek' && p.status === 'connected' &&
      /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/.test(p.baseUrl));
    if (!ds) throw new Error('官方 deepseek provider 未配置或未连接');
    if (!vault.getSecret(ds.apiKeyRef)) throw new Error('DeepSeek 官方 API Key missing in Keychain/Vault');
    const allModels = readKv<ModelConfig[]>('models');
    const models: ModelConfig[] = [];
    for (const modelId of VERIFIED_WORKBUDDY_MODELS) {
      const found = allModels.find(
        (m) => m.providerId === 'workbuddy-gateway' && m.modelId === modelId,
      );
      if (!found) {
        throw new Error(`Required verified model not found in catalog: workbuddy-gateway:${modelId}`);
      }
      if (!found.capabilities.toolCalls || !found.capabilities.streaming ||
          found.id!==wb.id+':'+modelId) throw new Error('模型能力或目录标识与登记配置不一致 '+modelId);
      models.push(found);
    }
    const direct = allModels.find((m) => m.providerId === 'deepseek' && m.modelId === 'deepseek-flash');
    if (!direct || !direct.capabilities.toolCalls || !direct.capabilities.streaming ||
        direct.id !== VERIFIED_DEEPSEEK_MODEL_ID)
      throw new Error('官方 DeepSeek Flash 模型缺失或目录标识不符');
    models.push(direct);
    return { provider: wb, deepseekProvider: ds, vault, models };
  } finally {
    db.close();
  }
}

function buildPinnedRigSlots(mode: EvalMode) {
  const slots = createEmptyRig();
  const idOf = (m: (typeof VERIFIED_WORKBUDDY_MODELS)[number]) => `workbuddy-gateway:${m}`;
  const mapping =
    mode === 'solo-m4'
      ? {
          head: idOf('minimax-m4'),
          eyes: idOf('minimax-m4'),
          throat: idOf('minimax-m4'),
          chest: idOf('minimax-m4'),
          right_arm: idOf('minimax-m4'),
          left_arm: idOf('minimax-m4'),
          torso: idOf('minimax-m4'),
          legs: idOf('minimax-m4'),
        }
      : {
          // Three-model mapping: DeepSeek Flash official owns the controller and
          // core execution (head/right_arm/legs); GLM-5.4 plans/reviews
          // (eyes/chest/torso); MiniMax M4 assists (throat/left_arm).
          head: VERIFIED_DEEPSEEK_MODEL_ID,
          eyes: idOf('glm-5.4'),
          throat: idOf('minimax-m4'),
          chest: idOf('glm-5.4'),
          right_arm: VERIFIED_DEEPSEEK_MODEL_ID,
          left_arm: idOf('minimax-m4'),
          torso: idOf('glm-5.4'),
          legs: VERIFIED_DEEPSEEK_MODEL_ID,
        };
  for (const slot of Object.values(slots)) {
    slot.modelId = mapping[slot.slotId];
    slot.locked = true;
    slot.backupModelId = null;
  }
  return slots;
}

function buildZeroLeakagePrompt(problemStatement: string): string {
  return [
    '你正在离线仓库环境中解决一个真实软件缺陷。需求以原始问题描述为准，无需向用户追问或展示候选方案，请直接定位、修复并验证。',
    '规则约束：',
    '1. 仅使用离线工作区源码。检查在一次性容器内运行，使用仓库自带测试与本地 Python/pytest。不要 git commit，不要留下临时文件。',
    '2. 请保持修改最小、精准、符合当前仓库的代码风格与 Python 版本兼容性，确保既有测试无回归且所有边界/对称分支正确处理。',
    '3. 最终在工作区直接保留干净的代码修改即可。',
    '',
    '## Issue Problem Statement',
    problemStatement,
  ].join('\n');
}

function profileOf(auth: HostVerifiedAuth, shard: string) {
  const manifests=ensurePreRegisteredManifests();
  const manifest=shard==='shard-a' ? manifests.shardA : manifests.holdoutB;
  return { shard, manifest, runtime:process.version, limits,
    providers:[
      {id:auth.provider.id, urlHash:sha256(auth.provider.baseUrl), protocol:auth.provider.protocol},
      {id:auth.deepseekProvider.id, urlHash:sha256(auth.deepseekProvider.baseUrl), protocol:auth.deepseekProvider.protocol},
    ], models:auth.models,
    deepseekDirect:{modelRecordId:VERIFIED_DEEPSEEK_MODEL_ID, providerId:'deepseek', modelId:'deepseek-flash'},
    rig:buildPinnedRigSlots('frankenstein'), baseline:buildPinnedRigSlots('solo-m4'),
    hashes:sources(), permissions:'turbo/offline/isolated', memory:'cold' };
}

const profileFile=(shard:string)=>path.join(RUNS_ROOT,shard,'freeze.json');
function frozen(shard:string) {
  const settings=openSeal<ReturnType<typeof profileOf>>(profileFile(shard));
  const {shardA,holdoutB}=ensurePreRegisteredManifests();
  if (settings.shard!==shard || fingerprint(settings.manifest)!==fingerprint(shard==='shard-a'?shardA:holdoutB))
    throw new Error('预登记清单与实验记录不符');
  return fingerprint(settings);
}

function freeze(auth:HostVerifiedAuth, shard:string, allowCreate=false) {
  const target=profileFile(shard);
  const current=profileOf(auth,shard);
  if (allowCreate && !fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target),{recursive:true});
    seal(target,current);
  }
  if (!fs.existsSync(target) || frozen(shard)!==fingerprint(current))
    throw new Error('冻结配置缺失或已变化，请核对版本或另开实验系列');
  return fingerprint(current);
}

function trialKey(shard:string,mode:EvalMode,instance_id:string,trial:number,profile:string) {
  return {shard,mode,instance_id,trial,profile};
}
function lookup(shard:string,mode:EvalMode,id:string,trial:number,profile:string) {
  const dir=path.join(RUNS_ROOT,shard,mode,id,'trial-'+trial);
  const value = cachedTrial(dir,trialKey(shard,mode,id,trial,profile));
  if (value && value.image !== openSeal<string>(path.join(RUNS_ROOT, shard, 'image-' + id + '.json')))
    throw new Error('缓存与分片冻结的镜像不匹配');
  return value;
}

async function runSingleTrial(params: {
  shard: string;
  mode: EvalMode;
  instance: SweVerifiedInstance;
  imageTag: string;
  trial: number;
  auth: HostVerifiedAuth;
  outDir: string;
}): Promise<TrialResult> {
  const { shard, mode, instance, imageTag, trial, auth, outDir } = params;
  const profile=freeze(auth,shard);
  const key=trialKey(shard,mode,instance.instance_id,trial,profile);
  const image=localImage(imageTag);
  const pin=path.join(RUNS_ROOT,shard,'image-'+instance.instance_id+'.json');
  if (!fs.existsSync(pin)) {
    if (fs.existsSync(path.join(outDir, 'dispatch.json'))) throw new Error('既有派发缺少分片镜像记录');
    seal(pin,image);
  }
  if (openSeal<string>(pin)!==image) throw new Error('同一任务的镜像发生变化');
  if (fs.existsSync(path.join(outDir,'attempt.json'))) {
    const previous = readAttempt(outDir, key);
    if (previous.image !== image) throw new Error('复评镜像与原始派发不一致');
    return gradeAttempt(outDir,key);
  }
  fs.mkdirSync(outDir, { recursive: true });
  // An interrupted dispatch must be reconciled before starting any other paid call.
  dispatchTrial(outDir,key,image);
  const startIso = new Date().toISOString();
  const t0 = Date.now();
  const tmpRoot = makeTempWorkspaceRoot(`frank-${mode}-${instance.instance_id.slice(0, 18)}-`);
  const wsDir = path.join(tmpRoot, 'workspace');
  const dbDir = path.join(tmpRoot, 'db');

  let patchText = '';
  let tokens = 0;
  let spentCny = 0;
  let reworkWaves = 0;
  let arenaSelectedB = false;
  let taskState = 'error';
  let modelsUsed: string[] = [];
  let runError: string | undefined;

  let costUnknown = true;
  let identityUnconfirmed = false;
  let db: FrankensteinDatabase | null = null;
  try {
    extractZeroLeakageWorkspace(image, instance.base_commit, wsDir);
    db = new FrankensteinDatabase(
      dbDir,
      wsDir,
      VERIFIED_WORKBUDDY_MODELS as unknown as string[],
    );
    db.saveProviders([{ ...auth.provider, status:'connected' }, { ...auth.deepseekProvider, status:'connected' }]);
    db.saveModels(auth.models);
    const slots = buildPinnedRigSlots(mode);
    db.saveRigSlots(slots);
    db.saveSettings({
      mode: 'frankenstein',
      activePermissionTier: 'turbo',
      workspacePath: wsDir,
    });

    const task: TaskRecord = {
      id: `swev-${mode}-${instance.instance_id}-t${trial}`,
      title: instance.instance_id,
      mode: 'frankenstein',
      state: '新建',
      paused: false,
      workspacePath: wsDir,
      workspaceLabel: instance.instance_id,
      branchOrCollection: instance.base_commit.slice(0, 8),
      worktreeCount: 1,
      turnCount: 0,
      spentCny: 0,
      budgetCny,
      preferences:{},
      coordinatorModelId: slots.head.modelId!,
      pendingCoordinatorModelId: null,
      brief: {
        goal: `Resolve ${instance.instance_id}`,
        scope: instance.repo,
        acceptanceCriteria: [],
        confirmedDecisions: [],
        openQuestions: [],
      },
      stream: [],
      roleProfiles: [],
      diffFiles: [],
      ledger: [],
      terminalOutput: { command: '', exitCode: 0, durationMs: 0, lines: [] },
    };
    db.saveTask(task);

    const orchestrator = new EvaluationEngine(db, auth.vault, containerVerifier(image,{conda:true}));
    orchestrator.requireModelIdentity = true;
    const prompt = buildZeroLeakagePrompt(instance.problem_statement);

    try {
      const done = await runAblation(orchestrator,task.id,{
        track:mode==='solo-m4'?'A':'G',prompt,criteria:[instance.problem_statement],
        publicTests:{commands:[],noCommands:true,browser:false,replay:false},
      });
      {
        const observed=usage(done);
        taskState=observed.state;
        spentCny=observed.pricedCny;
        identityUnconfirmed = observed.identityUnconfirmed;
        costUnknown=observed.costUnknown;
        tokens=observed.tokens;
        reworkWaves=observed.reworks;
        arenaSelectedB=done.delivery?.candidates.find(c=>c.id===done.delivery?.selected)?.authorIds?.[0]===slots.left_arm.modelId &&
          done.delivery?.mode==='compete';
        modelsUsed=observed.models.filter((m):m is string=>!!m);
        fs.writeFileSync(
          path.join(outDir, 'task_summary.json'),
          JSON.stringify(
            {
              state: done.state,
              tokens,
              spentCny,
              reworkWaves,
              arenaSelectedB,
              modelsUsed,
              agents: done.stream
                .filter((s) => s.kind === 'agent')
                .map((s) => ({
                  slotId: s.slotId,
                  roleTitle: s.roleTitle,
                  modelName: s.modelName,
                  tokens: s.tokens,
                  latencyMs: s.latencyMs,
                  toolCallsCount: s.toolCalls?.length ?? 0,
                })),
            },
            null,
            2,
          ) + '\n',
          'utf8',
        );
      }
    } catch (err) {
      runError = auth.vault.redact(String(err));
      const stored=db.getTask(task.id);
      if (stored) {
        const observed=usage(stored);
        identityUnconfirmed = observed.identityUnconfirmed;
        spentCny=observed.pricedCny;
        tokens=observed.tokens;
        taskState=observed.state;
      }
    }

    const submitted = db.getTask(task.id);
    if (submitted?.delivery?.published === false && submitted.delivery.selected) {
      const gradeDir = path.join(tmpRoot, 'grading');
      copyGradingTree(submitted, db.runs, gradeDir);
      patchText = extractCleanModelPatch(gradeDir);
    } else {
      patchText = extractCleanModelPatch(wsDir);
    }
  } finally {
    db?.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  const end=new Date().toISOString();
  saveAttempt(outDir,{...key,repo:instance.repo,version:instance.version,image,start:startIso,end,
    durationSec:(Date.now()-t0)/1000,patchHash:sha256(patchText),patchBytes:Buffer.byteLength(patchText),
    tokens,spentCny,costUnknown,identityUnconfirmed,reworkWaves,arenaSelectedB,taskState,modelsUsed,error:runError},patchText);
  return gradeAttempt(outDir,key);
}

function collectShardResults(shardDir:string,mode:EvalMode,trial=1) {
  const shard=path.basename(shardDir);
  const modeDir=path.join(shardDir,mode);
  if (!fs.existsSync(modeDir)) return [];
  const profile=frozen(shard);
  const {shardA,holdoutB}=ensurePreRegisteredManifests();
  const entries=shard==='shard-a'?shardA.entries:holdoutB.entries;
  return entries.flatMap(e=>lookup(shard,mode,e.instance_id,trial,profile) ?? []);
}

function printSummaryReport(): void {
  const { shardA, holdoutB } = ensurePreRegisteredManifests();
  const aSolo = collectShardResults(path.join(RUNS_ROOT, 'shard-a'), 'solo-m4', 1);
  const aFrank = collectShardResults(path.join(RUNS_ROOT, 'shard-a'), 'frankenstein', 1);
  const bFrankT1 = collectShardResults(path.join(RUNS_ROOT, 'holdout-b'), 'frankenstein', 1);

  const summarize = (label: string, list: TrialResult[]) => {
    const n = list.length;
    if (!n) return {label,n,status:'尚未验证'};
    const passed = list.filter((r) => r.resolved).length;
    const rate = n ? (passed / n) * 100 : 0;
    const ci = n ? clopperPearsonTwoSided(passed, n) : { low: 0, high: 0 };
    const low1 = n ? clopperPearsonLower(passed, n, 0.05) : 0;
    const avgDur = n ? list.reduce((a, r) => a + r.durationSec, 0) / n : 0;
    const avgRework = n ? list.reduce((a, r) => a + r.reworkWaves, 0) / n : 0;
    const arenaWins = list.filter((r) => r.arenaSelectedB).length;
    return {
      label,
      n,
      passed,
      ratePct: Number(rate.toFixed(2)),
      oneSidedLower95Pct: Number((low1 * 100).toFixed(2)),
      ci95Pct: [Number((ci.low * 100).toFixed(2)), Number((ci.high * 100).toFixed(2))],
      avgDurationSec: Number(avgDur.toFixed(1)),
      avgReworkWaves: Number(avgRework.toFixed(2)),
      arenaSelectedBCount: arenaWins,
      tokens:list.reduce((sum,r)=>sum+r.tokens,0),
      pricedCny:list.reduce((sum,r)=>sum+r.spentCny,0),
      unpriced:list.filter(r=>r.costUnknown).length,
      failures:list.filter(r=>!r.resolved).map(r=>({id:r.instance_id,state:r.taskState,error:r.error})),
    };
  };

  // Paired ablation on Shard A
  const soloMap = new Map(aSolo.map((r) => [r.instance_id, r]));
  const pairs = aFrank
    .filter((f) => soloMap.has(f.instance_id))
    .map((f) => ({ solo: soloMap.get(f.instance_id)!.score, frank: f.score }));
  const mcnemar = pairs.length === shardA.count && pairs.length ? pairedMcNemar(pairs) : null;

  // Combined A + B
  const complete = aFrank.length === shardA.count && bFrankT1.length === holdoutB.count;
  const comparable = complete && compatibleShards(
    openSeal<ReturnType<typeof profileOf>>(profileFile('shard-a')),
    openSeal<ReturnType<typeof profileOf>>(profileFile('holdout-b')),
  );
  const combined = comparable ? [...aFrank, ...bFrankT1] : [];
  const combinedPassed = combined.filter((r) => r.resolved).length;

  // Repeatability on first 10 holdout-b tasks (trials 1, 2, 3)
  const repeatIds = holdoutB.entries.slice(0, 10).map((e) => e.instance_id);
  const perTaskPasses: number[] = [];
  let repeatCompleted = 0;
  let repeatTotalTrials = 0;
  let repeatPassedTrials = 0;
  for (const id of repeatIds) {
    const scores: number[] = [];
    for (const t of [1, 2, 3]) {
      const p = path.join(RUNS_ROOT, 'holdout-b', 'frankenstein', id, `trial-${t}`, 'result.json');
      if (fs.existsSync(p)) {
        scores.push(lookup('holdout-b','frankenstein',id,t,frozen('holdout-b'))!.score);
      }
    }
    if (scores.length === 3) {
      repeatCompleted += 1;
      perTaskPasses.push(scores.reduce((a, b) => a + b, 0));
    }
    repeatTotalTrials += scores.length;
    repeatPassedTrials += scores.reduce((a, b) => a + b, 0);
  }

  console.log(
    JSON.stringify(
      {
        manifests: {
          shardA: { count: shardA.count, sha256: shardA.manifestSha256 },
          holdoutB: { count: holdoutB.count, sha256: holdoutB.manifestSha256 },
        },
        shardA_soloM4: summarize('Solo MiniMax M4 (Shard A)', aSolo),
        shardA_frankenstein: summarize('Frankenstein Multi-Agent (Shard A)', aFrank),
        shardA_mcnemar: mcnemar,
        holdoutB_frankenstein: summarize('Frankenstein Frozen Holdout (Shard B)', bFrankT1),
        combinedStatus: !complete ? '分片未全部完成' : comparable ? '已核对共同实验配置' : '分片配置不一致，禁止合并',
        combined_frankenstein: {
          ...summarize('Frankenstein Combined (Shard A + Holdout B)', combined),
          exactPvs93: combined.length
            ? Number(binomialUpperTail(combinedPassed, combined.length, 0.93).toFixed(4))
            : null,
          exactPvs95: combined.length
            ? Number(binomialUpperTail(combinedPassed, combined.length, 0.95).toFixed(4))
            : null,
        },
        repeatability_10x3: {
          tasksCompletedAll3: repeatCompleted,
          totalTrialsGraded: repeatTotalTrials,
          passedTrials: repeatPassedTrials,
          meanPassRatePct: repeatCompleted === 10 && repeatTotalTrials === 30
            ? Number(((repeatPassedTrials / repeatTotalTrials) * 100).toFixed(2))
            : null,
          all3PassedTasks: perTaskPasses.filter((p) => p === 3).length,
          clusterBootstrapLower95Pct:
            repeatCompleted === 10
              ? Number((clusterBootstrapLower95(perTaskPasses, 3) * 100).toFixed(2))
              : null,
        },
      },
      null,
      2,
    ),
  );
}

async function runShardA(limit?: number, onlyMode?: EvalMode): Promise<void> {
  const { shardA } = ensurePreRegisteredManifests();
  const { rows } = loadDataset();
  const byId = new Map(rows.map((r) => [r.instance_id, r]));
  const ordered = orderEntriesForLayerLocality(shardA.entries);
  const targets = limit ? ordered.slice(0, limit) : ordered;
  const modes: EvalMode[] = onlyMode ? [onlyMode] : ['solo-m4', 'frankenstein'];

  console.log('计划试验', targets.length * modes.length, '次（含缓存），历史协议不设单题费用、token 或时长上限');
  const auth = loadHostVerifiedAuth();
  const profile = freeze(auth, 'shard-a', true);
  console.log(
    `[shard-a] Starting ${targets.length}/${shardA.count} tasks (modes: ${modes.join(', ')}) · freeGiB=${(getFreeDiskBytes('/') / 1024 ** 3).toFixed(2)}`,
  );

  for (let idx = 0; idx < targets.length; idx += 1) {
    const entry = targets[idx];
    const instance = byId.get(entry.instance_id)!;
    const pendingModes = modes.filter(m=>!lookup('shard-a',m,instance.instance_id,1,profile));
    if (pendingModes.length === 0) {
      console.log(`[shard-a] (${idx + 1}/${targets.length}) SKIP already graded: ${instance.instance_id}`);
      continue;
    }

    console.log(
      `\n[shard-a] (${idx + 1}/${targets.length}) Pulling/using image for ${instance.instance_id} (${instance.repo} ${instance.version}) · pending=${pendingModes.join(',')} · freeGiB=${(getFreeDiskBytes('/') / 1024 ** 3).toFixed(2)}`,
    );
    await withTaskImage(instance, async (imageTag) => {
      for (const mode of pendingModes) {
        const outDir = path.join(RUNS_ROOT, 'shard-a', mode, instance.instance_id, 'trial-1');
        console.log(`[shard-a] -> Running ${mode} on ${instance.instance_id}...`);
        const res = await runSingleTrial({
          shard: 'shard-a',
          mode,
          instance,
          imageTag,
          trial: 1,
          auth,
          outDir,
        });
        console.log(
          `[shard-a] <- ${mode} ${instance.instance_id}: resolved=${res.resolved} (F2P ${res.f2p_pass}/${res.f2p_pass + res.f2p_fail}, P2P ${res.p2p_pass}/${res.p2p_pass + res.p2p_fail}) · ${res.durationSec}s · waves=${res.reworkWaves} · arenaB=${res.arenaSelectedB} · tokens=${res.tokens}`,
        );
      }
    });
  }
  printSummaryReport();
}

function freezeHoldout() {
  console.log('冻结配置摘要',freeze(loadHostVerifiedAuth(),'holdout-b',true));
}

async function runHoldoutB(limit?: number, includeRepeatability = true): Promise<void> {
  const { holdoutB } = ensurePreRegisteredManifests();
  const { rows } = loadDataset();
  const byId = new Map(rows.map((r) => [r.instance_id, r]));

  // First 10 entries in deterministic manifest order get 3 independent cold trials (repeatability audit)
  const repeatSet = new Set(holdoutB.entries.slice(0, 10).map((e) => e.instance_id));
  const ordered = orderEntriesForLayerLocality(holdoutB.entries);
  const targets = limit ? ordered.slice(0, limit) : ordered;

  const trialsFor = (id: string) => verifiedTrials(id, repeatSet, includeRepeatability);
  const planned = targets.reduce((sum, entry) => sum + trialsFor(entry.instance_id).length, 0);
  console.log('计划试验', planned, '次（含重复及缓存），历史协议不设单题费用、token 或时长上限');
  const auth = loadHostVerifiedAuth();
  const profile = freeze(auth, 'holdout-b');
  console.log(
    `[holdout-b] Starting FROZEN Holdout Shard B (${targets.length}/${holdoutB.count} tasks, repeatability=${includeRepeatability}) · freeGiB=${(getFreeDiskBytes('/') / 1024 ** 3).toFixed(2)}`,
  );

  for (let idx = 0; idx < targets.length; idx += 1) {
    const entry = targets[idx];
    const instance = byId.get(entry.instance_id)!;
    const trials = trialsFor(instance.instance_id);
    const pendingTrials = trials.filter(t=>!lookup('holdout-b','frankenstein',instance.instance_id,t,profile));
    if (pendingTrials.length === 0) {
      console.log(`[holdout-b] (${idx + 1}/${targets.length}) SKIP already graded: ${instance.instance_id}`);
      continue;
    }

    console.log(
      `\n[holdout-b] (${idx + 1}/${targets.length}) Pulling/using image for ${instance.instance_id} (${instance.repo} ${instance.version}) · trials=${pendingTrials.join(',')} · freeGiB=${(getFreeDiskBytes('/') / 1024 ** 3).toFixed(2)}`,
    );
    await withTaskImage(instance, async (imageTag) => {
      for (const trial of pendingTrials) {
        const outDir = path.join(
          RUNS_ROOT,
          'holdout-b',
          'frankenstein',
          instance.instance_id,
          `trial-${trial}`,
        );
        console.log(`[holdout-b] -> Running frankenstein trial ${trial} on ${instance.instance_id}...`);
        const res = await runSingleTrial({
          shard: 'holdout-b',
          mode: 'frankenstein',
          instance,
          imageTag,
          trial,
          auth,
          outDir,
        });
        console.log(
          `[holdout-b] <- frankenstein t${trial} ${instance.instance_id}: resolved=${res.resolved} (F2P ${res.f2p_pass}/${res.f2p_pass + res.f2p_fail}, P2P ${res.p2p_pass}/${res.p2p_pass + res.p2p_fail}) · ${res.durationSec}s · waves=${res.reworkWaves} · arenaB=${res.arenaSelectedB}`,
        );
      }
    });
  }
  printSummaryReport();
}

async function main() {
  const { cmd, limit, onlyMode, noRepeat } = verifiedOptions(process.argv.slice(2));

  process.on('SIGINT', () => {
    releaseCachedTaskImages();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    releaseCachedTaskImages();
    process.exit(143);
  });

  try {
    if (cmd === 'pre-register') {
      const { shardA, holdoutB, created } = ensurePreRegisteredManifests();
      console.log(
        JSON.stringify(
          {
            created,
            shardA: {
              count: shardA.count,
              sha256: shardA.manifestSha256,
              repos: shardA.repoQuotas,
              ids: shardA.entries.map((e) => e.instance_id),
            },
            holdoutB: {
              count: holdoutB.count,
              sha256: holdoutB.manifestSha256,
              repos: holdoutB.repoQuotas,
              ids: holdoutB.entries.map((e) => e.instance_id),
            },
          },
          null,
          2,
        ),
      );
      return;
    }
    if (cmd === 'shard-a') {
      await runShardA(limit, onlyMode);
      return;
    }
    if (cmd === 'freeze-holdout') {
      freezeHoldout();
      return;
    }
    if (cmd === 'holdout-b') {
      await runHoldoutB(limit, !noRepeat);
      return;
    }
    if (cmd === 'report') {
      printSummaryReport();
      return;
    }
    if (cmd === 'cleanup') {
      releaseCachedTaskImages();
      return;
    }
    throw new Error(`Unknown command: ${cmd}. Use pre-register | shard-a | freeze-holdout | holdout-b | report | cleanup`);
  } finally {
    releaseCachedTaskImages();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
