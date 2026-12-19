// @vitest-environment node
// Real SQLite files and the real CLI functions: no mocking of success paths.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FrankensteinDatabase } from '../../server/db';
import { INITIAL_TASKS } from './initialTasks';
import {
  applyMigration,
  backupDatabase,
  previewMigration,
  restoreBackup,
  rollbackTask,
  runCli,
  type MigrationPreview,
} from '../../scripts/qa/migrate';
import type { TaskRecord } from '../types/domain';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let root = '';
let dataDir = '';
let workspace = '';
let dbPath = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-operator-'));
  dataDir = path.join(root, 'data');
  workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  dbPath = path.join(dataDir, 'frankenstein.db');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function sha256File(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function legacyTask(id: string, overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    ...structuredClone(INITIAL_TASKS[0]),
    id,
    title: id,
    stream: [],
    workspacePath: workspace,
    turnCount: 0,
    ledger: [],
    workflowVersion: undefined,
    running: false,
    ...overrides,
  };
}

// A current vNext database with legacy records written after the constructor's
// startup migrate() has already run (the same pattern runtimeKernel uses).
function makeDb(tasks: TaskRecord[]): void {
  const db = new FrankensteinDatabase(dataDir, workspace);
  try { for (const task of tasks) db.saveTask(task); }
  finally { db.close(); }
}

// A pre-vNext database: only the `tasks` table exists and task_migrations has
// never been created. This is the shape an operator upgrading from v1 has.
function makeRawLegacyDb(tasks: TaskRecord[]): Record<string, string> {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  const stored: Record<string, string> = {};
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        state TEXT NOT NULL,
        record_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
    const insert = db.prepare('INSERT INTO tasks (id, mode, state, record_json, updated_at) VALUES (?, ?, ?, ?, ?)');
    for (const task of tasks) {
      const record = JSON.stringify(task);
      stored[task.id] = record;
      insert.run(task.id, task.mode, task.state, record, '2025-01-01T00:00:00.000Z');
    }
  } finally { db.close(); }
  return stored;
}

function rawDb<T>(work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(dbPath);
  try { return work(db); }
  finally { db.close(); }
}

function insertRawTask(task: TaskRecord): void {
  rawDb(db => db.prepare('INSERT INTO tasks (id, mode, state, record_json, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(task.id, task.mode, task.state, JSON.stringify(task), new Date().toISOString()));
}

function readRecordText(id: string): string {
  return rawDb(db => {
    const row = db.prepare('SELECT record_json FROM tasks WHERE id = ?').get(id) as { record_json: string } | undefined;
    if (!row) throw new Error('missing task ' + id);
    return row.record_json;
  });
}

function readRecord(id: string): Record<string, unknown> {
  return JSON.parse(readRecordText(id)) as Record<string, unknown>;
}

function readMigrationRow(taskId: string): { original: string; migrated: string } | undefined {
  return rawDb(db => db.prepare('SELECT original, migrated FROM task_migrations WHERE task_id = ?')
    .get(taskId) as { original: string; migrated: string } | undefined);
}

function snapshotTree(dir: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (current: string, prefix: string) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { result[rel + '/'] = '<dir>'; visit(full, rel); }
      else if (entry.isFile()) result[rel] = sha256File(full);
    }
  };
  visit(dir, '');
  return result;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) } };
}

