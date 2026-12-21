import { isDirectDeepSeek } from '../src/data/availableModels';
import { StrategyStore } from './strategy';
import { Knowledge } from './knowledge';
import { modelVersion } from './learning';
import { RunStore, lastUnconfirmedModel } from './runStore';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ASSEMBLY_PRESET_ID,
  createEmptyRig,
} from '../src/data/anatomicalSlots';
import { INITIAL_POLICY_RULES, isPermissionTier } from '../src/data/initialPolicies';
import { cleanLocalSummaries, cleanBenchmarks, cleanCatalog, cleanTask, clearPlaceholderPrices } from '../src/data/legacyData';
import { INITIAL_PROVIDERS } from '../src/data/initialProviders';
import { isWorkBuddy, modelAllowed } from '../src/services/workbuddy';
import type {
  ActionSkillId,
  ActionSkillScore,
  AnatomicalSlotId,
  BenchmarkRow,
  LedgerEvent,
  ModelConfig,
  PermissionTierId,
  PolicyRuleItem,
  ProviderConfig,
  ProviderProtocol,
  RigSlotAssignment,
  RoleMemoryBucket,
  TaskRecord,
  WorkMode,
} from '../src/types/domain';

export function inferModelCapabilities(
  modelId: string,
  protocol: ProviderProtocol,
): ModelConfig['capabilities'] {
  const isCompletionOnly = /codewise|completion|embed|rerank|whisper|asr|tts/i.test(
    modelId,
  );
  const isLocalCli = protocol === 'local-cli';
  const toolCalls = isLocalCli ? true : !isCompletionOnly;
  const reasoning =
    !isCompletionOnly &&
    /reasoner|thinking|\br1\b|minimax-m4|deepseek-v4|glm-5|kimi-k3|hy4|opus|codex/i.test(
      modelId,
    );
  const vision =
    !isCompletionOnly &&
    /vl|vision|glm-5\.[234]|glm-5v|minimax-m4|minimax-m3\.1|deepseek-v4-pro|claude|gpt-4o|gpt-5|gemini/i.test(
      modelId,
    );
  return {
    toolCalls,
    streaming: true,
    reasoning,
    promptCache: !isLocalCli && !isCompletionOnly,
    localCli: isLocalCli,
    vision,
  };
}

export interface AppSettings {
  mode: WorkMode;
  activePermissionTier: PermissionTierId;
  activePresetId: string;
  activeTaskId: string;
  workspacePath: string;
}

const dataPath=(dir?:string)=>dir||process.env.FRANKENSTEIN_DATA_DIR||path.join(os.homedir(),'.frankenstein');

// A status query before setup must not create a profile, seed providers,
// perform migrations, start a recovery or read API keys.
export function readUnconfirmed(model:string,dir?:string){
  const file=path.join(dataPath(dir),'frankenstein.db');
  if(!fs.statSync(file,{throwIfNoEntry:false}))return 0;
  const db=new DatabaseSync(file,{readOnly:true});
  try{return lastUnconfirmedModel(db,model)}finally{db.close()}
}

export class FrankensteinDatabase {
  public readonly dataDir: string;
  public readonly dbPath: string;
  private readonly db: DatabaseSync;
  readonly runs: RunStore;
  readonly knowledge: Knowledge;
  readonly strategies: StrategyStore;

  constructor(dataDir?: string, defaultWorkspace?: string, private readonly workBuddyModelIds?: readonly string[]) {
    this.dataDir=dataPath(dataDir);
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = path.join(this.dataDir, 'frankenstein.db');
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
    this.seedIfEmpty(defaultWorkspace || process.cwd());
    this.migrateGatewayKind();
    this.removeStarterData();
    this.migrateModelCapabilities();
    this.knowledge = new Knowledge(this.db);
    this.strategies = new StrategyStore(this.db);
    this.runs = new RunStore(this.db, task => this.saveTask(task));
    this.runs.migrate(this.getSettings().workspacePath);
    this.runs.interruptAbandoned();
  }

