import type {
  AnatomicalSlotId,
  BenchmarkRow,
  ModelConfig,
  ModelSkillSummary,
  PermissionTierId,
  PolicyRuleItem,
  ProviderConfig,
  RigSlotAssignment,
  TaskControlAction,
  TaskDecision,
  TaskHistoryEdit,
  TaskRecord,
  WorkMode,
  WorkspaceInspection,
} from '../types/domain';

export interface BootstrapPayload {
  executionChannel?: 'hy4-free' | 'offline';
  supportsModelEdits?: boolean;
  workBuddyModelIds?: readonly string[];
  settings: {
    mode: WorkMode;
    activePermissionTier: PermissionTierId;
    activePresetId: string;
    activeTaskId: string;
    workspacePath: string;
  };
  workspace: WorkspaceInspection | null;
  providers: ProviderConfig[];
  models: ModelConfig[];
  rigSlots: Record<AnatomicalSlotId, RigSlotAssignment>;
  policyRules: PolicyRuleItem[];
  benchmarks: BenchmarkRow[];
  modelScores?: ModelSkillSummary[];
  tasks: TaskRecord[];
}

const DEFAULT_TIMEOUT_MS = 20_000;
const NETWORK_PROBE_TIMEOUT_MS = 45_000;

async function fetchWithTimeout(input: string, init?: RequestInit, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<Response> {
  if (typeof AbortController === 'undefined') {
    return fetch(input, init);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function readJson<T>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function fetchBootstrap(): Promise<BootstrapPayload | null> {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') return null;
  try {
    const res = await fetchWithTimeout('/api/bootstrap', { cache: 'no-store' });
    if (!res.ok) return null;
    return await readJson<BootstrapPayload>(res);
  } catch {
    return null;
  }
}

export async function syncStateToBackend(
  payload: Record<string, unknown>,
  options?: { keepalive?: boolean } | ((version: string) => void),
): Promise<string | undefined> {
  const acknowledge = typeof options === "function" ? options : undefined;
  try {
    const res = await fetchWithTimeout('/api/state/sync', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      ...(typeof options !== "function" && options?.keepalive ? { keepalive: true } : {}),
    });
    const data = await res.json();
    if (!res.ok || data.ok !== true) return data.error || '本地引擎未确认设置同步';
    if (acknowledge) {
      if (typeof data.configuration!=='string' || !/^[a-f0-9]{64}$/.test(data.configuration))
        return '本地引擎未确认权限与角色版本，请刷新后再发送';
      acknowledge(data.configuration);
    }
  } catch {
    return '无法同步设置，请检查本地引擎连接';
  }
}

interface ProviderSecretResult {
  ok: boolean;
  storedInKeychain: boolean;
  detail?: string;
  error?: string;
  provider?: ProviderConfig;
}

export async function apiSaveProviderSecret(
  providerId: string,
  secret: string,
  verify = false,
): Promise<ProviderSecretResult | null> {
  try {
    const res = await fetchWithTimeout(
      `/api/providers/${encodeURIComponent(providerId)}/secret`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ secret, verify }),
      },
      verify ? NETWORK_PROBE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS,
    );
    const result = await readJson<ProviderSecretResult>(res);
    if (!result) return null;
    const detail = result.detail ?? result.error;
    if (!res.ok) {
      return detail ? { ...result, ok: false, detail } : null;
    }
    return detail ? { ...result, detail } : result;
  } catch {
    return null;
  }
}

export async function apiTestProvider(providerId: string): Promise<{
  result: { ok: boolean; status: 'connected' | 'untested' | 'error'; latencyMs: number; detail: string };
  provider?: ProviderConfig;
} | null> {
  try {
    const res = await fetchWithTimeout(
      `/api/providers/${encodeURIComponent(providerId)}/test`,
      { method: 'POST' },
      NETWORK_PROBE_TIMEOUT_MS,
    );
    const data = await readJson<{
      result?: { ok: boolean; status: 'connected' | 'untested' | 'error'; latencyMs: number; detail: string };
      provider?: ProviderConfig;
      detail?: string;
      error?: string;
    }>(res);
    if (!res.ok) {
      const detail = data?.detail ?? data?.error;
      if (detail) {
        return {
          result: { ok: false, status: 'untested', latencyMs: 0, detail },
          ...(data?.provider ? { provider: data.provider } : {}),
        };
      }
      return null;
    }
    return data?.result ? { result: data.result, provider: data.provider } : null;
  } catch {
    return null;
  }
}