it('status is a read-only preview: no auto-migration, no file or row changes', () => {
  makeDb([legacyTask('legacy-a'), legacyTask('legacy-b')]);
  expect(applyMigration(dbPath, { confirm: true }).migrated).toBe(2);
  insertRawTask(legacyTask('legacy-c'));
  insertRawTask(legacyTask('native-v2', { workflowVersion: 2 }));
  const before = snapshotTree(dataDir);

  const captured = capture();
  expect(runCli(['status', '--db', dbPath, '--json'], captured.io)).toBe(0);
  expect(captured.err).toEqual([]);
  const preview = JSON.parse(captured.out.join('\n')) as MigrationPreview;
  expect(preview.taskCount).toBe(4);
  expect(preview.legacy).toEqual({ count: 1, ids: ['legacy-c'], runningIds: [] });
  expect(preview.migrated.ids).toEqual(['legacy-a', 'legacy-b']);
  expect(preview.migrated.rollbackableIds).toEqual(['legacy-a', 'legacy-b']);
  expect(preview.migrated.notRollbackableIds).toEqual([]);
  expect(preview.other.ids).toEqual(['native-v2']);
  expect(preview.hasTaskMigrations).toBe(true);
  expect(preview.files).toEqual({ wal: false, shm: false, journal: false });
  expect(preview.riskNotes.join('\n')).toContain('apply 会迁移 1 个 legacy 任务');
  expect(preview.riskNotes.join('\n')).toMatch(/再次迁移|重新迁/);

  const human = capture();
  expect(runCli(['status', '--db', dbPath], human.io)).toBe(0);
  expect(human.out.join('\n')).toContain('风险与边界');
  expect(human.out.join('\n')).toContain('legacy-c');

  // The preview did not touch the DB file, the backups directory, or any row.
  expect(snapshotTree(dataDir)).toEqual(before);
  expect(readRecord('legacy-c').workflowVersion).toBeUndefined();
  expect(readMigrationRow('legacy-c')).toBeUndefined();
  expect(readRecord('native-v2').workflowVersion).toBe(2);
});