  private initSchema(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        state TEXT NOT NULL,
        record_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        actor TEXT NOT NULL,
        model TEXT NOT NULL,
        event_type TEXT NOT NULL,
        detail TEXT NOT NULL,
        tokens INTEGER DEFAULT 0,
        cost_cny REAL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_task_seq ON audit_events(task_id, seq);
      CREATE TABLE IF NOT EXISTS project_role_memories (
        workspace_path TEXT NOT NULL,
        role_key TEXT NOT NULL,
        bucket_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_path, role_key)
      );
      CREATE TABLE IF NOT EXISTS model_skill_scores (
        model_id TEXT NOT NULL,
        action_skill TEXT NOT NULL,
        score_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (model_id, action_skill)
      );
      CREATE TABLE IF NOT EXISTS model_action_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        turn INTEGER NOT NULL,
        model_id TEXT NOT NULL,
        slot_id TEXT NOT NULL,
        action_skill TEXT NOT NULL,
        objective_score REAL NOT NULL,
        llm_review_score REAL,
        final_score REAL NOT NULL,
        tool_success_rate REAL NOT NULL,
        tokens INTEGER DEFAULT 0,
        latency_ms INTEGER DEFAULT 0,
        cost_cny REAL DEFAULT 0,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_model_events_model ON model_action_events(model_id, action_skill);
    `);
  }

  private getKv<T>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM kv_store WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.value_json) as T;
  }

  private setKv<T>(key: string, value: T): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO kv_store (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), now);
  }

  // Historical unverified strings remain in kv_store for rollback. Do not
  // import them as preferences or promote them to verified experience.
  deliveryMemory(workspace: string, task?: TaskRecord): Record<string,string[]> {
    return this.knowledge.recall(workspace, task);
  }

  public saveTaskAndRigSlots(
    task: TaskRecord,
    slots: Record<AnatomicalSlotId, RigSlotAssignment>,
    event: LedgerEvent,
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.saveTask(task);
      this.saveRigSlots(slots);
      this.appendAuditEvent(task.id, event);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private seedIfEmpty(defaultWorkspace: string): void {
    if (!this.getKv<ProviderConfig[]>('providers')) {
      this.setKv('providers', INITIAL_PROVIDERS);
    }
    if (!this.getKv<ModelConfig[]>('models')) {
      this.setKv('models', []);
    }
    if (!this.getKv<Record<AnatomicalSlotId, RigSlotAssignment>>('rig_slots')) {
      this.setKv('rig_slots', createEmptyRig());
    }
    if (!this.getKv<PolicyRuleItem[]>('policy_rules')) {
      this.setKv('policy_rules', INITIAL_POLICY_RULES);
    }
    if (!this.getKv<BenchmarkRow[]>('benchmarks')) {
      this.setKv('benchmarks', []);
    }
    if (!this.getKv<AppSettings>('settings')) {
      this.setKv<AppSettings>('settings', {
        mode: 'frankenstein',
        activePermissionTier: 'sandbox',
        activePresetId: ASSEMBLY_PRESET_ID,
        activeTaskId: '',
        workspacePath: defaultWorkspace,
      });
    }
  }

  // Retain the exact restrictions of old catalogs once, before any renames.
  // All later checks use the stored gateway type or the built-in ID.
  private migrateGatewayKind(): void {
    if (this.getKv<boolean>('gateway_kind_migrated')) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (!this.getKv<boolean>('gateway_kind_migrated')) {
        const providers = this.getKv<ProviderConfig[]>('providers') ?? [];
        for (const p of providers) {
          if (!p.gateway && /work[\s_-]*buddy/i.test(p.name)) p.gateway = 'workbuddy';
        }
        this.saveProviders(providers);
        this.setKv('gateway_kind_migrated', true);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private removeStarterData(): void {
    if (this.getKv<boolean>('starter_data_removed_v2')) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const models = this.getStoredModels();
      const catalog = cleanCatalog({ models, providers: this.getProviders(), rigSlots: this.getRigSlots() });
      this.saveProviders(catalog.providers);
      this.saveModels(catalog.models);
      this.saveRigSlots(catalog.rigSlots);
      this.setKv('benchmarks', cleanBenchmarks(this.getBenchmarks()));
      const settings = this.getSettings();
      const tasks = this.getTasks();
      for (const task of tasks) {
        const cleaned = cleanTask(task);
        if (cleaned === task) continue;
        // Preserve the original record before either removal or partial cleanup.
        const backup = 'before_cleanup:' + task.id;
        if (!this.getKv(backup)) this.setKv(backup, task);
        if (!cleaned) {
          this.db.prepare('UPDATE tasks SET record_json = ? WHERE id = ?')
            .run(JSON.stringify({ ...task, archived: true }), task.id);
        } else {
          this.db.prepare('UPDATE tasks SET record_json = ? WHERE id = ?').run(JSON.stringify(cleaned), task.id);
        }
      }
      const remaining = this.getTasks();
      this.saveSettings({
        activeTaskId: remaining.find(t => t.id === settings.activeTaskId)?.id ?? remaining[0]?.id ?? '',
        ...(models.length !== catalog.models.length ? { activePresetId: ASSEMBLY_PRESET_ID } : {}),
      });
      this.setKv('starter_data_removed_v2', true);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private migrateModelCapabilities(): void {
    if (this.getKv<boolean>('migration_model_capabilities_v2')) return;
    const providers = this.getProviders();
    const providerMap = new Map(providers.map((p) => [p.id, p]));
    const models = this.getStoredModels();
    let changed = false;
    const updated = models.map((m) => {
      const provider = providerMap.get(m.providerId);
      if (!provider || provider.protocol === 'local-cli') return m;
      const inferred = inferModelCapabilities(m.modelId || m.name, provider.protocol);
      const nextToolCalls = m.capabilities.toolCalls || inferred.toolCalls;
      const nextReasoning = m.capabilities.reasoning || inferred.reasoning;
      const nextVision =
        typeof m.capabilities.vision === 'boolean'
          ? m.capabilities.vision
          : Boolean(inferred.vision);
      if (
        nextToolCalls !== m.capabilities.toolCalls ||
        nextReasoning !== m.capabilities.reasoning ||
        nextVision !== m.capabilities.vision
      ) {
        changed = true;
        return {
          ...m,
          capabilities: {
            ...m.capabilities,
            toolCalls: nextToolCalls,
            reasoning: nextReasoning,
            vision: nextVision,
          },
        };
      }
      return m;
    });
    if (changed) {
      this.saveModels(updated);
    }
    this.setKv('model_capabilities_inferred_v1', true);
    this.setKv('migration_model_capabilities_v2', true);
  }

  getProviders(): ProviderConfig[] {
    return this.withModelPolicy(this.getKv<ProviderConfig[]>('providers') ?? INITIAL_PROVIDERS);
  }

  withModelPolicy(providers: ProviderConfig[]): ProviderConfig[] {
    return providers.map(({ allowedModelIds: _, ...p }) =>
      this.workBuddyModelIds && isWorkBuddy(p) ? { ...p, allowedModelIds: this.workBuddyModelIds } : p,
    );
  }

  saveProviders(providers: ProviderConfig[]): void {
    this.setKv('providers', providers.map(({ allowedModelIds: _, ...provider }) => provider));
  }

  private getStoredModels(): ModelConfig[] {
    return (this.getKv<ModelConfig[]>('models') ?? []).map(clearPlaceholderPrices);
  }

  getModels(): ModelConfig[] {
    const models = this.getStoredModels();
    const providers = new Map(this.getProviders().map(p => [p.id, p]));
    // Earlier catalog entries predate image support. Resolve the same
    // capabilities as a fresh sync, without modifying a user's saved models.
    return models.filter(m => modelAllowed(providers.get(m.providerId), m.modelId)).map(m =>
      m.modelId === 'deepseek-flash' && isDirectDeepSeek(providers.get(m.providerId))
        ? { ...m, capabilities: { ...m.capabilities, reasoning: true, vision: true } }
        : m);
  }

  saveModels(models: ModelConfig[]): void {
    const next = new Map(models.map(m => [m.id, modelVersion(m)]));
    this.db.exec('SAVEPOINT model_catalog');
    try {
      for (const m of this.getStoredModels()) {
        const old = modelVersion(m);
        if (next.get(m.id)===old) continue;
        const rows = this.db.prepare('SELECT action_skill,score_json FROM model_skill_scores WHERE model_id=?').all(m.id);
        if (rows.length) this.setKv('scores-before-version/' + m.id + '/' + old + '/' + Date.now(),rows);
        this.db.prepare('DELETE FROM model_skill_scores WHERE model_id=?').run(m.id);
        const last=this.db.prepare('SELECT MAX(id) AS id FROM model_action_events WHERE model_id=?').get(m.id);
        this.setKv('score-cutoff/'+m.id,Number(last?.id ?? 0));
      }
      this.setKv('models', models);
      this.db.exec('RELEASE model_catalog');
    } catch(error) {
      this.db.exec('ROLLBACK TO model_catalog; RELEASE model_catalog');
      throw error;
    }
  }

  // The client only sees the filtered catalog. Keep the rest unless its provider was removed.
  saveVisibleModels(models: ModelConfig[]): void {
    const providers = new Map(this.getProviders().map(p => [p.id, p]));
    const updates = new Map(models.map(m => [m.id, m]));
    const merged: ModelConfig[] = [];
    for (const old of this.getStoredModels()) {
      const edited = updates.get(old.id);
      if (!modelAllowed(providers.get(old.providerId), old.modelId)) merged.push(old);
      else if (edited) merged.push(edited);
      updates.delete(old.id);
    }
    this.saveModels([...merged, ...updates.values()]);
  }

  getRigSlots(): Record<AnatomicalSlotId, RigSlotAssignment> {
    return (
      this.getKv<Record<AnatomicalSlotId, RigSlotAssignment>>('rig_slots') ??
      createEmptyRig()
    );
  }

  saveRigSlots(rigSlots: Record<AnatomicalSlotId, RigSlotAssignment>): void {
    this.setKv('rig_slots', rigSlots);
  }

  getPolicyRules(): PolicyRuleItem[] {
    return this.getKv<PolicyRuleItem[]>('policy_rules') ?? INITIAL_POLICY_RULES;
  }

  savePolicyRules(rules: PolicyRuleItem[]): void {
    this.setKv('policy_rules', rules);
  }

  getBenchmarks(): BenchmarkRow[] {
    return this.getKv<BenchmarkRow[]>('benchmarks') ?? [];
  }

  saveBenchmarks(rows: BenchmarkRow[]): void {
    this.setKv('benchmarks', cleanBenchmarks(rows));
  }

  getSettings(): AppSettings {
    const stored = this.getKv<AppSettings>('settings');
    if (stored) return isPermissionTier(stored.activePermissionTier) ? stored : { ...stored, activePermissionTier:'review' };
    return { mode:'frankenstein', activePermissionTier:'sandbox', activePresetId:ASSEMBLY_PRESET_ID,
      activeTaskId:'', workspacePath:process.cwd() };
  }

  saveSettings(patch: Partial<AppSettings>): AppSettings {
    const next = { ...this.getSettings(), ...patch };
    if (!isPermissionTier(next.activePermissionTier)) throw new Error('无效的权限级别');
    this.setKv('settings', next);
    return next;
  }

  // A cancellation removes the recovery cursor. Retain the billing verdict
  // independently, including old cancelled tasks loaded from disk.
  private withBilling(task:TaskRecord) {
    const b=task.runtime;
    if(b?.channel&&(b.state==='Cancelled'||b.state==='Failed')&&b.channel.unresolvedModel===undefined&&this.runs)
      b.channel.unresolvedModel=this.runs.unknown(b.runId).some(key=>key.startsWith('model/'));
    return task;
  }

  getTasks(): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT record_json FROM tasks ORDER BY updated_at DESC')
      .all() as { record_json: string }[];
    return rows.map((r) => this.withBilling(cleanLocalSummaries(JSON.parse(r.record_json) as TaskRecord)));
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.db
      .prepare('SELECT record_json FROM tasks WHERE id = ?')
      .get(taskId) as { record_json: string } | undefined;
    return row ? this.withBilling(cleanLocalSummaries(JSON.parse(row.record_json) as TaskRecord)) : null;
  }

  saveTask(task: TaskRecord): void {
    this.withBilling(task);
    const now = new Date().toISOString();
    const result = this.db
      .prepare(
        `INSERT INTO tasks (id, mode, state, record_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           mode = excluded.mode,
           state = excluded.state,
           record_json = excluded.record_json,
           updated_at = excluded.updated_at
         WHERE NOT EXISTS (SELECT 1 FROM run_events WHERE task_id = excluded.id)
           OR EXISTS (SELECT 1 FROM run_events WHERE task_id = excluded.id
             AND run_id = json_extract(excluded.record_json, '$.runtime.runId')
             AND seq = json_extract(excluded.record_json, '$.runtime.seq')
             AND seq = (SELECT MAX(seq) FROM run_events WHERE task_id = excluded.id))`,
      )
      .run(task.id, task.mode, task.state, JSON.stringify(task), now);
    if (!result.changes) throw new Error('运行版本已过期，拒绝覆盖');
  }

  appendAuditEvent(taskId: string, ev: LedgerEvent): void {
    this.db
      .prepare(
        `INSERT INTO audit_events (task_id, seq, actor, model, event_type, detail, tokens, cost_cny, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        taskId,
        ev.seq,
        ev.actor,
        ev.model,
        ev.type,
        ev.detail,
        ev.tokens,
        ev.costCny,
        new Date().toISOString(),
      );
  }

