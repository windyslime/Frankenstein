#!/usr/bin/env node
// Operator maintenance CLI for the workflowVersion 1 -> 2 task migration,
// per-task rollback, and full-database backup/restore.
//
// This module opens SQLite directly and deliberately never constructs
// FrankensteinDatabase: its constructor runs RunStore.migrate() and
// RunStore.interruptAbandoned() on open, which would defeat a read-only status
// preview and make per-task rollback unstable. Mutations reuse
// RunStore.migrate()/RunStore.rollback() from server/runStore.ts.
//
// Run through `pnpm migrate -- <command> ...` (see package.json). It makes no
// network calls, never starts the daemon, and never dispatches a model call.
// Stop every engine before running apply / rollback / restore; `--confirm`
// asserts that condition.

import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { RunStore } from '../../server/runStore';

export class MigrationCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationCliError';
  }
}

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
}

type Options = Record<string, string | true>;
type SidecarSuffix = '-wal' | '-shm' | '-journal';

const SIDECAR_SUFFIXES: readonly SidecarSuffix[] = ['-wal', '-shm', '-journal'];
const MAX_IDS_IN_NOTE = 20;

const USAGE = [
  'Frankenstein 迁移运维 CLI（直接操作已停止的 SQLite 数据库，不构造 FrankensteinDatabase）',
  '',
  '  status   --db <frankenstein.db> [--json]',
  '  apply    --db <frankenstein.db> --confirm [--backup-out <file>] [--json]',
  '  rollback --db <frankenstein.db> --task-id <id> --confirm [--json]',
  '  backup   --db <frankenstein.db> --out <file> [--json]',
  '  restore  --db <frankenstein.db> --backup <file> --confirm [--sha256 <hex>] [--json]',
  '',
  '--db 是 frankenstein.db 文件路径（不是数据目录）。执行 apply / rollback / restore 前必须停止所有',
  'Frankenstein 引擎并确认没有其他进程写这个库；这些命令会先要求 --confirm，且不会自动运行守护进程。',
  'apply 默认在 <db 所在目录>/backups/ 下写 VACUUM INTO 迁移前备份 + .sha256 摘要；写备份失败会中止迁移。',
  'apply 永不覆盖已有备份；rollback 不是稳定回滚（下次正常启动会重新迁移）；稳定回滚请停库后 restore 备份。',
  'backup 不覆盖已有文件；restore 在目标存在时要求目标仍是可识别的 Frankenstein 库，并处理 WAL/SHM。',
  '',
  '所有命令不会调用任何模型或网络服务。',
].join('\n');

const stdio: CliIo = {
  out: line => { process.stdout.write(line + '\n'); },
  err: line => { process.stderr.write(line + '\n'); },
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shortList(ids: string[]): string {
  return ids.length <= MAX_IDS_IN_NOTE
    ? ids.join(', ')
    : ids.slice(0, MAX_IDS_IN_NOTE).join(', ') + ` …（共 ${ids.length} 个）`;
}

function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function isLegacyVersion(value: unknown): boolean {
  // Matches RunStore.migrate()'s predicate: json_extract(record_json,
  // '$.workflowVersion') IS NULL OR = 1 (JSON true decodes to SQLite 1).
  return value === undefined || value === null || value === 1 || value === true;
}

function sidecarPresence(dbPath: string): { wal: boolean; shm: boolean; journal: boolean } {
  return {
    wal: fs.existsSync(dbPath + '-wal'),
    shm: fs.existsSync(dbPath + '-shm'),
    journal: fs.existsSync(dbPath + '-journal'),
  };
}

function assertDatabaseFile(dbPathInput: string): string {
  if (!dbPathInput || !dbPathInput.trim()) throw new MigrationCliError('缺少 --db <frankenstein.db>');
  const dbPath = path.resolve(dbPathInput);
  let stat: fs.Stats;
  try { stat = fs.lstatSync(dbPath); }
  catch { throw new MigrationCliError(`数据库不存在：${dbPath}`); }
  if (stat.isSymbolicLink())
    throw new MigrationCliError(`--db 不能是符号链接，请指定真实数据库路径：${dbPath}`);
  if (stat.isDirectory())
    throw new MigrationCliError(`--db 必须指向 frankenstein.db 文件，而不是目录：${dbPath}`);
  if (!stat.isFile()) throw new MigrationCliError(`--db 不是普通文件：${dbPath}`);
  return dbPath;
}

function tableNames(db: DatabaseSync): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as unknown as { name: string }[];
  return new Set(rows.map(row => String(row.name)));
}

function tableColumns(db: DatabaseSync, table: 'tasks' | 'task_migrations'): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[];
  return rows.map(row => String(row.name));
}

// Reject anything that is not a recognizable Frankenstein database instead of
// creating tables or migrating a foreign schema. A pre-vNext database is fine:
// task_migrations may be absent and is created later by RunStore.
function validateFrankensteinDb(db: DatabaseSync, label: string): Set<string> {
  let tables: Set<string>;
  try { tables = tableNames(db); }
  catch (error) { throw new MigrationCliError(`${label} 不是可读取的 SQLite 数据库：${errorMessage(error)}`); }
  if (!tables.has('tasks')) throw new MigrationCliError(`${label} 不是 Frankenstein 数据库：缺少 tasks 表`);
  const columns = tableColumns(db, 'tasks');
  for (const column of ['id', 'record_json'])
    if (!columns.includes(column))
      throw new MigrationCliError(`${label} 不是 Frankenstein 数据库：tasks 表缺少 ${column} 列`);
  if (tables.has('task_migrations')) {
    const migrationColumns = tableColumns(db, 'task_migrations');
    for (const column of ['task_id', 'original', 'migrated'])
      if (!migrationColumns.includes(column))
        throw new MigrationCliError(`${label} 的 task_migrations 表结构不兼容：缺少 ${column} 列`);
  }
  return tables;
}

function assertIntegrity(db: DatabaseSync, label: string): void {
  let rows: { integrity_check: string }[];
  try { rows = db.prepare('PRAGMA integrity_check').all() as unknown as { integrity_check: string }[]; }
  catch (error) { throw new MigrationCliError(`${label} 无法执行 integrity_check：${errorMessage(error)}`); }
  const results = rows.map(row => String(row.integrity_check));
  if (results.length !== 1 || results[0] !== 'ok')
    throw new MigrationCliError(`${label} 完整性检查失败：${results.slice(0, 5).join('; ') || '(无结果)'}`);
}