export async function apiSyncProviderModels(providerId: string): Promise<{
  ok: boolean;
  models?: ModelConfig[];
  addedCount?: number;
  detail?: string;
} | null> {
  try {
    const res = await fetchWithTimeout(
      `/api/providers/${encodeURIComponent(providerId)}/sync-models`,
      { method: 'POST' },
      NETWORK_PROBE_TIMEOUT_MS,
    );
    const data = await readJson<{
      ok?: boolean;
      models?: ModelConfig[];
      addedCount?: number;
      detail?: string;
      error?: string;
    }>(res);
    if (!data) return null;
    const detail = data.detail ?? data.error;
    if (!res.ok) {
      return { ok: false, detail: detail || `同步请求失败（HTTP ${res.status}）` };
    }
    return {
      ok: Boolean(data.ok),
      models: data.models,
      addedCount: data.addedCount,
      detail,
    };
  } catch {
    return null;
  }
}

export async function apiInspectWorkspace(
  targetPath: string,
  taskId?: string,
): Promise<{ ok: boolean; workspace?: WorkspaceInspection; task?: TaskRecord; error?: string }> {
  try {
    const res = await fetchWithTimeout('/api/workspace/inspect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: targetPath, taskId }),
    });
    const data = await readJson<{
      ok?: boolean;
      workspace?: WorkspaceInspection; task?: TaskRecord;
      error?: string;
    }>(res);
    if (!res.ok || data?.ok !== true || !data.workspace?.path?.trim()) {
      return { ok: false, error: data?.error || '无法读取该目录' };
    }
    return { ok: true, workspace: data.workspace, task: data.task };
  } catch {
    return { ok: false, error: '本地引擎未连接或响应超时' };
  }
}

export async function apiCreateWorkspace(
  input: { name: string; taskId?: never } | { path: string; taskId: string },
): Promise<{ ok: boolean; workspace?: WorkspaceInspection; task?: TaskRecord; error?: string }> {
  try {
    const res = await fetchWithTimeout('/api/workspace/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    const data = await readJson<{
      ok?: boolean;
      workspace?: WorkspaceInspection; task?: TaskRecord;
      error?: string;
    }>(res);
    if (!res.ok || data?.ok !== true || !data.workspace?.path?.trim()) {
      return { ok: false, error: data?.error || '无法确认新目录的路径' };
    }
    return { ok: true, workspace: data.workspace, task: data.task };
  } catch {
    return { ok: false, error: '本地引擎未连接或响应超时' };
  }
}

export async function apiEditTaskHistory(taskId: string, edit: TaskHistoryEdit): Promise<string | undefined> {
  try {
    const res = await fetchWithTimeout(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(edit),
    });
    const data = await readJson<{ ok?: boolean; task?: TaskRecord; error?: string }>(res);
    if (!res.ok || !data?.ok || data.task?.id !== taskId ||
        ('title' in edit ? data.task.title !== edit.title : data.task.archived !== edit.archived)) {
      return data?.error || '本地引擎未确认会话修改';
    }
  } catch {
    return '无法保存会话修改，请检查本地引擎连接';
  }
}

export async function apiCreateTask(task: TaskRecord): Promise<{ task: TaskRecord } | { error: string }> {
  try {
    const res = await fetchWithTimeout('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task }),
    });
    const data = await readJson<{ ok?: boolean; task?: TaskRecord; error?: string }>(res);
    if (!res.ok || !data?.ok || data.task?.id !== task.id ||
        (task.workspacePath && task.workspacePath !== data.task.workspacePath)) {
      return { error: data?.error || '本地引擎未确认会话及目录' };
    }
    return { task: data.task };
  } catch {
    return { error: '未收到会话创建确认，请检查本地引擎连接' };
  }
}