  getProjectRoleMemories(workspacePath: string): Record<string, RoleMemoryBucket> {
    const resolved = path.resolve(workspacePath);
    const rows = this.db
      .prepare('SELECT role_key, bucket_json FROM project_role_memories WHERE workspace_path = ?')
      .all(resolved) as { role_key: string; bucket_json: string }[];
    const result: Record<string, RoleMemoryBucket> = {};
    for (const row of rows) {
      try {
        result[row.role_key] = JSON.parse(row.bucket_json) as RoleMemoryBucket;
      } catch {
        // Ignore malformed memory row
      }
    }
    return result;
  }

  saveProjectRoleMemory(workspacePath: string, bucket: RoleMemoryBucket): void {
    const resolved = path.resolve(workspacePath);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO project_role_memories (workspace_path, role_key, bucket_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(workspace_path, role_key) DO UPDATE SET
           bucket_json = excluded.bucket_json,
           updated_at = excluded.updated_at`,
      )
      .run(resolved, bucket.roleKey, JSON.stringify(bucket), now);
  }

  clearProjectRoleMemory(workspacePath: string, roleKey?: string): void {
    const resolved = path.resolve(workspacePath);
    if (roleKey) {
      this.db
        .prepare('DELETE FROM project_role_memories WHERE workspace_path = ? AND role_key = ?')
        .run(resolved, roleKey);
    } else {
      this.db
        .prepare('DELETE FROM project_role_memories WHERE workspace_path = ?')
        .run(resolved);
    }
  }

  getRawModelSkillScores(project?: string): Record<string, Partial<Record<ActionSkillId, ActionSkillScore>>> {
    if (project) return this.knowledge.scores(project,this.getModels());
    const rows = this.db
      .prepare('SELECT model_id, action_skill, score_json FROM model_skill_scores')
      .all() as { model_id: string; action_skill: string; score_json: string }[];
    const result: Record<string, Partial<Record<ActionSkillId, ActionSkillScore>>> = {};
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.score_json) as ActionSkillScore;
        // Older score JSON has no token average. Reuse the most recent measured waves.
        if (parsed.avgTokens === undefined && parsed.sampleCount > 0) {
          const history = this.db.prepare(
            `SELECT AVG(tokens) AS avgTokens FROM (
              SELECT tokens FROM model_action_events WHERE model_id = ? AND action_skill = ? AND id > ?
              ORDER BY id DESC LIMIT 8
            )`,
          ).get(row.model_id, row.action_skill, this.getKv<number>('score-cutoff/'+row.model_id) ?? 0) as { avgTokens: number | null };
          if (history.avgTokens !== null) parsed.avgTokens = Math.round(history.avgTokens);
        }
        if (!result[row.model_id]) result[row.model_id] = {};
        result[row.model_id][row.action_skill as ActionSkillId] = parsed;
      } catch {
        // Ignore malformed score row
      }
    }
    return result;
  }

  saveModelSkillScore(modelId: string, skillScore: ActionSkillScore): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO model_skill_scores (model_id, action_skill, score_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(model_id, action_skill) DO UPDATE SET
           score_json = excluded.score_json,
           updated_at = excluded.updated_at`,
      )
      .run(modelId, skillScore.skillId, JSON.stringify(skillScore), now);
  }