it('status reads a pre-task_migrations database without creating tables', () => {
  makeRawLegacyDb([legacyTask('legacy-a')]);
  const before = snapshotTree(dataDir);
  const preview = previewMigration(dbPath);
  expect(preview.hasTaskMigrations).toBe(false);
  expect(preview.migrationRows).toBe(0);
  expect(preview.legacy.ids).toEqual(['legacy-a']);
  expect(preview.riskNotes.join('\n')).toContain('还没有 task_migrations 表');
  expect(snapshotTree(dataDir)).toEqual(before);
  expect(rawDb(db => db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='task_migrations'").get())).toBeUndefined();

  // Rollback on a database without migration history fails closed and does not
  // create task_migrations (it never constructs RunStore in that branch).
  const rollback = rollbackTask(dbPath, 'legacy-a', { confirm: true });
  expect(rollback.rolledBack).toBe(false);
  expect(rollback.reason).toContain('task_migrations');
  expect(snapshotTree(dataDir)).toEqual(before);
});

it('apply upgrades a pre-task_migrations database with a verified backup and is idempotent', () => {
  const originals = makeRawLegacyDb([legacyTask('legacy-a'), legacyTask('legacy-b')]);
  const preview = previewMigration(dbPath);
  expect(preview.hasTaskMigrations).toBe(false);
  expect(preview.legacy.ids).toEqual(['legacy-a', 'legacy-b']);
  expect(fs.existsSync(path.join(dataDir, 'backups'))).toBe(false);

  const result = applyMigration(dbPath, { confirm: true });
  expect(result.noOp).toBe(false);
  expect(result.migrated).toBe(2);
  expect(result.ids).toEqual(['legacy-a', 'legacy-b']);
  expect(result.legacyRemaining).toBe(0);
  expect(result.rollbackableIds).toEqual(['legacy-a', 'legacy-b']);
  expect(result.backup).not.toBeNull();
  const backup = result.backup!;
  expect(backup.path.startsWith(path.join(dataDir, 'backups') + path.sep)).toBe(true);
  expect(fs.existsSync(backup.path)).toBe(true);
  expect(sha256File(backup.path)).toBe(backup.sha256);
  expect(backup.sha256File).toBe(backup.path + '.sha256');
  expect(fs.readFileSync(backup.sha256File, 'utf8').startsWith(`${backup.sha256}  `)).toBe(true);
  expect(result.warnings.join('\n')).toMatch(/再次迁移|重新迁/);

  // The backup is the untouched pre-migration database, verified independently.
  const backupDb = new DatabaseSync(backup.path, { readOnly: true });
  try {
    const integrity = backupDb.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
    expect(String(integrity.integrity_check)).toBe('ok');
    const backupRow = backupDb.prepare('SELECT record_json FROM tasks WHERE id = ?').get('legacy-a') as { record_json: string };
    expect(backupRow.record_json).toBe(originals['legacy-a']);
    const count = backupDb.prepare('SELECT count(*) AS count FROM tasks').get() as { count: number };
    expect(Number(count.count)).toBe(2);
    const migrationTable = backupDb.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='task_migrations'").get();
    expect(migrationTable).toBeUndefined();
  } finally { backupDb.close(); }

  // The live database is migrated and task_migrations holds both snapshots.
  expect(readRecord('legacy-a').workflowVersion).toBe(2);
  const migrationRow = readMigrationRow('legacy-a')!;
  expect(migrationRow.original).toBe(originals['legacy-a']);
  expect(JSON.parse(migrationRow.migrated).workflowVersion).toBe(2);
  expect(previewMigration(dbPath).legacy.count).toBe(0);
  expect(previewMigration(dbPath).files).toEqual({ wal: false, shm: false, journal: false });

  // Idempotent second apply: no migration, no new backup, no file changes.
  const afterFirst = snapshotTree(dataDir);
  const second = applyMigration(dbPath, { confirm: true });
  expect(second).toMatchObject({ noOp: true, migrated: 0, ids: [], backup: null, legacyRemaining: 0 });
  expect(snapshotTree(dataDir)).toEqual(afterFirst);
  expect(previewMigration(dbPath).migrated.rollbackableIds).toEqual(['legacy-a', 'legacy-b']);
});

it('rolls back only an untouched migrated row and a normal database open re-migrates it', () => {
  makeDb([legacyTask('legacy-a'), legacyTask('legacy-b')]);
  const originalA = readRecordText('legacy-a');
  const explicitBackup = path.join(root, 'pre-rollback.db');
  const applied = applyMigration(dbPath, { confirm: true, backupOut: explicitBackup });
  expect(applied.backup?.path).toBe(explicitBackup);
  expect(applied.backup?.sha256).toBe(sha256File(explicitBackup));
  expect(previewMigration(dbPath).migrated.rollbackableIds).toEqual(['legacy-a', 'legacy-b']);

  const rolled = rollbackTask(dbPath, 'legacy-a', { confirm: true });
  expect(rolled.rolledBack).toBe(true);
  expect(rolled.state).toBe('migrated-rollbackable');
  expect(rolled.reason).toBeNull();
  expect(rolled.warnings.join('\n')).toMatch(/再次迁移|重新迁/);
  expect(rolled.warnings.join('\n')).toContain('稳定回滚');
  expect(readRecordText('legacy-a')).toBe(originalA);

  const afterRollback = previewMigration(dbPath);
  expect(afterRollback.legacy.ids).toEqual(['legacy-a']);
  expect(afterRollback.migrated.rolledBackIds).toEqual(['legacy-a']);
  expect(afterRollback.migrated.rollbackableIds).toEqual(['legacy-b']);
  expect(afterRollback.riskNotes.join('\n')).toMatch(/已单任务回滚|单任务回滚后/);

  // A second rollback of the same row is refused, without throwing.
  const again = rollbackTask(dbPath, 'legacy-a', { confirm: true });
  expect(again.rolledBack).toBe(false);
  expect(again.state).toBe('rolled-back');
  expect(again.reason).toMatch(/legacy/);

  // This is the documented instability: opening the normal database object
  // runs migrate() and silently upgrades the rolled-back row again.
  const db = new FrankensteinDatabase(dataDir, workspace);
  try { expect(db.getTask('legacy-a')?.workflowVersion).toBe(2); }
  finally { db.close(); }
  expect(previewMigration(dbPath).migrated.rollbackableIds).toContain('legacy-a');
  // INSERT OR IGNORE kept the first original snapshot, so rollback still works.
  expect(readMigrationRow('legacy-a')?.original).toBe(originalA);
  expect(applyMigration(dbPath, { confirm: true }).migrated).toBe(0);
});

it('refuses rollback after later edits and preserves the later work', () => {
  makeDb([legacyTask('legacy-a'), legacyTask('legacy-b')]);
  applyMigration(dbPath, { confirm: true });
  const edited = { ...readRecord('legacy-b'), title: 'later edit' };
  rawDb(db => db.prepare('UPDATE tasks SET record_json = ? WHERE id = ?').run(JSON.stringify(edited), 'legacy-b'));

  const preview = previewMigration(dbPath);
  expect(preview.migrated.rollbackableIds).toEqual(['legacy-a']);
  expect(preview.migrated.editedIds).toEqual(['legacy-b']);
  expect(preview.migrated.notRollbackableIds).toEqual(['legacy-b']);
  expect(preview.riskNotes.join('\n')).toMatch(/已有后续修改/);

  const result = rollbackTask(dbPath, 'legacy-b', { confirm: true });
  expect(result.rolledBack).toBe(false);
  expect(result.state).toBe('migrated-edited');
  expect(result.reason).toMatch(/后续修改/);
  expect(readRecord('legacy-b').title).toBe('later edit');

  const captured = capture();
  expect(runCli(['rollback', '--db', dbPath, '--task-id', 'legacy-b', '--confirm', '--json'], captured.io)).toBe(1);
  expect((JSON.parse(captured.out.join('\n')) as { rolledBack: boolean }).rolledBack).toBe(false);
  expect(readRecord('legacy-b').title).toBe('later edit');

  const missing = rollbackTask(dbPath, 'no-such-task', { confirm: true });
  expect(missing.rolledBack).toBe(false);
  expect(missing.state).toBe('missing');
  expect(missing.reason).toMatch(/不存在/);
});

it('backup and restore give a stable full rollback of the whole database file', () => {
  makeDb([legacyTask('legacy-a'), legacyTask('legacy-b')]);
  const originals = { a: readRecordText('legacy-a'), b: readRecordText('legacy-b') };
  const sourceHash = sha256File(dbPath);
  const backupOut = path.join(root, 'saved', 'before-migration.db');
  const backup = backupDatabase(dbPath, backupOut);
  expect(sha256File(dbPath)).toBe(sourceHash); // VACUUM INTO left the source untouched
  expect(backup.sha256).toBe(sha256File(backupOut));
  expect(backup.legacyCount).toBe(2);
  expect(fs.readFileSync(backup.sha256File, 'utf8').trim().split(/\s+/)[0]).toBe(backup.sha256);
  expect(fs.readdirSync(path.dirname(backupOut)).sort()).toEqual(['before-migration.db', 'before-migration.db.sha256']);

  applyMigration(dbPath, { confirm: true });
  rawDb(db => {
    const record = { ...JSON.parse(readRecordText('legacy-a')) as Record<string, unknown>, title: 'after upgrade' };
    db.prepare('UPDATE tasks SET record_json = ? WHERE id = ?').run(JSON.stringify(record), 'legacy-a');
  });
  expect(readRecord('legacy-a').title).toBe('after upgrade');

  const restored = restoreBackup(dbPath, backupOut, { confirm: true });
  expect(restored.restored).toBe(true);
  expect(restored.sha256).toBe(backup.sha256);
  expect(restored.legacyCount).toBe(2);
  expect(backup.sha256).not.toBe(restored.previousDbSha256);
  expect(sha256File(dbPath)).toBe(backup.sha256); // byte-for-byte pre-migration snapshot
  expect(readRecordText('legacy-a')).toBe(originals.a);
  expect(readRecordText('legacy-b')).toBe(originals.b);
  const after = previewMigration(dbPath);
  expect(after.legacy.ids).toEqual(['legacy-a', 'legacy-b']);
  expect(after.migrationRows).toBe(0);
  expect(after.files).toEqual({ wal: false, shm: false, journal: false });

  // Explicitly supplying the correct digest is accepted; the sidecar is optional.
  const noSidecar = path.join(root, 'no-sidecar.db');
  fs.copyFileSync(backupOut, noSidecar);
  const second = restoreBackup(dbPath, noSidecar, { confirm: true, sha256: backup.sha256 });
  expect(second.restored).toBe(true);
  expect(sha256File(dbPath)).toBe(backup.sha256);

  // Restore also works when the target path does not exist yet.
  const freshTarget = path.join(root, 'fresh', 'frankenstein.db');
  const fresh = restoreBackup(freshTarget, backupOut, { confirm: true, sha256: backup.sha256 });
  expect(fresh.previousDbSha256).toBeNull();
  expect(sha256File(freshTarget)).toBe(backup.sha256);
  expect(previewMigration(freshTarget).legacy.ids).toEqual(['legacy-a', 'legacy-b']);
});

it('restore refuses while a WAL connection is open, then handles a crashed writer WAL', () => {
  makeDb([legacyTask('legacy-a')]);
  const original = readRecordText('legacy-a');
  const backupOut = path.join(root, 'wal-backup.db');
  const backup = backupDatabase(dbPath, backupOut);
  applyMigration(dbPath, { confirm: true });
  rawDb(db => {
    const record = { ...JSON.parse(readRecordText('legacy-a')) as Record<string, unknown>, title: 'later edit' };
    db.prepare('UPDATE tasks SET record_json = ? WHERE id = ?').run(JSON.stringify(record), 'legacy-a');
  });

  // Another connection still holds the WAL open: restore must refuse rather
  // than replace the database under a live engine.
  const live = new DatabaseSync(dbPath);
  try {
    live.exec('PRAGMA journal_mode = WAL');
    live.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run('live-write', 'legacy-a');
    expect(fs.existsSync(dbPath + '-wal')).toBe(true);
    expect(fs.existsSync(dbPath + '-shm')).toBe(true);
    expect(() => restoreBackup(dbPath, backupOut, { confirm: true })).toThrow(/WAL|仍存在|占用/);
    expect(readRecord('legacy-a').title).toBe('later edit'); // not replaced by the backup
  } finally { live.close(); }
  expect(fs.existsSync(dbPath + '-wal')).toBe(false);

  // A SIGKILLed writer leaves -wal/-shm behind with no live owner: restore
  // must still be able to recover the target and replace it with the backup.
  const script = [
    "import { DatabaseSync } from 'node:sqlite'",
    'const db = new DatabaseSync(' + JSON.stringify(dbPath) + ')',
    "db.exec('PRAGMA journal_mode = WAL')",
    "db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run('crash-write', 'legacy-a')",
    "process.kill(process.pid, 'SIGKILL')",
  ].join('\n');
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    encoding: 'utf8', cwd: repoRoot,
  });
  expect(child.signal, child.stderr).toBe('SIGKILL');
  expect(fs.existsSync(dbPath + '-wal')).toBe(true);

  const restored = restoreBackup(dbPath, backupOut, { confirm: true });
  expect(restored.sha256).toBe(backup.sha256);
  expect(sha256File(dbPath)).toBe(backup.sha256);
  expect(readRecordText('legacy-a')).toBe(original);
  expect(previewMigration(dbPath).legacy.ids).toEqual(['legacy-a']);
  expect(previewMigration(dbPath).files).toEqual({ wal: false, shm: false, journal: false });
});