// A read-only SQLite connection to a WAL-mode database creates a -shm file and
// an empty -wal file next to it. Remember whether they existed before opening,
// then remove only the ones this call created so `status`/`backup` do not leave
// directory side effects on a cleanly stopped database. Pre-existing sidecars
// may belong to another connection and are never touched.
function cleanupReadOnlySidecars(dbPath: string, before: Record<SidecarSuffix, boolean>): void {
  if (before['-wal'] || before['-shm']) return;
  const wal = dbPath + '-wal';
  const shm = dbPath + '-shm';
  try {
    if (fs.existsSync(wal) && fs.statSync(wal).size > 0) return;
    if (fs.existsSync(wal)) fs.unlinkSync(wal);
    if (fs.existsSync(shm)) fs.unlinkSync(shm);
  } catch { /* best effort: read-only work never modified the database */ }
}

function withReadOnlyDatabase<T>(dbPath: string, work: (db: DatabaseSync) => T): T {
  const before = Object.fromEntries(
    SIDECAR_SUFFIXES.map(suffix => [suffix, fs.existsSync(dbPath + suffix)]),
  ) as Record<SidecarSuffix, boolean>;
  let db: DatabaseSync;
  try { db = new DatabaseSync(dbPath, { readOnly: true }); }
  catch (error) { throw new MigrationCliError(`无法以只读方式打开数据库 ${dbPath}：${errorMessage(error)}`); }
  try { return work(db); }
  finally {
    try { db.close(); } catch { /* ignore */ }
    cleanupReadOnlySidecars(dbPath, before);
  }
}

// Writable maintenance connections wait briefly for a lock instead of failing
// immediately; this does not change any persistent database setting.
function openWritable(dbPath: string): DatabaseSync {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 5000');
    return db;
  } catch (error) {
    try { db?.close(); } catch { /* ignore */ }
    throw new MigrationCliError(`无法以读写方式打开数据库 ${dbPath}：${errorMessage(error)}`);
  }
}

// Refuse to migrate/roll back while another connection still holds a WAL-mode
// database open. SQLite keeps -wal/-shm while any connection is attached, so
// after a data-preserving TRUNCATE checkpoint we close our probe and treat any
// remaining sidecar as a live writer/reader. A crashed writer's leftover WAL
// is checkpointed and removed here, so apply/rollback can still operate on a
// legitimately stopped database. Non-WAL databases cannot be probed this way.
function ensureDatabaseStopped(dbPath: string, command: string): void {
  const db = openWritable(dbPath);
  try {
    validateFrankensteinDb(db, '目标数据库');
    const modeRow = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    const mode = String(modeRow?.journal_mode ?? '').toLowerCase();
    if (mode === 'wal') {
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
        { busy?: number; log?: number; checkpointed?: number } | undefined;
      if (Number(checkpoint?.busy ?? 1) !== 0)
        throw new MigrationCliError(`${command} 已中止：目标数据库仍被占用（WAL checkpoint 报告 busy）。请停止所有引擎/连接后重试。`);
    }
  } finally { db.close(); }
  const remaining = SIDECAR_SUFFIXES.filter(suffix => fs.existsSync(dbPath + suffix));
  if (remaining.length)
    throw new MigrationCliError(`${command} 已中止：关闭检查连接后目标数据库旁仍存在 ${remaining.join('、')} 文件，可能有其他引擎仍打开该库。请停止所有进程后重试。`);
}

function inspectTaskCounts(db: DatabaseSync): { taskCount: number; legacyCount: number } {
  const rows = db.prepare('SELECT record_json FROM tasks').all() as unknown as { record_json: string }[];
  let legacyCount = 0;
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.record_json);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) &&
          isLegacyVersion((parsed as Record<string, unknown>).workflowVersion)) legacyCount += 1;
    } catch { /* unreadable rows are reported by previewMigration */ }
  }
  return { taskCount: rows.length, legacyCount };
}

function countRunOwners(db: DatabaseSync, tables: Set<string>): number {
  if (!tables.has('run_owners')) return 0;
  try {
    const row = db.prepare('SELECT count(*) AS count FROM run_owners').get() as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  } catch { return 0; }
}

function assertAvailableOutput(outPath: string, label: string): void {
  const occupied = ['', '-wal', '-shm', '-journal', '.sha256']
    .map(suffix => outPath + suffix)
    .filter(file => fs.existsSync(file));
  if (occupied.length)
    throw new MigrationCliError(`${label} 已存在，拒绝覆盖：${occupied[0]}（请换一个新路径，或先由人工移走旧文件）`);
}

function stampForFile(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function defaultMigrationBackupPath(dbPath: string): string {
  const stem = path.basename(dbPath, path.extname(dbPath)) || 'frankenstein';
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = path.join(
      path.dirname(dbPath), 'backups',
      `${stem}.pre-migrate-${stampForFile()}-${randomBytes(3).toString('hex')}.db`,
    );
    if (!fs.existsSync(candidate) && !fs.existsSync(candidate + '.sha256')) return candidate;
  }
  throw new MigrationCliError('无法生成不冲突的默认备份文件名；请用 --backup-out 指定路径');
}

export type TaskStateInDb =
  | 'legacy'
  | 'migrated-rollbackable'
  | 'migrated-edited'
  | 'rolled-back'
  | 'other'
  | 'unreadable';

export interface TaskMigrationEntry {
  id: string;
  state: TaskStateInDb;
  workflowVersion: unknown;
  running: boolean;
}

export interface MigrationPreview {
  db: string;
  sqliteVersion: string;
  taskCount: number;
  entries: TaskMigrationEntry[];
  legacy: { count: number; ids: string[]; runningIds: string[] };
  migrated: {
    count: number;
    ids: string[];
    rollbackableIds: string[];
    notRollbackableIds: string[];
    editedIds: string[];
    rolledBackIds: string[];
  };
  other: { count: number; ids: string[] };
  unreadableIds: string[];
  migrationRows: number;
  orphanMigrationIds: string[];
  hasTaskMigrations: boolean;
  runOwners: number;
  files: { wal: boolean; shm: boolean; journal: boolean };
  riskNotes: string[];
}