  appendModelActionEvent(ev: {
    taskId: string;
    turn: number;
    modelId: string;
    slotId: string;
    actionSkill: ActionSkillId;
    objectiveScore: number;
    llmReviewScore: number | null;
    finalScore: number;
    toolSuccessRate: number;
    tokens: number;
    latencyMs: number;
    costCny: number;
    detail: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO model_action_events (
          task_id, turn, model_id, slot_id, action_skill,
          objective_score, llm_review_score, final_score, tool_success_rate,
          tokens, latency_ms, cost_cny, detail, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ev.taskId,
        ev.turn,
        ev.modelId,
        ev.slotId,
        ev.actionSkill,
        ev.objectiveScore,
        ev.llmReviewScore,
        ev.finalScore,
        ev.toolSuccessRate,
        ev.tokens,
        ev.latencyMs,
        ev.costCny,
        ev.detail,
        new Date().toISOString(),
      );
  }

  getModelActionEvents(modelId?: string, limit = 50): {
    id: number;
    taskId: string;
    turn: number;
    modelId: string;
    slotId: string;
    actionSkill: ActionSkillId;
    objectiveScore: number;
    llmReviewScore: number | null;
    finalScore: number;
    toolSuccessRate: number;
    tokens: number;
    latencyMs: number;
    costCny: number;
    detail: string;
    createdAt: string;
  }[] {
    const rows = (
      modelId
        ? this.db
            .prepare(
              'SELECT * FROM model_action_events WHERE model_id = ? ORDER BY id DESC LIMIT ?',
            )
            .all(modelId, limit)
        : this.db
            .prepare('SELECT * FROM model_action_events ORDER BY id DESC LIMIT ?')
            .all(limit)
    ) as {
      id: number;
      task_id: string;
      turn: number;
      model_id: string;
      slot_id: string;
      action_skill: string;
      objective_score: number;
      llm_review_score: number | null;
      final_score: number;
      tool_success_rate: number;
      tokens: number;
      latency_ms: number;
      cost_cny: number;
      detail: string;
      created_at: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      turn: r.turn,
      modelId: r.model_id,
      slotId: r.slot_id,
      actionSkill: r.action_skill as ActionSkillId,
      objectiveScore: r.objective_score,
      llmReviewScore: r.llm_review_score,
      finalScore: r.final_score,
      toolSuccessRate: r.tool_success_rate,
      tokens: r.tokens,
      latencyMs: r.latency_ms,
      costCny: r.cost_cny,
      detail: r.detail,
      createdAt: r.created_at,
    }));
  }

  resetModelSkillScores(modelId?: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (modelId) {
        this.db.prepare('DELETE FROM project_scores WHERE model = ?').run(modelId);
        this.db.prepare('DELETE FROM model_skill_scores WHERE model_id = ?').run(modelId);
        this.db.prepare('DELETE FROM model_action_events WHERE model_id = ?').run(modelId);
      } else {
        this.db.prepare('DELETE FROM project_scores').run();
        this.db.prepare('DELETE FROM model_skill_scores').run();
        this.db.prepare('DELETE FROM model_action_events').run();
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.runs.close();
    this.db.close();
  }
}