export async function apiSteerTask(taskId: string, change: import('../types/runtime').SteeringInput) {
  try {
    const res = await fetchWithTimeout(`/api/tasks/${encodeURIComponent(taskId)}/steer`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(change),
    });
    const receipt = await readJson<{ok?:boolean;accepted?:boolean;runId?:string;key?:string;version?:number;error?:string}>(res);
    if (!res.ok || !receipt?.ok || receipt.accepted !== true || receipt.key !== change.key ||
        receipt.runId !== change.runId || receipt.version !== change.version + 1) {
      return receipt?.error || '未确认本次补充，请核对需求版本';
    }
  } catch {
    return '未收到补充确认，重试未改动的草稿会沿用原编号';
  }
}

export async function apiSendTaskMessage(
  taskId: string, message: string | TaskDecision, selection: { coordinatorModelId: string; turnCount: number }, workspacePath?: string, optionsVersion = 0, configuration?: string,
): Promise<string | undefined> {
  try {
    const res = await fetchWithTimeout(`/api/tasks/${encodeURIComponent(taskId)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-frankenstein-workflow': '2',
        'x-frankenstein-options': String(optionsVersion),
        ...(configuration ? { 'x-frankenstein-configuration':configuration } : {}),
        ...(workspacePath ? { 'x-frankenstein-workspace': encodeURIComponent(workspacePath) } : {}) },
      body: JSON.stringify({ ...selection, ...(typeof message === 'string' ? { content: message } : { decision: message }) }),
    });
    const data = await readJson<{
      ok?: boolean;
      accepted?: boolean;
      coordinatorModelId?: string;
      turnCount?: number;
      error?: string;
    }>(res);
    if (!res.ok || data?.ok !== true || data.accepted !== true) {
      return data?.error || '本地引擎未确认发送，请检查会话后重试';
    }
    if (data.coordinatorModelId !== selection.coordinatorModelId || data.turnCount !== selection.turnCount + 1) {
      return '本地引擎未确认所选主控和轮次，请刷新会话后核对';
    }
  } catch {
    return '未收到发送确认，请检查本地引擎连接';
  }
}

export async function apiControlTask(
  { id, turnCount, runtime }: TaskRecord, action: TaskControlAction,
): Promise<{ task: TaskRecord } | { error: string }> {
  try {
    const res = await fetchWithTimeout(`/api/tasks/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ turnCount, runId: runtime?.runId, seq: runtime?.recovery ? runtime.seq : undefined }),
    });
    const data = await readJson<{ ok?: boolean; task?: TaskRecord; aborted?: boolean; error?: string }>(res);
    const task = data?.task;
    if (res.ok && data?.ok === true && task?.id === id && task.turnCount === turnCount &&
        (action === 'abort'
          ? data.aborted === true && task.running === false && task.state === '已停止'
          : task.running === true && task.paused === (action === 'pause'))) {
      return { task };
    }
    return { error: data?.error || '执行器未确认，请重试' };
  } catch {
    return { error: '无法获取执行器确认，请检查本地引擎连接' };
  }
}

export async function apiSummarizeTask(taskId: string): Promise<{ task: TaskRecord } | { error: string }> {
  try {
    const res = await fetchWithTimeout(`/api/tasks/${encodeURIComponent(taskId)}/summary`, { method: 'POST' });
    const data = await readJson<{ ok?: boolean; task?: TaskRecord; error?: string }>(res);
    const task = data?.task;
    const snapshot = task?.stream.at(-1);
    if (res.ok && data?.ok === true && task?.id === taskId && snapshot?.kind === 'task_summary' &&
        snapshot.summary && [snapshot.summary.preservedRequirements, snapshot.summary.preservedDecisions,
          snapshot.summary.pendingItems].every(values => Array.isArray(values) && values.every(v => typeof v === 'string'))) {
      return { task };
    }
    return { error: data?.error || '本地引擎未确认生成摘要，请重试' };
  } catch {
    return { error: '无法获取摘要，请检查本地引擎连接' };
  }
}