export function previewMigration(dbPathInput: string): MigrationPreview {
  const dbPath = assertDatabaseFile(dbPathInput);
  const files = sidecarPresence(dbPath);
  return withReadOnlyDatabase(dbPath, db => {
    const tables = validateFrankensteinDb(db, dbPath);
    let sqliteVersion = 'unknown';
    try {
      const row = db.prepare('SELECT sqlite_version() AS version').get() as { version?: string } | undefined;
      if (row?.version) sqliteVersion = String(row.version);
    } catch { /* reported as unknown; schema validation already ran */ }

    const rows = db.prepare('SELECT id, record_json FROM tasks ORDER BY id').all() as unknown as
      { id: string; record_json: string }[];
    const migrations = tables.has('task_migrations')
      ? db.prepare('SELECT task_id, original, migrated FROM task_migrations').all() as unknown as
        { task_id: string; original: string; migrated: string }[]
      : [];
    const migrationByTask = new Map(migrations.map(row => [
      String(row.task_id), { original: String(row.original), migrated: String(row.migrated) },
    ]));
    const taskIds = new Set(rows.map(row => String(row.id)));
    const runOwners = countRunOwners(db, tables);

    const entries: TaskMigrationEntry[] = [];
    const legacyIds: string[] = [];
    const legacyRunningIds: string[] = [];
    const otherIds: string[] = [];
    const unreadableIds: string[] = [];
    const migratedIds: string[] = [];
    const rollbackableIds: string[] = [];
    const rolledBackIds: string[] = [];
    const editedIds: string[] = [];

    for (const row of rows) {
      const id = String(row.id);
      let task: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(row.record_json);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          throw new Error('record_json 不是 JSON 对象');
        task = parsed as Record<string, unknown>;
      } catch {
        unreadableIds.push(id);
        entries.push({ id, state: 'unreadable', workflowVersion: null, running: false });
        continue;
      }
      const version = task.workflowVersion;
      const legacy = isLegacyVersion(version);
      const running = task.running === true || task.running === 1;
      const migration = migrationByTask.get(id);
      let state: TaskStateInDb;
      if (migration) {
        migratedIds.push(id);
        if (row.record_json === migration.migrated) {
          state = 'migrated-rollbackable';
          rollbackableIds.push(id);
        } else if (row.record_json === migration.original) {
          state = 'rolled-back';
          rolledBackIds.push(id);
        } else {
          state = legacy ? 'legacy' : 'migrated-edited';
          editedIds.push(id);
        }
      } else if (legacy) state = 'legacy';
      else state = 'other';
      if (legacy) {
        legacyIds.push(id);
        if (running) legacyRunningIds.push(id);
      }
      if (state === 'other') otherIds.push(id);
      entries.push({ id, state, workflowVersion: version ?? null, running });
    }

    const orphanMigrationIds = [...migrationByTask.keys()].filter(id => !taskIds.has(id)).sort();
    const notRollbackableIds = migratedIds.filter(id => !rollbackableIds.includes(id));

    const riskNotes: string[] = [
      'status 是只读快照；apply / rollback / restore 前必须停止所有 Frankenstein 引擎，并确认没有其他进程在写这个数据库。',
      '单任务回滚不是稳定回滚：RunStore.rollback 只还原 tasks.record_json，且只在记录仍严格等于 task_migrations.migrated 时成功；下一次正常启动的 FrankensteinDatabase 构造器会再次运行 migrate()，把已回滚的 legacy 记录重新迁为 v2。稳定回滚只能停库后用 restore 恢复迁移前整库备份。',
    ];
    if (legacyIds.length)
      riskNotes.push(`apply 会迁移 ${legacyIds.length} 个 legacy 任务（workflowVersion 缺失/null/1）：${shortList(legacyIds)}。`);
    if (legacyRunningIds.length)
      riskNotes.push(`有 ${legacyRunningIds.length} 个 legacy 任务 running=1（${shortList(legacyRunningIds)}）：正常启动时 RunStore.interruptAbandoned() 会把它们标为 Paused/recovery，不能自动续跑；不要把它们当作可自动恢复的任务。`);
    if (rollbackableIds.length)
      riskNotes.push(`有 ${rollbackableIds.length} 个已迁移任务当前可被 RunStore.rollback 精确回滚（${shortList(rollbackableIds)}）；该回滚在下次正常启动后会被再次迁移，只能当作立即的临时操作。`);
    if (editedIds.length)
      riskNotes.push(`有 ${editedIds.length} 个已迁移任务已有后续修改（record_json 既不等于 migrated 也不等于 original）：${shortList(editedIds)}。RunStore.rollback 会拒绝它们并保留后续工作。`);
    if (rolledBackIds.length)
      riskNotes.push(`有 ${rolledBackIds.length} 个任务当前是单任务回滚后的 legacy 记录（${shortList(rolledBackIds)}）：它们仍会被 apply / 正常启动再次迁移，不是稳定回滚。`);
    if (orphanMigrationIds.length)
      riskNotes.push(`task_migrations 有 ${orphanMigrationIds.length} 条找不到对应任务的孤立记录：${shortList(orphanMigrationIds)}。`);
    if (unreadableIds.length)
      riskNotes.push(`有 ${unreadableIds.length} 条 tasks.record_json 无法解析为 JSON 对象（${shortList(unreadableIds)}）：RunStore.migrate 会在 JSON.parse 处抛错并整体回滚，apply 会被拒绝。`);
    if (!tables.has('task_migrations') && legacyIds.length)
      riskNotes.push('当前库还没有 task_migrations 表（升级前状态）：apply 会由 RunStore 构造器建表，并先写迁移前备份；status 本身不会创建任何表。');
    if (files.wal || files.shm || files.journal) {
      const present = [files.wal ? '-wal' : '', files.shm ? '-shm' : '', files.journal ? '-journal' : ''].filter(Boolean);
      riskNotes.push(`数据库旁存在 ${present.join('、')} 文件：可能有引擎仍在打开该库，或上次异常退出残留；status 只是只读快照，变更前请确认进程已全部停止。`);
    }
    if (runOwners > 0)
      riskNotes.push(`run_owners 有 ${runOwners} 条租约记录：可能仍有引擎在运行，或上次异常退出残留；不要在引擎运行时执行 apply / rollback / restore。`);

    return {
      db: dbPath,
      sqliteVersion,
      taskCount: rows.length,
      entries,
      legacy: { count: legacyIds.length, ids: legacyIds, runningIds: legacyRunningIds },
      migrated: {
        count: migratedIds.length,
        ids: migratedIds,
        rollbackableIds,
        notRollbackableIds,
        editedIds,
        rolledBackIds,
      },
      other: { count: otherIds.length, ids: otherIds },
      unreadableIds,
      migrationRows: migrations.length,
      orphanMigrationIds,
      hasTaskMigrations: tables.has('task_migrations'),
      runOwners,
      files,
      riskNotes,
    } satisfies MigrationPreview;
  });
}

