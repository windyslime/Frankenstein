import { retiredDispatch } from '../legacyModels';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createEmptyRig } from '../../src/data/anatomicalSlots';
import type { ModelConfig, ProviderConfig, TaskRecord } from '../../src/types/domain';
import { rankReports } from '../../server/delivery';
import { FrankensteinDatabase } from '../../server/db';
import { SecretVault } from '../../server/keychain';
import { Recovery } from '../../server/recovery';
import { Snapshots, workspaceRevision } from '../../server/snapshots';
import { performedChecks, publicTests } from './publicChecks';
import { runAblation, type Track } from './ablation';
import { publicPrompt } from './cases';
import { EvaluationEngine, gradingDraft, usage } from './engine';
import { readFiles, writeFiles, type Submission } from './grader';
import { fingerprint, seal } from './integrity';
import { limits, versions, type Freeze, type Key, type Pin } from './registration';

class TrialVault extends SecretVault {
  private readonly keys = new Map<string,string>();
  constructor(root: string, models: Pin[]) {
    super(root);
    for (const m of models) {
      const secret = process.env[m.env]?.trim();
      if (!secret) throw new Error('缺少本次实验的独立凭据 ' + m.env);
      this.keys.set(m.env,secret);
    }
  }
  override getSecret(key: string) { return this.keys.get(key) ?? null; }
  override redact(text: string) {
    let clean = text;
    for (const key of this.keys.values()) clean = clean.replaceAll(key,'[已隐藏]');
    return super.redact(clean);
  }
}

function configure(db: FrankensteinDatabase, engine: EvaluationEngine, f: Freeze, key: Key, ws: string, pins: Pin[]) {
  const providers = new Map<string,ProviderConfig>();
  const models = new Map<string,ModelConfig>();
  const { roles,variants } = f.experiment;
  for (const m of pins) {
    const accentColor = '#477052';
    providers.set(m.provider,{ id:m.provider, name:m.provider, protocol:m.protocol,
      baseUrl:m.baseUrl, apiKeyRef:m.env, status:'connected', accentColor,
      cacheProfile:{verifiedDate:'',sessionContinuity:'',responseIdTtl:'',cacheType:'stateless',cacheTtl:'',notes:''} });
    models.set(m.id,{ id:m.provider+':'+m.model, name:m.model, providerId:m.provider, providerName:m.provider,
      modelId:m.model, version:m.version, accentColor, maxContextTokens:m.context, effectiveContextTokens:m.context,
      maxConcurrency:m.concurrency, benchLatencyMs:0, benchTokPerSec:0, tierLabel:'registered',
      capabilities:{ toolCalls:true, streaming:true, reasoning:false, localCli:false, promptCache:false, vision:m.vision },
      priceSource:'manual', inputPricePer1M:m.prices[0],cachedInputPricePer1M:m.prices[1],outputPricePer1M:m.prices[2] });
  }
  const full = key.arm === 'G' || key.arm.startsWith('G.');
  const slots = createEmptyRig();
  for (const slot of Object.values(slots)) {
    const alias = key.arm === 'reference' ? roles.reference :
      (slot.slotId === 'left_arm' || slot.slotId === 'eyes') ? roles.rival :
      (slot.slotId === 'torso' || slot.slotId === 'chest') ? roles.reviewer :
      (slot.slotId === 'head' ? roles.coordinator : roles.primary);
    const selected = models.get(alias ?? roles.primary) ?? models.get(roles.primary);
    if (!selected) throw new Error('模型与角色不匹配');
    slot.modelId = selected.id;
    slot.locked = !full;
  }
  db.saveProviders([...providers.values()]);
  db.saveModels([...models.values()]);
  db.saveRigSlots(slots);
  db.saveSettings({mode:'frankenstein',activePermissionTier:'sandbox',workspacePath:ws});
  if (key.arm === 'F' || full)
    for (const text of f.memory) db.knowledge.edit(ws,{action:'save',text},engine.vault);
  if (key.arm.startsWith('G.')) {
    const settings = variants![key.arm.slice(2)];
    engine.profile = {version:fingerprint(settings),settings,models:versions(f.experiment)};
  }
  const { budgetCny,timeoutMs,tokenLimit } = limits(f.experiment,key);
  const task: TaskRecord = {
    id: randomUUID(), title:'离线任务', mode:'frankenstein', state:'新建', paused:false,
    workspacePath:ws, workspaceLabel:'workspace', branchOrCollection:'', worktreeCount:0, turnCount:0, spentCny:0,
    budgetCny, preferences:{timeoutMs,tokenLimit:tokenLimit ?? undefined}, coordinatorModelId:slots.head.modelId!, pendingCoordinatorModelId:null,
    brief:{goal:'按登记原文提交文件',scope:'当前工作区',acceptanceCriteria:[],confirmedDecisions:[],openQuestions:[]},
    stream:[],roleProfiles:[],diffFiles:[],ledger:[],terminalOutput:{command:'',exitCode:0,durationMs:0,lines:[]},
  };
  db.saveTask(task);
  return task;
}

export interface ObservedFlow {
  mode?: string;
  candidates: Array<{
    id:string; wave:number; authors:string[]; reviewer?:string; reviewed?:boolean;
    passed:boolean; deferred:boolean; checked:boolean; parents?:string[];
    kind?: 'original' | 'integrated' | 'repair' | 'fusion';
  }>;
}