it('apply and rollback refuse to run while another WAL connection holds the database', () => {
  makeDb([legacyTask('legacy-a')]);

  const live = new DatabaseSync(dbPath);
  try {
    live.exec('PRAGMA journal_mode = WAL');
    live.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run('live-write', 'legacy-a');
    expect(fs.existsSync(dbPath + '-wal')).toBe(true);
    expect(() => applyMigration(dbPath, { confirm: true })).toThrow(/占用|仍存在|WAL/);
    expect(previewMigration(dbPath).legacy.count).toBe(1);
    expect(fs.existsSync(path.join(dataDir, 'backups'))).toBe(false); // no backup/migration attempted
  } finally { live.close(); }

  expect(applyMigration(dbPath, { confirm: true }).migrated).toBe(1);

  const liveAgain = new DatabaseSync(dbPath);
  try {
    liveAgain.exec('PRAGMA journal_mode = WAL');
    liveAgain.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run('live-again', 'legacy-a');
    expect(() => rollbackTask(dbPath, 'legacy-a', { confirm: true })).toThrow(/占用|仍存在|WAL/);
    expect(readRecord('legacy-a').workflowVersion).toBe(2);
  } finally { liveAgain.close(); }

  expect(rollbackTask(dbPath, 'legacy-a', { confirm: true }).rolledBack).toBe(true);
  expect(readRecord('legacy-a').workflowVersion).toBeUndefined();
});

