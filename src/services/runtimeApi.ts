import type { TaskRecord } from '../types/domain';
import type { ExecutionPreferences, RequirementHistory, RunEvent } from '../types/runtime';
import type { ProjectKnowledge, PreferenceRole } from '../types/learning';

async function request<T>(id: string, resource: string, body?: object, signal?: AbortSignal): Promise<T> {
  const url = '/api/tasks/' + encodeURIComponent(id) + '/' + resource;
  const response = await fetch(url, {
    method: !body ? 'GET' : resource === 'preferences' ? 'PUT' : 'POST',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store', signal,
  });
  const data = await response.json();
  if (!response.ok || data?.error) throw new Error(data?.error || '本地引擎未确认操作');
  return data as T;
}

export function isStaleTask(previous: TaskRecord | undefined, update: TaskRecord): boolean {
  if (!previous) return false;
  if (update.turnCount < previous.turnCount || (update.optionsVersion ?? 0) < (previous.optionsVersion ?? 0)) return true;
  if (!previous.runtime) return false;
  return !update.runtime || update.runtime.seq < previous.runtime.seq ||
    (update.runtime.seq === previous.runtime.seq && update.runtime.runId !== previous.runtime.runId);
}

export async function runtimeTask(id: string) {
  const { task } = await request<{ task: TaskRecord }>(id, 'runtime',undefined,AbortSignal.timeout(10000));
  if (task?.id !== id) throw new Error('会话标识不匹配');
  return task;
}

export async function requirementHistory(id: string, signal?: AbortSignal): Promise<RequirementHistory> {
  const data = await request<RequirementHistory>(id, 'requirements', undefined, signal);
  if (!data || (data.currentVersion !== null && typeof data.currentVersion !== 'number') ||
      !Array.isArray(data.versions) ||
      data.versions.some(entry => !entry?.requirement || typeof entry.requirement.version !== 'number' ||
        !Array.isArray(entry.requirement.acceptance) || typeof entry.integrityOk !== 'boolean')) {
    throw new Error('需求版本记录格式不正确');
  }
  return data;
}

export async function runEvents(id: string, after: number, signal: AbortSignal) {
  const { events } = await request<{ events: RunEvent[] }>(id, 'events?after=' + after, undefined, signal);
  if (!Array.isArray(events) || events.some((e, i) => e.taskId !== id || e.seq !== after + i + 1))
    throw new Error('操作记录序号不连续，请刷新重试');
  return events;
}

export type RunCommand = { action: 'preferences'; preferences: ExecutionPreferences; budgetCny?: number }
  | { action: 'recover'; additionalCny?: number; additionalTokens?: number; additionalMs?: number }
  | { action: 'reconcile'; operation: string; note: string; outcome: 'notApplied' };

export async function changeRun(current: TaskRecord, { action, ...fields }: RunCommand) {
  const { turnCount, id, runtime } = current;
  const { ok, task } = await request<{ ok: boolean; task: TaskRecord }>(id, action, {
    turnCount, seq: runtime?.seq, runId: runtime?.runId, ...fields,
    previous: action === 'preferences' ? current.preferences ?? null : undefined,
    optionsVersion: action === 'preferences' ? current.optionsVersion ?? 0 : undefined,
  }, action === 'preferences' ? AbortSignal.timeout(15000) : undefined);
  const advanced = action === 'recover' && runtime?.superseded && task?.runtime?.steering?.from === runtime.runId &&
    task.runtime.requirementVersion === runtime.requirementVersion + 1 && task.turnCount === turnCount + task.runtime.steering.changes.length &&
    task.runtime.seq > runtime.seq;
  if (!ok || task?.id !== id || isStaleTask(current, task) || !advanced && (task.turnCount !== turnCount ||
      (action !== 'preferences' && (!runtime || task.runtime?.runId !== runtime.runId || task.runtime.seq <= runtime.seq))))
    throw new Error('操作结果未确认，请刷新后核对');
  if (action==='preferences' && 'preferences' in fields && (
    (fields.budgetCny !== undefined && task.budgetCny !== fields.budgetCny) ||
    (task.optionsVersion !== undefined && task.optionsVersion !== (current.optionsVersion ?? 0)+1) ||
    JSON.stringify(task.preferences) !== JSON.stringify(fields.preferences)))
    throw new Error('保存结果与提交的执行选项不一致，请刷新后核对');
  return task;
}

export type KnowledgeEdit =
  | { action: 'toggle'; enabled: boolean }
  | { action: 'enable'; id: string; enabled: boolean }
  | { action: 'save'; text: string; id?: string; role?: PreferenceRole | 'all' }
  | { action: 'delete'; id: string }
  | { action: 'clear'; approved: true }
  | { action: 'test' | 'activate' | 'rollback' | 'disable' | 'delete'; id: string; version: number; approved?: boolean };

export async function knowledgeFor(task: TaskRecord, update?: { revision: string; edit: KnowledgeEdit }, signal?: AbortSignal) {
  const data = await request<ProjectKnowledge>(task.id, update && 'version' in update.edit ? 'recipes' : 'knowledge',
    update && { turnCount: task.turnCount, revision: update.revision, ...update.edit }, signal);
  if (!data?.revision || !Array.isArray(data.entries) || !Array.isArray(data.recipes))
    throw new Error('未能读取项目记忆版本');
  return data;
}
