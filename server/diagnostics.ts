import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { release } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { Zip, ZipDeflate, strToU8 } from 'fflate/browser';

const desktopEvents = 'startup ready shutdown startup-error main-error renderer-error renderer-warning renderer-gone load-error unresponsive responsive engine-error request connection export-error';
const routes = 'bootstrap health events benchmarks scores state/sync workspace/create workspace/inspect providers/secret providers/test providers/sync-models tasks tasks/messages tasks/pause tasks/resume tasks/abort tasks/events tasks/permissions tasks/requirements tasks/knowledge tasks/recipes tasks/runtime tasks/preferences tasks/recover tasks/reconcile tasks/summary tasks/compress tasks/merge tasks/memories';
const states = 'Created Understanding AwaitingConfirmation Planning Executing Verifying Reviewing Reworking Replanning AwaitingPermission Paused Recovering Completed PartiallyCompleted Failed Cancelled';
const kinds = 'TaskCreated RequirementConfirmed PlanGenerated AgentAssigned ExecutionStarted ArtifactChanged VerificationFinished ReviewFinished ReworkRequested CandidateSelected BudgetExceeded CheckpointCreated TaskRecovered TaskCompleted StateChanged TaskInterrupted PermissionRequested PermissionResolved RequirementInvalidated OperationReconciled PlanReviewed RouteChanged MemoryUsed NodeChanged TaskFailed TaskCancelled TaskPartial BudgetExtended';
const skills = 'task_decomposition greenfield_codegen surgical_edit visual_webgl_ui cli_test_verification blind_code_review visual_critique research_synthesis';
const allowed = (value: unknown, values: string) => typeof value === 'string' && values.split(' ').includes(value) ? value : undefined;
const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const timestamp = (value: unknown) => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? value : undefined;
const now = () => new Date().toISOString();
type Fields = Record<string, unknown>;

// Revalidate persisted lines too. Never serialize incoming messages, URLs or stacks.
function desktopRow(row: Fields) {
  const event = allowed(row.event, desktopEvents);
  const at = timestamp(row.at);
  if (!event || !at) return;
  const message = String(row.message ?? row.reason ?? '');
  const reason = message.match(/\b(TypeError|ReferenceError|RangeError|SyntaxError|AbortError|TimeoutError|ERR_[A-Z_]+|ENOSPC|ENOENT|EACCES|EPERM|EADDRINUSE|ECONNRESET|ETIMEDOUT|SQLITE_BUSY|SQLITE_ERROR|crashed|killed|oom|abnormal-exit|launch-failed|integrity-failure)\b/)?.[1];
  return {
    at, event, reason: reason?.startsWith('ERR_') ? allowed(reason, 'ERR_FAILED ERR_CONNECTION_REFUSED ERR_CONNECTION_RESET ERR_TIMED_OUT ERR_FILE_NOT_FOUND') : reason,
    code: number(row.code), line: number(row.line), column: number(row.column),
    method: allowed(row.method, 'GET POST PUT PATCH DELETE OPTIONS'), route: allowed(row.route, routes),
    status: number(row.status), ms: number(row.ms),
    outcome: allowed(row.outcome, 'connected untested error'),
  };
}

function* desktopRows(dir: string) {
  for (const name of ['previous.jsonl', 'current.jsonl']) {
    const file = join(dir, name);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const row = desktopRow(JSON.parse(line));
        if (row) yield row;
      } catch { /* A crash can truncate the last line. */ }
    }
  }
}

function aliases(prefix: string) {
  const ids = new Map<unknown, string>();
  return (id: unknown) => {
    if (!id) return undefined;
    if (!ids.has(id)) ids.set(id, prefix + (ids.size + 1));
    return ids.get(id);
  };
}