it('restore verifies sha256 and refuses tampered backups before touching the database', () => {
  makeDb([legacyTask('legacy-a')]);
  const backupOut = path.join(root, 'integrity.db');
  backupDatabase(dbPath, backupOut);
  applyMigration(dbPath, { confirm: true });
  const migratedHash = sha256File(dbPath);

  expect(() => restoreBackup(dbPath, backupOut, { confirm: true, sha256: '0'.repeat(64) })).toThrow(/sha256/);
  expect(sha256File(dbPath)).toBe(migratedHash);

  const tampered = path.join(root, 'tampered.db');
  fs.copyFileSync(backupOut, tampered);
  fs.copyFileSync(backupOut + '.sha256', tampered + '.sha256');
  fs.appendFileSync(tampered, Buffer.from('garbage'));
  expect(() => restoreBackup(dbPath, tampered, { confirm: true })).toThrow(/sha256/);
  expect(sha256File(dbPath)).toBe(migratedHash);
  expect(previewMigration(dbPath).migrated.count).toBe(1);

  // Missing/corrupted backup is a safety failure, not a silent success.
  expect(() => restoreBackup(dbPath, path.join(root, 'missing.db'), { confirm: true })).toThrow(/不存在/);
  expect(() => restoreBackup(dbPath, dbPath, { confirm: true })).toThrow(/同一个文件/);
  expect(sha256File(dbPath)).toBe(migratedHash);
});