export interface Attempt {
  flow: ObservedFlow;
  key: Key;
  start: string;
  durationMs: number;
  metering: ReturnType<typeof usage>;
  calls: Pick<TaskRecord['ledger'][number],'modelId'|'responseModels'|'costCny'|'inputTokens'|'outputTokens'|'tokens'|'operation'|'candidateId'>[];
  error?: string;
  timedOut: boolean;
  first?: Submission;
  final?: Submission;
  reviewerAccepted?: boolean;
  firstCandidate?: string;
  selected?: string;
  workspaceRevision: string;
  memoryCount: number;
  stop?: string;
}

export async function dispatch(dir: string, f: Freeze, key: Key, authorized: string): Promise<Attempt> {
  retiredDispatch();
  if (authorized !== fingerprint(f) || key.profile !== authorized) throw new Error('未核准本次派发摘要');
  const c = f.cases.find(c=>c.id===key.id)!;
  const pins = f.experiment.models.filter(m => (key.arm === 'reference') === (m.id === f.experiment.roles.reference));
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'frank-trial-'));
  let db: FrankensteinDatabase | undefined;
  let pool: Snapshots | undefined;
  try {
    const ws = path.join(root,'workspace');
    writeFiles(ws,c.initial);
    const vault = new TrialVault(path.join(root,'keys'),pins);
    db = new FrankensteinDatabase(path.join(root,'db'),ws);
    const engine = new EvaluationEngine(db,vault);
    engine.requireModelIdentity = true;
    const original = configure(db,engine,f,key,ws,pins);
    pool = new Snapshots(ws);
    const start = new Date().toISOString();
    const track = (key.arm.startsWith('G.') ? 'G' : key.arm) as Track;
    const registration = { track, prompt:publicPrompt(c), criteria:c.criteria.map(q=>q.label), publicTests:publicTests(c) };
    const workspace = pool.revision;
    // Exclusive creation is the last operation before the first possible
    // paid call. A crash leaves a durable dispatch requiring reconciliation.
    seal(path.join(dir,'dispatch.json'),{key,start,workspace,prompt:fingerprint(registration.prompt)});
    const started = performance.now();
    const ttl = original.preferences!.timeoutMs!;
    engine.deadline = started + ttl;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; void engine.abortTaskRun(original.id); },ttl);
    let result: TaskRecord | undefined;
    let error: string | undefined;
    try { result = await runAblation(engine,original.id,registration); }
    catch (e) { error = vault.redact(String(e)).slice(0,500); }
    finally { clearTimeout(timer); await engine.stopAll(); }
    const durationMs = Math.ceil(performance.now()-started);
    const task = result ?? db.getTask(original.id)!;
    const board = task.runtime;
    if (!error && board?.state === 'Failed') {
      error = vault.redact(board.errors.at(-1)?.message || task.delivery?.stop || '注册工作流执行失败').slice(0,500);
    }
    const selected = task.delivery?.candidates.find(r=>r.id === task.delivery?.selected);
    const first = task.delivery?.candidates.filter(r=>r.wave === 1 && r.workspaceRevision && r.evidence.length).sort(rankReports)[0];
    const record: Attempt = {
      flow:{ mode: task.delivery?.mode, candidates:(task.delivery?.candidates ?? []).map(r=>({
        id:r.id, wave:r.wave, authors:r.authorIds ?? [], reviewer:r.reviewer, reviewed:r.reviewAccepted,
        passed:r.passed, deferred:!!r.deferred, kind:r.kind, parents:r.parents,
        checked:performedChecks(r, registration.publicTests),
      })) },
      key,start,durationMs,error,timedOut:timedOut || durationMs > ttl,metering:usage(task),workspaceRevision:workspace,
      calls:task.ledger.filter(e=>e.type==='usage').map(({modelId,responseModels,costCny,inputTokens,outputTokens,tokens,operation,candidateId}) =>
        ({modelId,responseModels,costCny,inputTokens,outputTokens,tokens,operation,candidateId})),
      memoryCount:board?.usedMemories.length ?? 0, stop:task.delivery?.stop ?? board?.errors.at(-1)?.cause,
      reviewerAccepted:selected?.reviewAccepted, selected:selected?.id, firstCandidate:first?.id,
    };
    if (board?.requirement) {
      const recovery = new Recovery(task,db.runs);
      const submission = (id:string):Submission => {
        const stored = recovery.artifact(pool!,id);
        return {files:readFiles(stored.dir),tools:stored.tools};
      };
      try {
        if (first) record.first = submission(first.id);
        if (selected && task.delivery?.published === false) {
          const draft = gradingDraft(task, db.runs, pool);
          record.final = { files: readFiles(draft.dir), tools: draft.tools };
        } else if (selected) {
          const final = submission(selected.id);
          if (!selected.passed || board.publishedRevision !== selected.workspaceRevision ||
              workspaceRevision(ws) !== selected.workspaceRevision || fingerprint(final.files) !== fingerprint(readFiles(ws)))
            throw new Error('提交与实际发布版本不一致');
          record.final = final;
        }
      } catch (e) { record.error = vault.redact(String(e)).slice(0,500); }
    }
    seal(path.join(dir,'attempt.json'),record);
    return record;
  } finally {
    pool?.close();
    db?.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
}
