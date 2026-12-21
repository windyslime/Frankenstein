import { RunFailure } from './failures';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import type { TaskRecord } from '../src/types/domain';
import type { SteeringInput, EventKind, FrozenRequirement, RunEvent, RunState } from '../src/types/runtime';
import { activeStates, advance, closePending, isTerminal, newBoard, transitions } from './lifecycle';

export function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

type TaskRow = { id: string; record_json: string };
type EventOptions = { commit?: () => void; next?: RunState; key?: string; candidateId?: string };
export type EventEntry = { type: EventKind; detail: string; options?: EventOptions };
type OpState = 'pending' | 'done' | 'failed' | 'unknown';
interface Operation { state: OpState; input_hash: string; result_json: string | null }

// A PID alone can refer to another process after a reboot. Compare its
// OS start marker when available, and revoke closed instances in SQLite.
function processStart(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform === 'win32') return;
  try {
    return execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'],
      env: { LC_ALL: 'C', TZ: 'UTC' },
    }).trim() || undefined;
  } catch { return; }
}
let started: string | undefined;
type Owner={ownerPid?:number;ownerInstance?:string;ownerStart?:string};
// Uncertainty is asymmetric. Don't take work away from a possibly live
// process, and don't admit a new request on the strength of an uncertain bill.
function ownership(sql:DatabaseSync,owner?:Owner):'live'|'absent'|'uncertain' {
  const pid=owner?.ownerPid,instance=owner?.ownerInstance;
  if(!pid||!Number.isSafeInteger(pid)||pid<1||
    (instance&&!sql.prepare('SELECT 1 FROM run_owners WHERE instance=? AND pid=?').get(instance,pid)))return 'absent';
  try {
    process.kill(pid,0);
    const previous=owner.ownerStart;
    if(previous){
      const current=pid===process.pid?(started??=processStart(pid)):processStart(pid);
      if(!current)return 'uncertain';
      if(previous!==current)return 'absent';
    }
    return instance?'live':'uncertain';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code==='ESRCH'?'absent':'uncertain';
  }
}
export class RunStore {
  private readonly instance = randomUUID();
  private listeners = new Set<(event: RunEvent) => void>();
  constructor(private sql: DatabaseSync, private save: (task: TaskRecord) => void) {
    sql.exec('PRAGMA busy_timeout = 5000');
    sql.exec([
      'CREATE TABLE IF NOT EXISTS run_owners (instance TEXT PRIMARY KEY, pid INTEGER NOT NULL)',
      'CREATE TABLE IF NOT EXISTS task_migrations (task_id TEXT PRIMARY KEY, original TEXT NOT NULL, migrated TEXT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS run_events (task_id TEXT, seq INTEGER, run_id TEXT, event_key TEXT, payload TEXT NOT NULL, PRIMARY KEY(task_id, seq), UNIQUE(run_id, event_key))',
      'CREATE TABLE IF NOT EXISTS requirements (task_id TEXT, version INTEGER, payload TEXT NOT NULL, PRIMARY KEY(task_id, version))',
      'CREATE TABLE IF NOT EXISTS run_operations (run_id TEXT, op_key TEXT, input_hash TEXT NOT NULL, state TEXT NOT NULL, result_json TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(run_id,op_key))',
      'CREATE TABLE IF NOT EXISTS run_data (run_id TEXT, name TEXT, payload BLOB NOT NULL, PRIMARY KEY(run_id,name))',
      'CREATE TABLE IF NOT EXISTS run_checkpoints (run_id TEXT, checkpoint_id TEXT, payload BLOB NOT NULL, PRIMARY KEY(run_id,checkpoint_id))',
    ].join(';\n'));
  }

  close() {
    this.listeners.clear();
    this.sql.prepare('DELETE FROM run_owners WHERE instance=?').run(this.instance);
  }