interface BackupFileInfo {
  path: string;
  sha256: string;
  sha256File: string;
  bytes: number;
  taskCount: number;
  legacyCount: number;
}

// VACUUM INTO produces a consistent, self-contained (journal_mode=delete) copy
// that includes committed WAL frames, without modifying the source database.
// It is verified (integrity_check + schema + counts + sha256) before the final
// rename, so a partial/corrupt backup is never reported as a backup.
function createVacuumBackup(db: DatabaseSync, outPath: string): BackupFileInfo {
  assertAvailableOutput(outPath, '备份输出');
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const temp = `${outPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  if (fs.existsSync(temp)) throw new MigrationCliError('临时备份文件已存在：' + temp);
  let verified: { taskCount: number; legacyCount: number; sha256: string };
  try {
    db.prepare('VACUUM INTO ?').run(temp);
    verified = withReadOnlyDatabase(temp, backupDb => {
      assertIntegrity(backupDb, '备份文件');
      validateFrankensteinDb(backupDb, '备份文件');
      return { ...inspectTaskCounts(backupDb), sha256: sha256File(temp) };
    });
    for (const suffix of SIDECAR_SUFFIXES)
      if (fs.existsSync(temp + suffix))
        throw new MigrationCliError(`VACUUM INTO 输出意外带有 ${suffix} 旁路文件：${temp}`);
  } catch (error) {
    for (const leftover of [temp, temp + '-wal', temp + '-shm', temp + '-journal', temp + '.sha256']) {
      try { if (fs.existsSync(leftover)) fs.unlinkSync(leftover); } catch { /* best effort */ }
    }
    throw error instanceof MigrationCliError ? error : new MigrationCliError(`创建备份失败：${errorMessage(error)}`);
  }
  try {
    fs.linkSync(temp, outPath);
    fs.unlinkSync(temp);
  } catch (error) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* best effort */ }
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST') {
      throw new MigrationCliError(`备份输出已存在（拒绝覆盖）：${outPath}`);
    }
    throw new MigrationCliError(`无法把备份移动到 ${outPath}：${errorMessage(error)}`);
  }
  const sidecarPath = outPath + '.sha256';
  try { fs.writeFileSync(sidecarPath, `${verified.sha256}  ${path.basename(outPath)}\n`, { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    throw new MigrationCliError(`备份已写入 ${outPath}，但无法写摘要文件 ${sidecarPath}：${errorMessage(error)}（请用 --sha256 ${verified.sha256} 手工核对）`);
  }
  return {
    path: outPath,
    sha256: verified.sha256,
    sha256File: sidecarPath,
    bytes: fs.statSync(outPath).size,
    taskCount: verified.taskCount,
    legacyCount: verified.legacyCount,
  };
}

export interface BackupResult {
  db: string;
  out: string;
  sha256: string;
  sha256File: string;
  bytes: number;
  taskCount: number;
  legacyCount: number;
  warnings: string[];
}

export function backupDatabase(dbPathInput: string, outInput: string): BackupResult {
  if (!outInput || !outInput.trim()) throw new MigrationCliError('缺少 --out <backup.db>');
  const dbPath = assertDatabaseFile(dbPathInput);
  const outPath = path.resolve(outInput);
  if (outPath === dbPath) throw new MigrationCliError('备份输出不能与源数据库相同：' + outPath);
  assertAvailableOutput(outPath, '备份输出');
  const files = sidecarPresence(dbPath);
  const backup = withReadOnlyDatabase(dbPath, db => {
    validateFrankensteinDb(db, dbPath);
    assertIntegrity(db, '源数据库');
    return createVacuumBackup(db, outPath);
  });
  const warnings: string[] = [];
  if (files.wal || files.shm || files.journal)
    warnings.push('备份时源库旁存在 WAL/SHM/journal 文件：VACUUM INTO 读取一致的已提交快照；若仍有引擎在运行，请停止后重新备份。');
  return {
    db: dbPath,
    out: backup.path,
    sha256: backup.sha256,
    sha256File: backup.sha256File,
    bytes: backup.bytes,
    taskCount: backup.taskCount,
    legacyCount: backup.legacyCount,
    warnings,
  };
}

export interface BackupSummary {
  path: string;
  sha256: string;
  sha256File: string;
  bytes: number;
}

export interface ApplyOptions {
  confirm?: boolean;
  backupOut?: string;
}

export interface ApplyResult {
  db: string;
  noOp: boolean;
  migrated: number;
  ids: string[];
  backup: BackupSummary | null;
  rollbackableIds: string[];
  legacyRemaining: number;
  warnings: string[];
}

function requireConfirm(command: string, confirm: boolean | undefined, consequence: string): void {
  if (confirm !== true)
    throw new MigrationCliError(`${command} 必须显式带 --confirm（${consequence}）`);
}

export function applyMigration(dbPathInput: string, options: ApplyOptions = {}): ApplyResult {
  requireConfirm('apply', options.confirm, '确认已停止所有引擎并同意写入迁移');
  const dbPath = assertDatabaseFile(dbPathInput);
  let backupOut: string | undefined;
  if (options.backupOut !== undefined) {
    if (!options.backupOut.trim()) throw new MigrationCliError('--backup-out 不能为空');
    backupOut = path.resolve(options.backupOut);
    if (backupOut === dbPath) throw new MigrationCliError('--backup-out 不能与 --db 相同');
    assertAvailableOutput(backupOut, '--backup-out 备份输出');
  }
  const before = previewMigration(dbPath);
  if (before.unreadableIds.length)
    throw new MigrationCliError(`存在 ${before.unreadableIds.length} 条无法解析为 JSON 对象的 tasks.record_json（${shortList(before.unreadableIds)}）：RunStore.migrate 会整体失败并回滚，已拒绝 apply；未修改数据，也未创建备份。`);
  if (before.legacy.count === 0) {
    return {
      db: dbPath, noOp: true, migrated: 0, ids: [], backup: null,
      rollbackableIds: before.migrated.rollbackableIds, legacyRemaining: 0,
      warnings: [],
    };
  }

  const outPath = backupOut ?? defaultMigrationBackupPath(dbPath);
  const warnings: string[] = [];
  if (before.files.wal || before.files.shm || before.files.journal)
    warnings.push('apply 前检测到 WAL/SHM/journal 旁路文件：如果仍有引擎在运行，请立即停止；当前操作假定数据库已停机。');
  if (before.runOwners > 0)
    warnings.push(`run_owners 有 ${before.runOwners} 条租约记录：可能仍有引擎在运行，或上次异常退出残留；apply 假定数据库已停机。`);

  // Safety: a live WAL connection is detected before any backup/migration write.
  ensureDatabaseStopped(dbPath, 'apply');

  let backup: BackupSummary | null = null;
  let migrated = 0;
  const db = openWritable(dbPath);
  try {
    validateFrankensteinDb(db, dbPath);
    const created = createVacuumBackup(db, outPath);
    if (created.taskCount !== before.taskCount || created.legacyCount !== before.legacy.count)
      throw new MigrationCliError(`备份内容与迁移预览不一致（预览 ${before.taskCount} 个任务 / ${before.legacy.count} 个 legacy；备份 ${created.taskCount} / ${created.legacyCount}）：数据库可能正在被写入。已中止迁移，未修改数据；请检查备份 ${created.path}。`);
    backup = { path: created.path, sha256: created.sha256, sha256File: created.sha256File, bytes: created.bytes };
    const runs = new RunStore(db, () => {
      throw new MigrationCliError('迁移 CLI 只调用 RunStore.migrate()/rollback()，不允许保存任务记录');
    });
    try { migrated = runs.migrate(); }
    finally { runs.close(); }
  } finally {
    db.close();
  }

  const after = previewMigration(dbPath);
  if (migrated !== before.legacy.count)
    warnings.push(`RunStore.migrate() 报告迁移 ${migrated} 个，但迁移前预览有 ${before.legacy.count} 个 legacy 任务；数据库可能在预览后被写入，请以 status 复核。`);
  if (after.legacy.count > 0)
    warnings.push(`迁移后仍有 ${after.legacy.count} 个 legacy 任务（${shortList(after.legacy.ids)}）：请重新运行 status 复核。`);
  if (before.legacy.runningIds.length)
    warnings.push(`本次迁移了 ${before.legacy.runningIds.length} 个 running=1 的 legacy 任务（${shortList(before.legacy.runningIds)}）：下次正常启动时 RunStore.interruptAbandoned() 会把它们标为 Paused/recovery，不能自动续跑；请按中断恢复流程人工核对。`);
  warnings.push('下次正常启动（FrankensteinDatabase 构造器）仍会自动运行 runs.migrate() 与 interruptAbandoned()；对已迁移任务做单任务 rollback 后，启动会再次迁移。稳定回滚请停库后用 restore 恢复刚创建的迁移前备份。');

  return {
    db: dbPath,
    noOp: false,
    migrated,
    ids: before.legacy.ids,
    backup,
    rollbackableIds: after.migrated.rollbackableIds,
    legacyRemaining: after.legacy.count,
    warnings,
  };
}

export interface RollbackOptions {
  confirm?: boolean;
}

export interface RollbackResult {
  db: string;
  taskId: string;
  rolledBack: boolean;
  reason: string | null;
  state: TaskStateInDb | 'missing';
  warnings: string[];
}

export function rollbackTask(dbPathInput: string, taskId: string, options: RollbackOptions = {}): RollbackResult {
  requireConfirm('rollback', options.confirm, '确认已停止所有引擎并同意把该任务写回迁移前记录');
  if (!taskId || !taskId.trim()) throw new MigrationCliError('缺少 --task-id <id>');
  const dbPath = assertDatabaseFile(dbPathInput);
  const before = previewMigration(dbPath);
  const entry = before.entries.find(item => item.id === taskId);
  const state: TaskStateInDb | 'missing' = entry ? entry.state : 'missing';
  const warnings: string[] = [
    '单任务回滚只还原 tasks.record_json；不回滚 run_events、requirements、run_operations、run_data、run_checkpoints、run_owners，也不回滚工作区文件、配置、模型、记忆或策略。',
    '单任务回滚不稳定：RunStore.rollback 成功后该任务回到 legacy 状态，下一次正常启动的 FrankensteinDatabase 构造器会自动 migrate() 把它再次迁为 v2。稳定回滚请在停库后 restore 迁移前整库备份。',
  ];
  if (entry?.running) warnings.push('目标任务当前 running=1：请先确认没有引擎还在运行它。');

  if (!before.hasTaskMigrations) {
    return {
      db: dbPath, taskId, rolledBack: false, state,
      reason: '该数据库没有 task_migrations 表，没有可回滚的迁移记录',
      warnings,
    };
  }
  if (state === 'missing') {
    return { db: dbPath, taskId, rolledBack: false, state, reason: '任务不存在', warnings };
  }
  if (state === 'migrated-edited') {
    return {
      db: dbPath, taskId, rolledBack: false, state,
      reason: '当前记录已有后续修改，不等于迁移后的快照；RunStore.rollback 拒绝丢弃后续工作，任务未改动',
      warnings,
    };
  }
  if (state === 'rolled-back') {
    return {
      db: dbPath, taskId, rolledBack: false, state,
      reason: '该任务当前已是回滚后的 legacy 记录（等待再次迁移），没有严格匹配的 migrated 快照可回滚',
      warnings,
    };
  }

  // Safety: do not roll back a row while another connection holds the DB open.
  ensureDatabaseStopped(dbPath, 'rollback');

  let rolledBack = false;
  const db = openWritable(dbPath);
  try {
    validateFrankensteinDb(db, dbPath);
    const runs = new RunStore(db, () => {
      throw new MigrationCliError('迁移 CLI 只调用 RunStore.migrate()/rollback()，不允许保存任务记录');
    });
    try { rolledBack = runs.rollback(taskId); }
    finally { runs.close(); }
  } finally {
    db.close();
  }

  let reason: string | null = null;
  if (!rolledBack) {
    if (state === 'legacy') reason = '该任务当前是 legacy 记录，且没有与当前记录严格匹配的迁移快照';
    else if (state === 'other') reason = '该任务没有 task_migrations 迁移记录';
    else if (state === 'unreadable') reason = '该任务的 record_json 无法解析；RunStore.rollback 未找到匹配的 migrated 快照';
    else reason = 'RunStore.rollback 返回 false（当前记录与 migrated 快照不严格一致，或任务/迁移记录缺失）';
  } else {
    const after = previewMigration(dbPath);
    if (!after.legacy.ids.includes(taskId))
      warnings.push(`RunStore.rollback 返回 true，但 status 复核时 ${taskId} 不在 legacy 列表中；请重新运行 status 核对。`);
    warnings.push(`已将 ${taskId} 的 tasks.record_json 还原为迁移前记录（task_migrations 原始行仍保留）；apply 或下一次正常启动会再次迁移它。`);
  }

  return { db: dbPath, taskId, rolledBack, reason, state, warnings };
}

export interface RestoreOptions {
  confirm?: boolean;
  sha256?: string;
}

export interface RestoreResult {
  db: string;
  backup: string;
  sha256: string;
  restored: true;
  taskCount: number;
  legacyCount: number;
  previousDbSha256: string | null;
  warnings: string[];
}

function normalizeSha256(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/^sha256:/, '');
  if (!/^[0-9a-f]{64}$/.test(normalized))
    throw new MigrationCliError('--sha256 必须是 64 位十六进制 SHA-256 摘要');
  return normalized;
}

function readShaSidecar(backupPath: string): string | undefined {
  const file = backupPath + '.sha256';
  if (!fs.existsSync(file)) return undefined;
  if (!fs.statSync(file).isFile()) throw new MigrationCliError(`摘要路径不是文件：${file}`);
  const token = fs.readFileSync(file, 'utf8').trim().split(/\s+/)[0]?.toLowerCase();
  if (!token || !/^[0-9a-f]{64}$/.test(token))
    throw new MigrationCliError(`摘要文件格式无效：${file}（应为 "<sha256>  <文件名>"）`);
  return token;
}

// Flush/close any WAL for the existing target, then refuse to continue when
// sidecars remain (another process may still have the database open). Never
// replaces a target that is not a recognizable Frankenstein database. A
// refused restore can therefore have checkpointed committed WAL frames into
// the target (data-preserving, no rows changed); it never replaces the file.
function prepareRestoreTarget(dbPath: string): { previousSha256: string | null; runOwners: number } {
  let stat: fs.Stats;
  try { stat = fs.lstatSync(dbPath); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { previousSha256: null, runOwners: 0 };
    throw new MigrationCliError(`无法读取目标数据库 ${dbPath}：${errorMessage(error)}`);
  }
  if (stat.isSymbolicLink())
    throw new MigrationCliError(`--db 不能是符号链接，请指定真实数据库路径：${dbPath}`);
  if (stat.isDirectory())
    throw new MigrationCliError(`--db 必须指向 frankenstein.db 文件，而不是目录：${dbPath}`);
  if (!stat.isFile()) throw new MigrationCliError(`--db 不是普通文件：${dbPath}`);
  try {
    withReadOnlyDatabase(dbPath, db => { validateFrankensteinDb(db, '目标数据库'); });
  } catch (error) {
    throw new MigrationCliError(`拒绝覆盖：目标 ${dbPath} 不是可识别的 Frankenstein 数据库（${errorMessage(error)}）。如确认要替换，请先人工把它移走/改名再重试 restore；目标数据库未被修改。`);
  }

  let runOwners = 0;
  const db = openWritable(dbPath);
  try {
    validateFrankensteinDb(db, '目标数据库');
    const modeRow = db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    const mode = String(modeRow?.journal_mode ?? '').toLowerCase();
    if (mode === 'wal') {
      const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
        { busy?: number; log?: number; checkpointed?: number } | undefined;
      if (Number(checkpoint?.busy ?? 1) !== 0)
        throw new MigrationCliError('目标数据库仍被占用：PRAGMA wal_checkpoint(TRUNCATE) 报告 busy；请停止所有引擎/连接后重试，目标数据库未被替换。');
    }
    const tables = tableNames(db);
    runOwners = countRunOwners(db, tables);
  } finally { db.close(); }

  const remaining = SIDECAR_SUFFIXES.filter(suffix => fs.existsSync(dbPath + suffix));
  if (remaining.length)
    throw new MigrationCliError(`目标数据库关闭后仍存在 ${remaining.join('、')} 文件：可能有其他引擎仍打开该库，拒绝替换。请停止所有进程后重试；目标数据库未被替换。`);
  return { previousSha256: sha256File(dbPath), runOwners };
}

export function restoreBackup(dbPathInput: string, backupInput: string, options: RestoreOptions = {}): RestoreResult {
  requireConfirm('restore', options.confirm, '确认已停止所有引擎并同意用备份覆盖目标数据库');
  if (!backupInput || !backupInput.trim()) throw new MigrationCliError('缺少 --backup <backup.db>');
  const backupPath = path.resolve(backupInput);
  let backupStat: fs.Stats;
  try { backupStat = fs.lstatSync(backupPath); }
  catch { throw new MigrationCliError('备份文件不存在：' + backupPath); }
  if (backupStat.isSymbolicLink()) throw new MigrationCliError('备份路径不能是符号链接：' + backupPath);
  if (!backupStat.isFile()) throw new MigrationCliError('备份路径不是文件：' + backupPath);
  const dbPath = path.resolve(dbPathInput);
  if (dbPath === backupPath) throw new MigrationCliError('--db 与 --backup 不能是同一个文件');

  const backupSidecars = SIDECAR_SUFFIXES.filter(suffix => fs.existsSync(backupPath + suffix));
  if (backupSidecars.length)
    throw new MigrationCliError(`备份文件旁存在 ${backupSidecars.join('、')}：这不是自包含的整库备份（可能是复制时带上了 WAL/SHM）。请改用 backup 命令生成的新备份；目标数据库未被修改。`);

  const backupSha = sha256File(backupPath);
  const providedSha = options.sha256 !== undefined && options.sha256.trim() !== ''
    ? normalizeSha256(options.sha256) : undefined;
  const sidecarSha = readShaSidecar(backupPath);
  if (providedSha && sidecarSha && providedSha !== sidecarSha)
    throw new MigrationCliError(`--sha256 与备份旁的摘要文件不一致（--sha256 ${providedSha}；${backupPath}.sha256 ${sidecarSha}）；目标数据库未被修改。`);
  const expectedSha = providedSha ?? sidecarSha;
  if (expectedSha && expectedSha !== backupSha)
    throw new MigrationCliError(`备份 sha256 不匹配：期望 ${expectedSha}，实际 ${backupSha}；已中止还原，目标数据库未被修改。`);

  // Validate the backup itself before touching the target.
  withReadOnlyDatabase(backupPath, db => {
    assertIntegrity(db, '备份文件');
    validateFrankensteinDb(db, '备份文件');
  });
  const backupPreview = previewMigration(backupPath);

  const target = prepareRestoreTarget(dbPath);
  const warnings: string[] = [
    'restore 用备份整体覆盖目标 SQLite 数据库（所有表都回到备份时状态）；工作区文件、已发布文件、配置、模型或记忆不在这个数据库文件里的部分不会回退。',
  ];
  if (target.runOwners > 0)
    warnings.push(`还原前目标库的 run_owners 有 ${target.runOwners} 条租约记录（已随备份覆盖）；请确认还原前所有引擎均已停止。`);
  if (backupPreview.legacy.count > 0)
    warnings.push(`备份包含 ${backupPreview.legacy.count} 个 legacy 任务：还原后的下一次正常启动会自动 migrate() 把它们再升到 v2。若要停留在 v1，请继续使用旧版本二进制并不要用新版本打开这个库。`);

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const temp = `${dbPath}.restore-${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.copyFileSync(backupPath, temp);
    const copiedSha = sha256File(temp);
    if (copiedSha !== backupSha)
      throw new MigrationCliError(`复制后的备份 sha256 不一致（期望 ${backupSha}，实际 ${copiedSha}）；目标数据库未被替换。`);
    const fd = fs.openSync(temp, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temp, dbPath);
    try {
      const dirFd = fs.openSync(path.dirname(dbPath), 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* directory fsync is best effort */ }
  } catch (error) {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch { /* best effort */ }
    throw error instanceof MigrationCliError ? error
      : new MigrationCliError(`还原失败（目标数据库未被替换）：${errorMessage(error)}`);
  }

  const restoredSha = sha256File(dbPath);
  if (restoredSha !== backupSha)
    throw new MigrationCliError(`还原后数据库 sha256（${restoredSha}）与备份（${backupSha}）不一致；请立即用备份重新 restore 并检查磁盘。`);
  withReadOnlyDatabase(dbPath, db => { assertIntegrity(db, '还原后的数据库'); });
  const restored = previewMigration(dbPath);

  return {
    db: dbPath,
    backup: backupPath,
    sha256: backupSha,
    restored: true,
    taskCount: restored.taskCount,
    legacyCount: restored.legacy.count,
    previousDbSha256: target.previousSha256,
    warnings,
  };
}

function formatStatus(status: MigrationPreview): string[] {
  const lines: string[] = [];
  lines.push(`数据库: ${status.db}`);
  lines.push(`SQLite: ${status.sqliteVersion}；任务 ${status.taskCount} 个；迁移记录 ${status.migrationRows} 行${status.hasTaskMigrations ? '' : '（无 task_migrations 表）'}`);
  lines.push('');
  lines.push(`legacy 任务（workflowVersion 缺失/null/1，apply 会迁移）: ${status.legacy.count ? shortList(status.legacy.ids) : '无'}`);
  if (status.legacy.runningIds.length)
    lines.push(`  其中 running=1: ${shortList(status.legacy.runningIds)}（启动后会被中断恢复，不能自动续跑）`);
  lines.push(`已有迁移记录的任务: ${status.migrated.count ? shortList(status.migrated.ids) : '无'}`);
  lines.push(`  可精确回滚: ${status.migrated.rollbackableIds.length ? shortList(status.migrated.rollbackableIds) : '无'}`);
  lines.push(`  已有后续修改（拒绝回滚）: ${status.migrated.editedIds.length ? shortList(status.migrated.editedIds) : '无'}`);
  lines.push(`  已单任务回滚（仍是 legacy，会再次迁移）: ${status.migrated.rolledBackIds.length ? shortList(status.migrated.rolledBackIds) : '无'}`);
  lines.push(`其他任务（原生 v2 / 未知版本）: ${status.other.count} 个${status.other.count ? '：' + shortList(status.other.ids) : ''}`);
  if (status.unreadableIds.length) lines.push(`无法解析的 record_json: ${shortList(status.unreadableIds)}`);
  if (status.orphanMigrationIds.length) lines.push(`孤立迁移记录: ${shortList(status.orphanMigrationIds)}`);
  lines.push(`旁路文件: -wal ${status.files.wal ? '有' : '无'}，-shm ${status.files.shm ? '有' : '无'}，-journal ${status.files.journal ? '有' : '无'}；run_owners ${status.runOwners} 行`);
  lines.push('');
  lines.push('风险与边界:');
  for (const note of status.riskNotes) lines.push('  - ' + note);
  return lines;
}

function formatApply(result: ApplyResult): string[] {
  const lines: string[] = [];
  if (result.noOp) {
    lines.push('没有需要迁移的 legacy 任务；数据库未修改，也未创建备份。');
  } else {
    lines.push(`已迁移 ${result.migrated} 个任务: ${shortList(result.ids)}`);
    if (result.backup) {
      lines.push(`迁移前备份: ${result.backup.path}`);
      lines.push(`备份 sha256: ${result.backup.sha256}`);
      lines.push(`摘要文件: ${result.backup.sha256File}（${result.backup.bytes} 字节）`);
      lines.push(`稳定回滚命令: pnpm migrate -- restore --db ${result.db} --backup ${result.backup.path} --confirm`);
    }
    lines.push(`当前可精确回滚的已迁移任务: ${result.rollbackableIds.length ? shortList(result.rollbackableIds) : '无'}`);
    lines.push(`迁移后剩余 legacy 任务: ${result.legacyRemaining}`);
  }
  if (result.warnings.length) {
    lines.push('注意:');
    for (const warning of result.warnings) lines.push('  - ' + warning);
  }
  return lines;
}

function formatRollback(result: RollbackResult): string[] {
  const lines: string[] = [];
  lines.push(result.rolledBack
    ? `任务 ${result.taskId}: 回滚成功（tasks.record_json 已恢复为迁移前 original 记录）`
    : `任务 ${result.taskId}: 回滚失败：${result.reason ?? '未知原因'}`);
  if (result.warnings.length) {
    lines.push('注意:');
    for (const warning of result.warnings) lines.push('  - ' + warning);
  }
  return lines;
}

function formatBackup(result: BackupResult): string[] {
  const lines = [
    `备份已创建: ${result.out}`,
    `备份 sha256: ${result.sha256}`,
    `摘要文件: ${result.sha256File}（${result.bytes} 字节）`,
    `任务 ${result.taskCount} 个，其中 legacy ${result.legacyCount} 个（还原后会由正常启动重新迁移）`,
  ];
  for (const warning of result.warnings) lines.push('注意: ' + warning);
  return lines;
}

function formatRestore(result: RestoreResult): string[] {
  const lines = [
    `已从备份还原数据库: ${result.db}`,
    `备份: ${result.backup}`,
    `备份/还原后 sha256: ${result.sha256}`,
    `还原前数据库 sha256: ${result.previousDbSha256 ?? '（目标原本不存在）'}`,
    `还原后任务 ${result.taskCount} 个，其中 legacy ${result.legacyCount} 个`,
  ];
  for (const warning of result.warnings) lines.push('注意: ' + warning);
  return lines;
}

function allow(options: Options, keys: string[]): void {
  for (const key of Object.keys(options))
    if (!keys.includes(key) && key !== 'help') throw new MigrationCliError('未知选项 --' + key);
}

function required(options: Options, key: string): string {
  const value = options[key];
  if (typeof value !== 'string' || !value) throw new MigrationCliError('缺少 --' + key);
  return value;
}

const optional = (options: Options, key: string) =>
  typeof options[key] === 'string' ? options[key] as string : undefined;

const flag = (options: Options, key: string) =>
  options[key] === true || options[key] === 'true';

export function parseArgs(argv: string[]): { command: string; options: Options } {
  if (argv[0] === '--') argv = argv.slice(1);
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h')
    return { command: 'help', options: {} };
  const [command, ...rest] = argv;
  const options: Options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (!arg.startsWith('--') || arg.length < 3) throw new MigrationCliError('无法解析的参数：' + arg);
    const eq = arg.indexOf('=');
    if (eq > 0) {
      const key = arg.slice(2, eq);
      if (Object.hasOwn(options, key)) throw new MigrationCliError('重复选项 --' + key);
      options[key] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    if (Object.hasOwn(options, key)) throw new MigrationCliError('重复选项 --' + key);
    if (key === 'json' || key === 'confirm') {
      options[key] = true;
      continue;
    }
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) { options[key] = next; i += 1; }
    else options[key] = true;
  }
  return { command, options };
}

