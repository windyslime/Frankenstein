import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ASSEMBLY_PRESET_ID,
  createEmptyRig,
} from '../src/data/anatomicalSlots';
import { INITIAL_POLICY_RULES } from '../src/data/initialPolicies';
import { cleanBenchmarks, cleanCatalog, cleanTask } from '../src/data/legacyData';
import { INITIAL_PROVIDERS } from '../src/data/initialProviders';
import { isWorkBuddy, modelAllowed } from '../src/services/workbuddy';
import type {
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

export class FrankensteinDatabase {
  public readonly dataDir: string;
  public readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dataDir?: string, defaultWorkspace?: string, private readonly workBuddyModelIds?: readonly string[]) {
    this.dataDir =
      dataDir ||
      process.env.FRANKENSTEIN_DATA_DIR ||
      path.join(os.homedir(), '.frankenstein');
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.dbPath = path.join(this.dataDir, 'frankenstein.db');
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
    this.seedIfEmpty(defaultWorkspace || process.cwd());
    this.removeStarterData();
    this.migrateModelCapabilities();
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
          this.db.prepare('DELETE FROM tasks WHERE id = ?').run(task.id);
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
    return this.getKv<ModelConfig[]>('models') ?? [];
  }

  getModels(): ModelConfig[] {
    const models = this.getStoredModels();
    if (!this.workBuddyModelIds) return models;
    const providers = new Map(this.getProviders().map(p => [p.id, p]));
    return models.filter(m => modelAllowed(providers.get(m.providerId), m.modelId));
  }

  saveModels(models: ModelConfig[]): void {
    this.setKv('models', models);
  }

  // The client only sees the filtered catalog. Keep the rest unless its provider was removed.
  saveVisibleModels(models: ModelConfig[]): void {
    if (!this.workBuddyModelIds) return this.saveModels(models);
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

  getSettings(): AppSettings {
    return (
      this.getKv<AppSettings>('settings') ?? {
        mode: 'frankenstein',
        activePermissionTier: 'sandbox',
        activePresetId: ASSEMBLY_PRESET_ID,
        activeTaskId: '',
        workspacePath: process.cwd(),
      }
    );
  }

  saveSettings(patch: Partial<AppSettings>): AppSettings {
    const next = { ...this.getSettings(), ...patch };
    this.setKv('settings', next);
    return next;
  }

  getTasks(): TaskRecord[] {
    const rows = this.db
      .prepare('SELECT record_json FROM tasks ORDER BY updated_at DESC')
      .all() as { record_json: string }[];
    return rows.map((r) => JSON.parse(r.record_json) as TaskRecord);
  }

  getTask(taskId: string): TaskRecord | null {
    const row = this.db
      .prepare('SELECT record_json FROM tasks WHERE id = ?')
      .get(taskId) as { record_json: string } | undefined;
    return row ? (JSON.parse(row.record_json) as TaskRecord) : null;
  }

  saveTask(task: TaskRecord): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO tasks (id, mode, state, record_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           mode = excluded.mode,
           state = excluded.state,
           record_json = excluded.record_json,
           updated_at = excluded.updated_at`,
      )
      .run(task.id, task.mode, task.state, JSON.stringify(task), now);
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

  close(): void {
    this.db.close();
  }
}