it('refuses missing confirmation and malformed invocations before any write', () => {
  expect(() => previewMigration(dbPath)).toThrow(/不存在/);
  expect(fs.existsSync(dbPath)).toBe(false);

  makeDb([legacyTask('legacy-a')]);
  const before = snapshotTree(dataDir);
  expect(() => applyMigration(dbPath)).toThrow(/--confirm/);
  expect(() => rollbackTask(dbPath, 'legacy-a')).toThrow(/--confirm/);
  expect(() => restoreBackup(dbPath, path.join(root, 'whatever.db'))).toThrow(/--confirm/);
  expect(snapshotTree(dataDir)).toEqual(before);

  const captured = capture();
  expect(runCli(['apply', '--db', dbPath], captured.io)).toBe(1);
  expect(captured.err.join('\n')).toContain('--confirm');
  expect(snapshotTree(dataDir)).toEqual(before);

  const unknown = capture();
  expect(runCli(['migrate-everything', '--db', dbPath], unknown.io)).toBe(1);
  expect(unknown.err.join('\n')).toContain('未知命令');
  expect(runCli(['status', '--db', dataDir], capture().io)).toBe(1); // directory, not the db file
  expect(runCli(['status', '--db', dbPath, '--nonsense'], capture().io)).toBe(1);
  expect(runCli(['status'], capture().io)).toBe(1);
  expect(snapshotTree(dataDir)).toEqual(before);
});