  private transaction<T>(work: () => T) {
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.sql.exec('COMMIT');
      return value;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  migrate(defaultWorkspace?: string) {
    return this.transaction(() => {
      // The offline migration CLI and normal startup use the same stored
      // project default. A running task's own frozen path takes precedence.
      const settings = this.sql.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kv_store'").get()
        ? this.sql.prepare("SELECT value_json FROM kv_store WHERE key='settings'").get() : undefined;
      const fallback = defaultWorkspace ?? (settings && JSON.parse(String(settings.value_json)).workspacePath);
      const resolve = (task:TaskRecord) => task.workspacePath || task.runtime?.workspace || task.alignment?.workspace || fallback;
      const rows = this.sql.prepare("SELECT id, record_json FROM tasks WHERE json_extract(record_json, '$.workflowVersion') IS NULL OR json_extract(record_json, '$.workflowVersion') = 1").all() as TaskRow[];
      for (const row of rows) {
        const task = JSON.parse(row.record_json) as TaskRecord;
        const upgraded = JSON.stringify({ ...task, workspacePath:resolve(task), workflowVersion: 2, alignment: undefined });
        this.sql.prepare('INSERT OR IGNORE INTO task_migrations VALUES (?,?,?)').run(row.id, row.record_json, upgraded);
        this.sql.prepare('UPDATE tasks SET record_json=? WHERE id=?').run(upgraded, row.id);
      }
      if (defaultWorkspace) {
        const missing = this.sql.prepare(`SELECT id,record_json FROM tasks
          WHERE json_extract(record_json,'$.workflowVersion')=2
          AND COALESCE(json_extract(record_json,'$.workspacePath'),'')=''`).all() as TaskRow[];
        for (const row of missing) {
          const task=JSON.parse(row.record_json) as TaskRecord;
          const fixed=JSON.stringify({...task,workspacePath:resolve(task)});
          this.sql.prepare('UPDATE tasks SET record_json=? WHERE id=?').run(fixed,row.id);
          this.sql.prepare('UPDATE task_migrations SET migrated=? WHERE task_id=? AND migrated=?')
            .run(fixed,row.id,row.record_json);
        }
      }
      return rows.length;
    });
  }

  // Roll back only an untouched migration. Later history must never be lost.
  rollback(taskId: string) {
    return this.transaction(() => {
      const row = this.sql.prepare('SELECT original,migrated FROM task_migrations WHERE task_id=?').get(taskId) as
        { original: string; migrated: string } | undefined;
      if (!row) return false;
      return this.sql.prepare('UPDATE tasks SET record_json=? WHERE id=? AND record_json=?')
        .run(row.original, taskId, row.migrated).changes === 1;
    });
  }

  subscribe(listener: (event: RunEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  events(taskId: string, after = 0, limit = 500): RunEvent[] {
    const rows = this.sql.prepare('SELECT payload FROM run_events WHERE task_id=? AND seq>? ORDER BY seq LIMIT ?')
      .all(taskId, after, Math.max(1, Math.min(1000, limit))) as { payload: string }[];
    return rows.map(row => JSON.parse(row.payload));
  }

  hasEvent(runId: string, key: string) {
    return Boolean(this.sql.prepare('SELECT 1 FROM run_events WHERE run_id=? AND event_key=?').get(runId, key));
  }

  hasEventPrefix(runId: string, prefix: string) {
    return Boolean(
      this.sql.prepare('SELECT 1 FROM run_events WHERE run_id=? AND event_key IS NOT NULL AND substr(event_key, 1, length(?))=? LIMIT 1').get(runId, prefix, prefix),
    );
  }

  requirement(taskId: string, version: number) {
    const row = this.sql.prepare('SELECT payload FROM requirements WHERE task_id=? AND version=?').get(taskId, version);
    return row ? JSON.parse(String(row.payload)) as NonNullable<NonNullable<TaskRecord['runtime']>['requirement']> : undefined;
  }

  requirements(taskId: string): FrozenRequirement[] {
    const rows = this.sql.prepare('SELECT payload FROM requirements WHERE task_id=? ORDER BY version')
      .all(taskId) as { payload: string }[];
    return rows.map(row => JSON.parse(String(row.payload)) as FrozenRequirement);
  }

  record(task: TaskRecord, type: EventKind, detail: string, options: EventOptions = {}) {
    return this.write(task, [{ type, detail, options }])[0];
  }

  // Append several guarded events, their state transitions and their side
  // effects in one SQLite transaction. Used by recovery: a durable budget
  // extension without TaskRecovered (or the reverse) must not be observable.
  recordAll(task: TaskRecord, entries: EventEntry[]) {
    return this.write(task, entries);
  }

  private write(task: TaskRecord, entries: EventEntry[]) {
    const board = task.runtime;
    if (!board) throw new RunFailure('conflict', '缺少运行标识');
    const beforeBoard = structuredClone(board);
    const beforeTask = structuredClone(task);
    let events: RunEvent[];
    try {
      events = this.transaction(() => {
        const created: RunEvent[] = [];
        for (const entry of entries) {
          const event = this.append(task, entry.type, entry.detail, entry.options ?? {});
          if (event) created.push(event);
        }
        if (created.length) this.save(task);
        return created;
      });
    } catch (error) {
      Object.assign(task, beforeTask);
      Object.assign(board, beforeBoard);
      throw error;
    }
    for (const event of events) for (const listener of this.listeners) {
      try { listener(event); } catch { /* One disconnected client cannot undo a committed transition. */ }
    }
    return events;
  }

  private claimOwnership(task: TaskRecord, type: EventKind) {
    const board = task.runtime!;
    if (task.running && type === 'TaskCreated' && !board.ownerPid) board.ownerPid = process.pid;
    if (task.running && board.ownerPid === process.pid && board.ownerInstance !== this.instance) {
      this.sql.prepare('INSERT OR IGNORE INTO run_owners VALUES (?,?)').run(this.instance, process.pid);
      board.ownerInstance = this.instance;
      board.ownerStart = started ??= processStart(process.pid);
    } else if (!task.running) {
      board.ownerInstance = board.ownerStart = undefined;
    }
  }

  private append(task: TaskRecord, type: EventKind, detail: string, options: EventOptions) {
    const board = task.runtime!;
    const key = options.key ?? randomUUID();
    const existing = this.sql.prepare('SELECT payload FROM run_events WHERE run_id=? AND event_key=?')
      .get(board.runId, key);
    if (existing) {
      const prior = JSON.parse(String(existing.payload)) as RunEvent;
      if (prior.type !== type || prior.detail !== detail.slice(0, 1200) || (options.next && options.next !== prior.state) || prior.candidateId !== options.candidateId)
        throw new RunFailure('conflict', '不同事件不能复用幂等标识');
      // Replaying a keyed transition after recovery re-establishes the phase
      // it recorded. The original event stays the audit record; no duplicate
      // is appended and its commit has already been applied.
      if (options.next && board.state !== prior.state) {
        advance(task, prior.state);
        this.claimOwnership(task, type);
        this.save(task);
      }
      return undefined;
    }
    const latest = this.sql.prepare('SELECT seq,run_id FROM run_events WHERE task_id=? ORDER BY seq DESC LIMIT 1')
      .get(task.id) as { seq: number; run_id: string } | undefined;
    if ((latest?.seq ?? 0) !== board.seq || (type !== 'TaskCreated' && latest?.run_id !== board.runId))
      throw new RunFailure('conflict', '运行记录已变更，拒绝过期事件');
    if (options.next && ['Completed','PartiallyCompleted','AwaitingConfirmation'].includes(options.next) &&
        this.get<SteeringInput[]>(board.runId,'steering/inbox')?.length)
      throw new RunFailure('conflict','用户已更新需求，不能再确认旧版成果');
    if (options.next) advance(task, options.next);
    this.claimOwnership(task, type);
    const at = new Date().toISOString();
    const next: RunEvent = { id: randomUUID(), taskId: task.id, runId: board.runId,
      seq: ++board.seq, requirementVersion: board.requirementVersion, type, state: board.state,
      at, detail: detail.slice(0, 1200), candidateId: options.candidateId };
    board.updatedAt = at;
    if (type === 'RequirementConfirmed') {
      if (!board.requirement) throw new RunFailure('conflict', '不能确认空需求');
      this.sql.prepare('INSERT INTO requirements VALUES (?,?,?)').run(task.id, board.requirementVersion,
        JSON.stringify(board.requirement));
    }
    this.sql.prepare('INSERT INTO run_events VALUES (?,?,?,?,?)')
      .run(task.id, board.seq, board.runId, key, JSON.stringify(next));
    options.commit?.();
    return next;
  }

  // Re-establish a phase that was already recorded before an interruption.
  // Recovery continues from a restored checkpoint without appending a second
  // copy of the transition events that created the recorded phase.
  restorePhase(task: TaskRecord, target: RunState) {
    const board = task.runtime;
    if (!board) throw new RunFailure('conflict', '缺少运行标识');
    if (board.state === target) return;
    const queue: RunState[][] = [[board.state]];
    const seen = new Set<RunState>([board.state]);
    let path: RunState[] | undefined;
    while (queue.length && !path) {
      const current = queue.shift()!;
      for (const step of transitions[current[current.length - 1]]) {
        if (seen.has(step)) continue;
        if (step === target) { path = [...current.slice(1), step]; break; }
        if (!activeStates.includes(step)) continue;
        seen.add(step);
        queue.push([...current, step]);
      }
    }
    if (!path) throw new RunFailure('conflict', '无法恢复已记录的运行阶段 ' + board.state + ' → ' + target);
    const beforeBoard = { ...board };
    const flags = { running: task.running, state: task.state, paused: task.paused };
    try {
      for (const step of path) advance(task, step);
      this.save(task);
    } catch (error) {
      Object.assign(board, beforeBoard);
      Object.assign(task, flags);
      throw error;
    }
  }

  interruptAbandoned() {
    const rows = this.sql.prepare("SELECT id, record_json FROM tasks WHERE json_extract(record_json,'$.running') = 1").all() as TaskRow[];
    for (const row of rows) {
      const task = JSON.parse(row.record_json) as TaskRecord;
      const instance = task.runtime?.ownerInstance;
      if(ownership(this.sql,task.runtime)!=='absent')continue;
      if (instance) this.sql.prepare('DELETE FROM run_owners WHERE instance=?').run(instance);
      closePending(task, '进程中断，需核对操作状态');
      if (!task.runtime) {
        task.runtime = newBoard(task, task.alignment?.request ?? task.stream.filter(i => i.kind === 'user').at(-1)?.content ?? '',
          task.workspacePath ?? '', '');
        this.record(task, 'TaskCreated', '导入中断的旧会话');
        this.record(task, 'StateChanged', '旧版本没有可验证的检查点', { next: 'Understanding' });
      }
      const board = task.runtime;
      if (isTerminal(board.state)) {
        task.running = task.paused = false;
        this.save(task);
        continue;
      }
      board.recovery = { reason: '执行进程已退出', previousState: board.state === 'Created' ? 'Understanding' :
        board.state === 'Recovering' ? board.requirement ? 'Planning' : 'Understanding' :
        board.state === 'Paused' ? board.resumeState ?? 'Paused' : board.state,
        unresolved: this.unknown(board.runId) };
      task.paused = true;
      task.running = false;
      board.ownerPid = undefined;
      board.ownerInstance = board.ownerStart = undefined;
      if (board.state === 'Created') this.record(task, 'StateChanged', '恢复启动', { next: 'Understanding' });
      if (board.state === 'AwaitingConfirmation') {
        board.recovery = undefined;
        task.paused = false;
        this.record(task, 'TaskInterrupted', '确认前中断，保留需求清单');
      } else {
        this.record(task, 'TaskInterrupted', '执行中断，等待安全恢复', {
          next: board.state === 'Paused' ? undefined : 'Paused',
          commit: () => {
            this.sql.prepare("UPDATE run_operations SET state='unknown' WHERE run_id=? AND state='pending'").run(board.runId);
          },
        });
      }
    }
  }

  // Synchronous, multi-connection read/modify/write. Additional puts in the
  // callback (an immutable patch, for example) commit with the state change.
  update<T, R>(runId:string, name:string, empty:()=>T, change:(state:T)=>R):R {
    return this.transaction(()=>{
      const state=this.get<T>(runId,name) ?? empty();
      const result=change(state);
      if(result instanceof Promise)throw new RunFailure('conflict','运行记录更新必须同步');
      this.put(runId,name,state);
      return result;
    });
  }

  put(runId: string, name: string, value: unknown) {
    this.sql.prepare('INSERT OR REPLACE INTO run_data VALUES (?,?,?)')
      .run(runId, name, gzipSync(JSON.stringify(value)));
  }

  get<T>(runId: string, name: string): T | undefined {
    const row = this.sql.prepare('SELECT payload FROM run_data WHERE run_id=? AND name=?').get(runId, name);
    return row ? JSON.parse(gunzipSync(row.payload as Uint8Array, { maxOutputLength: 128 * 1024 * 1024 }).toString()) as T : undefined;
  }

  // The same SQLite writer lock is taken by publish admission. Exactly
  // one of a steering receipt or the old version's publication can win.
  enqueue(taskId:string,change:SteeringInput) {
    if(!change||typeof change.runId!=='string'||!Number.isSafeInteger(change.version)||
       typeof change.key!=='string'||!/^[a-zA-Z0-9._-]{1,120}$/.test(change.key)||
       typeof change.content!=='string'||!change.content.trim()||change.content.length>100000)
      throw new RunFailure('requirement','无效的补充指令');
    const {runId,version,key,content}=change;
    return this.update<SteeringInput[],{accepted:true;duplicate:boolean;version:number}>(runId,'steering/inbox',()=>[],queue=>{
      if(!this.sql.prepare('SELECT 1 FROM run_events WHERE task_id=? AND run_id=? LIMIT 1').get(taskId,runId))
        throw new RunFailure('conflict','补充指令不属于本会话');
      const name='steering/receipt/'+digest([taskId,key]);
      const prior=this.get<SteeringInput>('task-receipts',name);
      if(prior && prior.runId!==runId){
        if(prior.content!==content)throw new RunFailure('conflict','指令编号已用于其他要求');
        return {accepted:true,duplicate:true,version:prior.version+1};
      }
      const found=queue.find(c=>c.key===key);
      if(found){
        if(found.content!==content||found.version!==version)throw new RunFailure('conflict','指令编号已用于不同内容');
        return {accepted:true,duplicate:true,version:version+1};
      }
      const row=this.sql.prepare('SELECT record_json FROM tasks WHERE id=?').get(taskId);
      const task=row&&JSON.parse(String(row.record_json)) as TaskRecord;
      const b=task?.runtime;
      if(!task?.running||b?.runId!==runId||b.requirementVersion!==version||b.publishedRevision||
        this.sql.prepare("SELECT 1 FROM run_operations WHERE run_id=? AND op_key LIKE 'publish/%' AND state!='failed'").get(runId))
        throw new RunFailure('conflict','本轮已结束、正在发布或版本已更新');
      if(queue.length>=32)throw new RunFailure('requirement','补充指令队列已满');
      queue.push({runId,version,key,content});
      this.put('task-receipts',name,{runId,version,key,content});
      return {accepted:true,duplicate:false,version:version+1};
    });
  }

  operation<T>(runId: string, key: string) {
    const row = this.sql.prepare('SELECT state,result_json FROM run_operations WHERE run_id=? AND op_key=?').get(runId, key);
    return row ? { state: String(row.state) as OpState, result: JSON.parse(String(row.result_json ?? 'null')) as T } : undefined;
  }

  assertSettled(runId: string, includePending = false) {
    const row = this.sql.prepare("SELECT op_key FROM run_operations WHERE run_id=? AND (state='unknown' OR (? AND state='pending')) LIMIT 1")
      .get(runId, Number(includePending));
    if (row) throw new RunFailure('conflict', '操作中断待核对 ' + row.op_key);
  }

  lastUnconfirmedModel(model:string) {
    return lastUnconfirmedModel(this.sql,model);
  }

  unknown(runId: string) {
    return this.sql.prepare("SELECT op_key FROM run_operations WHERE run_id=? AND state IN ('unknown','pending') ORDER BY op_key")
      .all(runId).map(row => String(row.op_key));
  }

  begin<T>(runId: string, key: string, input: unknown): { replay: false } | { replay: true; result: T } {
    return this.transaction(() => {
      if(key.startsWith('publish/')&&this.get<SteeringInput[]>(runId,'steering/inbox')?.length)
        throw new RunFailure('conflict','用户已更新需求，旧版本不得发布');
      const hash = digest(input);
      const existing = this.sql.prepare('SELECT * FROM run_operations WHERE run_id=? AND op_key=?').get(runId, key) as unknown as Operation | undefined;
      if (existing) {
        if (existing.input_hash !== hash) throw new RunFailure('conflict', '操作参数与检查点不一致');
        if (existing.state === 'done') return { replay: true, result: JSON.parse(existing.result_json!) as T };
        if (existing.state !== 'failed') throw new RunFailure('conflict', '操作结果未知，必须先核对 ' + key);
      }
      this.sql.prepare("INSERT OR REPLACE INTO run_operations VALUES (?,?,?,'pending',NULL,?)")
        .run(runId, key, hash, new Date().toISOString());
      return { replay: false };
    });
  }

  settle(runId: string, key: string, state: Exclude<OpState, 'pending'>, result: unknown = null, task?: TaskRecord, commit?: () => void) {
    this.transaction(() => {
      const changed = this.sql.prepare("UPDATE run_operations SET state=?, result_json=?, updated_at=? WHERE run_id=? AND op_key=? AND state IN ('pending','unknown')")
        .run(state, JSON.stringify(result), new Date().toISOString(), runId, key);
      if (changed.changes !== 1) throw new RunFailure('conflict', '操作已结束或不存在');
      commit?.();
      if (task) this.save(task);
    });
  }

  reconcilePublication(task: TaskRecord, id: string, revision: string, confirm:()=>void) {
    const board = task.runtime!;
    if (!board.recovery) throw new RunFailure('conflict', '中断任务已变更');
    this.record(task, 'OperationReconciled', '已核对并补全本地发布，工作区与完整候选一致', {
      candidateId: id, commit: () => {
        const result = this.sql.prepare("UPDATE run_operations SET state='done', result_json=?, updated_at=? WHERE run_id=? AND op_key=? AND input_hash=? AND state IN ('unknown','pending')")
          .run(JSON.stringify(revision), new Date().toISOString(), board.runId, 'publish/' + id,
            digest([revision,board.requirement?.digest]));
        if (result.changes !== 1) throw new RunFailure('conflict', '发布状态已变更');
        confirm();
        board.publishedRevision = revision;
        board.bestCandidateId = id;
        board.recovery = { ...board.recovery!, unresolved: this.unknown(board.runId) };
      },
    });
  }

  reconcile(task:TaskRecord, key:string, note:string) {
    const board=task.runtime!;
    if (!board.recovery || !note.trim()) throw new RunFailure('conflict', '中断任务已变更');
    this.record(task,'OperationReconciled',key+' · 用户核实未生效 · '+note,{
      commit:()=>{
        const result=this.sql.prepare("UPDATE run_operations SET state='failed', updated_at=? WHERE run_id=? AND op_key=? AND state IN ('unknown','pending')")
          .run(new Date().toISOString(),board.runId,key);
        if (result.changes!==1) throw new RunFailure('conflict', '操作状态已变化');
        board.recovery={...board.recovery!,unresolved:this.unknown(board.runId)};
      },
    });
  }

  checkpoint(runId: string, id: string, payload: Uint8Array) {
    this.sql.prepare('INSERT INTO run_checkpoints VALUES (?,?,?)').run(runId, id, payload);
  }

  readCheckpoint(runId: string, id: string) {
    return this.sql.prepare('SELECT payload FROM run_checkpoints WHERE run_id=? AND checkpoint_id=?')
      .get(runId, id)?.payload as Uint8Array | undefined;
  }
}

export function lastUnconfirmedModel(sql:DatabaseSync,model:string) {
  // A CLI can die before interruptAbandoned changes pending to unknown.
  // Project only ownership fields. The read-only preflight must not perform
  // recovery, read the prompt or claim a running sibling's operation.
  const rows=sql.prepare(`SELECT state,CASE WHEN state='pending' THEN run_id END AS owner,MAX(updated_at) AS at
    FROM run_operations WHERE state IN ('pending','unknown') AND op_key GLOB 'model/*'
    AND substr(op_key,-length(?))=? GROUP BY state,owner`).all('/'+model,'/'+model);
  let latest=0;
  for(const row of rows) {
    if(row.state==='unknown'){
      latest=Date.parse(String(row.at));
      continue;
    }
    const owner=sql.prepare(`SELECT json_extract(record_json,'$.runtime.ownerPid') AS ownerPid,
      json_extract(record_json,'$.runtime.ownerInstance') AS ownerInstance,
      json_extract(record_json,'$.runtime.ownerStart') AS ownerStart
      FROM tasks WHERE id=(SELECT task_id FROM run_events WHERE run_id=? LIMIT 1)
      AND json_extract(record_json,'$.runtime.runId')=? AND json_extract(record_json,'$.running')=1`)
      .get(row.owner,row.owner) as Owner|undefined;
    if(ownership(sql,owner)!=='live')return Infinity;
  }
  return latest;
}