export async function apiResolvePermission(
  taskId: string,
  itemId: string,
  decision: 'approved' | 'rejected',
  scope: 'once' | 'task' | 'whitelist',
): Promise<{ task: TaskRecord } | { error: string }> {
  try {
    const res = await fetchWithTimeout(
      `/api/tasks/${encodeURIComponent(taskId)}/permissions/${encodeURIComponent(itemId)}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision, scope }),
        signal: AbortSignal.timeout(10000),
      },
    );
    const data = await readJson<{ ok?: boolean; task?: TaskRecord; error?: string }>(res);
    if (!res.ok || data?.ok !== true || !data.task || data.task.id !== taskId) {
      return { error: data?.error || '该权限请求已失效、已处理或未获本地引擎确认，请刷新会话后核对' };
    }
    const permission = data.task.stream?.find(s=>s.id===itemId)?.permission;
    if (permission?.decision !== decision || permission.scope !== scope) return { error: '权限状态不匹配' };
    return { task: data.task };
  } catch {
    return { error: '无法提交审批结果，请检查本地引擎连接' };
  }
}

export async function apiMergePatch(
  taskId: string,
  itemId: string,
): Promise<{ task: TaskRecord } | { error: string }> {
  try {
    const res = await fetchWithTimeout(`/api/tasks/${encodeURIComponent(taskId)}/merge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ itemId }),
    });
    const data = await readJson<{ ok?: boolean; task?: TaskRecord; error?: string }>(res);
    if (!res.ok || data?.ok !== true || !data.task || data.task.id !== taskId) {
      return { error: data?.error || '本地引擎未确认写入改动，请刷新会话后核对' };
    }
    return { task: data.task };
  } catch {
    return { error: '无法提交合并请求，请检查本地引擎连接' };
  }
}

export async function apiClearTaskMemories(
  taskId: string,
  roleKey?: string,
): Promise<{ task: TaskRecord } | { error: string }> {
  try {
    const qs = roleKey ? `?roleKey=${encodeURIComponent(roleKey)}` : '';
    const res = await fetchWithTimeout(
      `/api/tasks/${encodeURIComponent(taskId)}/memories${qs}`,
      { method: 'DELETE' },
    );
    const data = await readJson<{ ok?: boolean; task?: TaskRecord; error?: string }>(res);
    if (!res.ok || data?.ok === false || !data?.task || data.task.id !== taskId) {
      return { error: data?.error || '本地引擎未确认清除记忆，数据已保留' };
    }
    return { task: data.task };
  } catch {
    return { error: '无法清除记忆，请检查本地引擎连接；原有记录未改动' };
  }
}

export async function apiResetModelScores(
  modelId?: string,
): Promise<{ modelScores: ModelSkillSummary[] } | { error: string }> {
  try {
    const qs = modelId ? `?modelId=${encodeURIComponent(modelId)}` : '';
    const res = await fetchWithTimeout(`/api/scores${qs}`, { method: 'DELETE' });
    const data = await readJson<{ ok?: boolean; modelScores?: ModelSkillSummary[]; error?: string }>(res);
    if (!res.ok || data?.ok === false || !Array.isArray(data?.modelScores)) {
      return { error: data?.error || '本地引擎未确认重置评分，原有数据已保留' };
    }
    return { modelScores: data.modelScores };
  } catch {
    return { error: '无法重置评分，请检查本地引擎连接；原有数据未改动' };
  }
}

export async function localBillingStatus(){
  try{
    const res=await fetchWithTimeout('/api/channel/status',{cache:'no-store'});
    if(res.ok)return readJson<import('./freeBilling').BillingStatus>(res);
  }catch{/* The local engine can be unavailable before setup. */}
  return null;
}