it('rejects foreign schemas, existing outputs and foreign restore targets without modifying them', () => {
  const foreignPath = path.join(root, 'foreign.db');
  const foreign = new DatabaseSync(foreignPath);
  try {
    foreign.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
    foreign.prepare('INSERT INTO notes (body) VALUES (?)').run('not frankenstein');
  } finally { foreign.close(); }
  const foreignHash = sha256File(foreignPath);

  expect(() => previewMigration(foreignPath)).toThrow(/不是 Frankenstein/);
  expect(() => applyMigration(foreignPath, { confirm: true })).toThrow(/不是 Frankenstein/);
  expect(() => backupDatabase(foreignPath, path.join(root, 'foreign-backup.db'))).toThrow(/不是 Frankenstein/);
  expect(sha256File(foreignPath)).toBe(foreignHash);
  expect(rawDbAt(foreignPath, db => db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
    .map(row => ({ name: String(row.name) })))).toEqual([{ name: 'notes' }]);
  expect(fs.existsSync(path.join(root, 'foreign-backup.db'))).toBe(false);

  makeDb([legacyTask('legacy-a')]);
  const backupOut = path.join(root, 'good-backup.db');
  backupDatabase(dbPath, backupOut);
  const before = snapshotTree(dataDir);

  // A foreign file can be neither the restore source nor the restore target.
  expect(() => restoreBackup(dbPath, foreignPath, { confirm: true })).toThrow(/不是 Frankenstein/);
  expect(() => restoreBackup(foreignPath, backupOut, { confirm: true })).toThrow(/拒绝覆盖/);
  expect(sha256File(foreignPath)).toBe(foreignHash);
  expect(snapshotTree(dataDir)).toEqual(before);
  expect(fs.existsSync(path.join(root, 'foreign.db-wal'))).toBe(false);

  // backup never overwrites an existing file and never targets the source itself.
  const existing = path.join(root, 'existing.db');
  fs.writeFileSync(existing, 'keep-me');
  expect(() => backupDatabase(dbPath, existing)).toThrow(/已存在/);
  expect(fs.readFileSync(existing, 'utf8')).toBe('keep-me');
  expect(() => backupDatabase(dbPath, dbPath)).toThrow(/不能与源数据库相同/);
  fs.mkdirSync(path.join(root, 'out-dir'));
  expect(() => backupDatabase(dbPath, path.join(root, 'out-dir'))).toThrow(/已存在/);
  expect(snapshotTree(dataDir)).toEqual(before);
});

function rawDbAt<T>(file: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return work(db); }
  finally { db.close(); }
}

it('reports corrupt record_json as a risk in status and refuses apply before writing', () => {
  makeDb([legacyTask('legacy-a')]);
  rawDb(db => db.prepare('UPDATE tasks SET record_json = ? WHERE id = ?').run('{"broken":', 'legacy-a'));
  insertRawTask(legacyTask('legacy-b'));
  const before = snapshotTree(dataDir);

  const preview = previewMigration(dbPath);
  expect(preview.unreadableIds).toEqual(['legacy-a']);
  expect(preview.legacy.ids).toEqual(['legacy-b']);
  expect(preview.riskNotes.join('\n')).toMatch(/无法解析/);
  expect(snapshotTree(dataDir)).toEqual(before);

  expect(() => applyMigration(dbPath, { confirm: true })).toThrow(/无法解析/);
  expect(snapshotTree(dataDir)).toEqual(before);
  expect(readRecordText('legacy-b')).not.toContain('workflowVersion');
});

it('is wired as the package.json migrate script and runs through the tsx CLI entry', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  expect(pkg.scripts.migrate).toBe('tsx scripts/qa/migrate.ts');

  makeDb([legacyTask('legacy-a')]);
  const script = path.join(repoRoot, 'scripts/qa/migrate.ts');
  const status = spawnSync(process.execPath, ['--import', 'tsx', script, 'status', '--db', dbPath, '--json'], {
    cwd: repoRoot, encoding: 'utf8',
  });
  expect(status.status, status.stderr).toBe(0);
  const preview = JSON.parse(status.stdout) as MigrationPreview;
  expect(preview.legacy.ids).toEqual(['legacy-a']);

  const refused = spawnSync(process.execPath, ['--import', 'tsx', script, 'apply', '--db', dbPath], {
    cwd: repoRoot, encoding: 'utf8',
  });
  expect(refused.status).toBe(1);
  expect(refused.stderr).toContain('--confirm');
  expect(previewMigration(dbPath).legacy.count).toBe(1);

  const applied = spawnSync(process.execPath, ['--import', 'tsx', script, 'apply', '--db', dbPath, '--confirm', '--json'], {
    cwd: repoRoot, encoding: 'utf8',
  });
  expect(applied.status, applied.stderr).toBe(0);
  const result = JSON.parse(applied.stdout) as { migrated: number; backup: { path: string } };
  expect(result.migrated).toBe(1);
  expect(fs.existsSync(result.backup.path)).toBe(true);
  expect(previewMigration(dbPath).legacy.count).toBe(0);

  const help = spawnSync(process.execPath, ['--import', 'tsx', script, '--help'], {
    cwd: repoRoot, encoding: 'utf8',
  });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain('restore');
});