function sources(dir: string, db: DatabaseSync) {
  const task = aliases('task-'), run = aliases('run-'), model = aliases('model-');
  function* rows(sql: string, select: (row: Fields) => Fields) {
    for (const row of db.prepare(sql).iterate()) {
      yield { at: timestamp(row.at), task: task(row.task_id), run: run(row.run_id), seq: number(row.seq), ...select(row) };
    }
  }
  // One read-only snapshot. Do not export request bodies, event detail, command results or the database itself.
  return {
    desktop: desktopRows(dir),
    runs: rows(`SELECT task_id, seq, run_id, json_extract(payload,'$.at') AS at,
      json_extract(payload,'$.type') AS kind, json_extract(payload,'$.state') AS state
      FROM run_events WHERE json_valid(payload) ORDER BY task_id, seq`,
      r => ({ type: allowed(r.kind, kinds), state: allowed(r.state, states) })),
    audit: rows('SELECT task_id, seq, event_type, tokens, created_at AS at FROM audit_events ORDER BY id',
      r => ({ type: allowed(r.event_type, 'state tool policy context config verdict usage'), tokens: number(r.tokens) })),
    actions: rows(`SELECT task_id, turn, model_id, slot_id, action_skill, tool_success_rate, tokens,
      latency_ms, final_score, created_at AS at FROM model_action_events ORDER BY id`, r => ({
      model: model(r.model_id), turn: number(r.turn), skill: allowed(r.action_skill, skills),
      slot: allowed(r.slot_id, 'head eyes throat chest right_arm left_arm torso legs'),
      score: number(r.final_score), toolSuccess: number(r.tool_success_rate), tokens: number(r.tokens), ms: number(r.latency_ms),
    })),
    operations: rows('SELECT run_id, state, updated_at AS at FROM run_operations',
      r => ({ state: allowed(r.state, 'pending done failed unknown') })),
  };
}

async function archive(dir: string, dbPath: string, output: string, version: string) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let fd;
  try {
    db.exec('BEGIN');
    const handle = fs.openSync(output, 'wx', 0o600);
    fd = handle;
    const zip = new Zip((error, chunk) => {
      if (error) throw error;
      fs.writeFileSync(handle, chunk);
    });
    const counts: Record<string, number> = {};
    const createdAt = now();
    for (const [name, rows] of Object.entries(sources(dir, db))) {
      const file = new ZipDeflate(name + '.jsonl', { level: 3 });
      zip.add(file);
      let batch = '';
      counts[name] = 0;
      for (const row of rows) {
        batch += JSON.stringify(row) + '\n';
        if (++counts[name] % 500 === 0) {
          file.push(strToU8(batch));
          batch = '';
          await setImmediate();
        }
      }
      file.push(strToU8(batch), true);
    }
    const manifest = new ZipDeflate('manifest.json');
    zip.add(manifest);
    manifest.push(strToU8(JSON.stringify({
      format: 1, version, createdAt, platform: process.platform, arch: process.arch, os: release(),
      electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node, counts,
      notes: '时间为 UTC。任务、运行和模型编号仅在本压缩包内有效。桌面日志保留最近两份，每份约 2 MiB。其余为本机保留的全部结构化事件。',
    }, null, 2)), true);
    zip.end();
  } finally {
    db.close();
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function createDiagnostics(profile: string, version: string) {
  const dir = join(profile, 'Diagnostics');
  const current = join(dir, 'current.jsonl');
  function record(event: string, fields: Fields = {}) {
    try {
      const row = desktopRow({ ...fields, event, at: now() });
      if (!row) return;
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      if ((fs.statSync(current, { throwIfNoEntry: false })?.size ?? 0) >= 2 * 1024 * 1024) {
        fs.renameSync(current, join(dir, 'previous.jsonl'));
      }
      fs.appendFileSync(current, JSON.stringify(row) + '\n', { mode: 0o600 });
    } catch { /* Diagnostics must never interrupt normal operation. */ }
  }
  return {
    record,
    request(method: string, url: string, status: number, ms: number) {
      const route = url.split('?')[0].slice(5).replace(/^(providers|tasks)\/[^/]+(\/|$)/, '$1$2')
        .replace(/^tasks\/permissions\/.*$/, 'tasks/permissions');
      record('request', { method, route, status, ms });
    },
    async save(destination: string, dbPath: string) {
      const tmp = destination + '.' + randomUUID() + '.tmp';
      try {
        await archive(dir, dbPath, tmp, version);
        fs.renameSync(tmp, destination);
      } finally { fs.rmSync(tmp, { force: true }); }
    },
  };
}