export function runCli(argv: string[], io: CliIo = stdio): number {
  try {
    const { command, options } = parseArgs(argv);
    if (command === 'help' || flag(options, 'help')) { io.out(USAGE); return 0; }
    const json = flag(options, 'json');
    const emit = (value: unknown, lines: string[]) => {
      if (json) io.out(JSON.stringify(value, null, 2));
      else for (const line of lines) io.out(line);
    };
    switch (command) {
      case 'status': {
        allow(options, ['db', 'json']);
        const result = previewMigration(required(options, 'db'));
        emit(result, formatStatus(result));
        return 0;
      }
      case 'apply': {
        allow(options, ['db', 'confirm', 'backup-out', 'json']);
        const result = applyMigration(required(options, 'db'), {
          confirm: flag(options, 'confirm'),
          backupOut: optional(options, 'backup-out'),
        });
        emit(result, formatApply(result));
        return 0;
      }
      case 'rollback': {
        allow(options, ['db', 'task-id', 'confirm', 'json']);
        const result = rollbackTask(required(options, 'db'), required(options, 'task-id'), {
          confirm: flag(options, 'confirm'),
        });
        emit(result, formatRollback(result));
        return result.rolledBack ? 0 : 1;
      }
      case 'backup': {
        allow(options, ['db', 'out', 'json']);
        const result = backupDatabase(required(options, 'db'), required(options, 'out'));
        emit(result, formatBackup(result));
        return 0;
      }
      case 'restore': {
        allow(options, ['db', 'backup', 'confirm', 'sha256', 'json']);
        const result = restoreBackup(required(options, 'db'), required(options, 'backup'), {
          confirm: flag(options, 'confirm'),
          sha256: optional(options, 'sha256'),
        });
        emit(result, formatRestore(result));
        return 0;
      }
      default:
        throw new MigrationCliError('未知命令：' + command + '（运行 help 查看用法）');
    }
  } catch (error) {
    io.err('错误：' + errorMessage(error));
    return 1;
  }
}

function invokedDirectly(): boolean {
  try {
    const entry = process.argv[1];
    return !!entry && import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch { return false; }
}

if (invokedDirectly()) {
  process.exitCode = runCli(process.argv.slice(2));
}
