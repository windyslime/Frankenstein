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

export async function fetchBootstrap(): Promise<BootstrapPayload | null> {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') return null;
  try {
    const res = await fetch('/api/bootstrap', { cache: 'no-store' });
    if (!res.ok) return null;
    return (await res.json()) as BootstrapPayload;
  } catch {
    return null;
  }
}

export async function syncStateToBackend(payload: Record<string, unknown>, acknowledge?: (version:string)=>void): Promise<string | undefined> {
  try {
    const res = await fetch('/api/state/sync', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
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
  provider?: ProviderConfig;
}

export async function apiSaveProviderSecret(
  providerId: string,
  secret: string,
  verify = false,
): Promise<ProviderSecretResult | null> {
  try {
    const res = await fetch(`/api/providers/${encodeURIComponent(providerId)}/secret`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ secret, verify }),
    });
    if (!res.ok && !verify) return null;
    const result = await res.json() as ProviderSecretResult;
    return res.ok || result.detail ? result : null;
  } catch {
    return null;
  }
}

export async function apiTestProvider(providerId: string): Promise<{
  result: { ok: boolean; status: 'connected' | 'untested' | 'error'; latencyMs: number; detail: string };
  provider?: ProviderConfig;
} | null> {
  try {
    const res = await fetch(`/api/providers/${encodeURIComponent(providerId)}/test`, {
      method: 'POST',
    });
    if (res.status === 409) {
      const { detail } = await res.json();
      return { result: { ok: false, status: 'untested', latencyMs: 0, detail } };
    }
    if (!res.ok) return null;
    return (await res.json()) as {
      result: { ok: boolean; status: 'connected' | 'untested' | 'error'; latencyMs: number; detail: string };
      provider?: ProviderConfig;
    };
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
    const res = await fetch(
      `/api/providers/${encodeURIComponent(providerId)}/sync-models`,
      { method: 'POST' },
    );
    return (await res.json()) as {
      ok: boolean;
      models?: ModelConfig[];
      addedCount?: number;
      detail?: string;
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
    const res = await fetch('/api/workspace/inspect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: targetPath, taskId }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      workspace?: WorkspaceInspection; task?: TaskRecord;
      error?: string;
    };
    if (!res.ok) return { ok: false, error: data.error || '无法读取该目录' };
    return { ok: true, workspace: data.workspace, task: data.task };
  } catch {
    return { ok: false, error: '本地引擎未连接' };
  }
}

export async function apiCreateWorkspace(
  input: { name: string; taskId?: never } | { path: string; taskId: string },
): Promise<{ ok: boolean; workspace?: WorkspaceInspection; task?: TaskRecord; error?: string }> {
  try {
    const res = await fetch('/api/workspace/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      workspace?: WorkspaceInspection; task?: TaskRecord;
      error?: string;
    };
    if (!res.ok || data.ok !== true || !data.workspace?.path?.trim()) {
      return { ok: false, error: data.error || '无法确认新目录的路径' };
    }
    return { ok: true, workspace: data.workspace, task: data.task };
  } catch {
    return { ok: false, error: '本地引擎未连接' };
  }
}

export async function apiEditTaskHistory(taskId: string, edit: TaskHistoryEdit): Promise<string | undefined> {
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(edit),
    });
    const { ok, task, error } = await res.json() as { ok?: boolean; task?: TaskRecord; error?: string };
    if (!res.ok || !ok || task?.id !== taskId ||
        ('title' in edit ? task.title !== edit.title : task.archived !== edit.archived)) {
      return error || '本地引擎未确认会话修改';
    }
  } catch {
    return '无法保存会话修改，请检查本地引擎连接';
  }
}

export async function apiCreateTask(task: TaskRecord): Promise<{ task: TaskRecord } | { error: string }> {
  try {
    const res = await fetch('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task }),
    });
    const data = (await res.json()) as { ok?: boolean; task?: TaskRecord; error?: string };
    if (!res.ok || !data.ok || data.task?.id !== task.id ||
        (task.workspacePath && task.workspacePath !== data.task.workspacePath)) {
      return { error: data.error || '本地引擎未确认会话及目录' };
    }
    return { task: data.task };
  } catch {
    return { error: '未收到会话创建确认，请检查本地引擎连接' };
  }
}

export async function apiSendTaskMessage(
  taskId: string, message: string | TaskDecision, selection: { coordinatorModelId: string; turnCount: number }, workspacePath?: string, optionsVersion = 0, configuration?: string,
): Promise<string | undefined> {
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-frankenstein-workflow': '2',
        'x-frankenstein-options': String(optionsVersion),
        ...(configuration ? { 'x-frankenstein-configuration':configuration } : {}),
        ...(workspacePath ? { 'x-frankenstein-workspace': encodeURIComponent(workspacePath) } : {}) },
      body: JSON.stringify({ ...selection, ...(typeof message === 'string' ? { content: message } : { decision: message }) }),
    });
    const data = await res.json();
    if (!res.ok || data.ok !== true || data.accepted !== true) {
      return data.error || '本地引擎未确认发送，请检查会话后重试';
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
    const res = await fetch(`/api/tasks/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ turnCount, runId: runtime?.runId, seq: runtime?.recovery ? runtime.seq : undefined }),
    });
    const data = await res.json() as { ok?: boolean; task?: TaskRecord; aborted?: boolean; error?: string };
    const { task } = data;
    if (res.ok && data.ok === true && task?.id === id && task.turnCount === turnCount &&
        (action === 'abort'
          ? data.aborted === true && task.running === false && task.state === '已停止'
          : task.running === true && task.paused === (action === 'pause'))) {
      return { task };
    }
    return { error: data.error || '执行器未确认，请重试' };
  } catch {
    return { error: '无法获取执行器确认，请检查本地引擎连接' };
  }
}

export async function apiSummarizeTask(taskId: string): Promise<{ task: TaskRecord } | { error: string }> {
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/summary`, { method: 'POST' });
    const { ok, task, error } = await res.json() as { ok: boolean; task?: TaskRecord; error?: string };
    const snapshot = task?.stream.at(-1);
    if (res.ok && ok === true && task?.id === taskId && snapshot?.kind === 'task_summary' &&
        snapshot.summary && [snapshot.summary.preservedRequirements, snapshot.summary.preservedDecisions,
          snapshot.summary.pendingItems].every(values => Array.isArray(values) && values.every(v => typeof v === 'string'))) {
      return { task };
    }
    return { error: error || '本地引擎未确认生成摘要，请重试' };
  } catch {
    return { error: '无法获取摘要，请检查本地引擎连接' };
  }
}

export async function apiResolvePermission(
  taskId: string,
  itemId: string,
  decision: 'approved' | 'rejected',
  scope: 'once' | 'task' | 'whitelist',
): Promise<TaskRecord | null> {
  try {
    const res = await fetch(
      `/api/tasks/${encodeURIComponent(taskId)}/permissions/${encodeURIComponent(itemId)}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision, scope }),
        signal: AbortSignal.timeout(10000),
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { ok?: boolean; task?: TaskRecord };
    const permission = data.task?.stream?.find(s=>s.id===itemId)?.permission;
    if (data.ok !== true || data.task?.id !== taskId || permission?.decision !== decision || permission.scope !== scope)
      return null;
    return data.task;
  } catch {
    return null;
  }
}

export async function apiMergePatch(
  taskId: string,
  itemId: string,
): Promise<TaskRecord | null> {
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/merge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ itemId }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { task?: TaskRecord };
    return data.task ?? null;
  } catch {
    return null;
  }
}

export async function apiClearTaskMemories(
  taskId: string,
  roleKey?: string,
): Promise<TaskRecord | null> {
  try {
    const qs = roleKey ? `?roleKey=${encodeURIComponent(roleKey)}` : '';
    const res = await fetch(
      `/api/tasks/${encodeURIComponent(taskId)}/memories${qs}`,
      { method: 'DELETE' },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { task?: TaskRecord };
    return data.task ?? null;
  } catch {
    return null;
  }
}

export async function apiResetModelScores(
  modelId?: string,
): Promise<ModelSkillSummary[] | null> {
  try {
    const qs = modelId ? `?modelId=${encodeURIComponent(modelId)}` : '';
    const res = await fetch(`/api/scores${qs}`, { method: 'DELETE' });
    if (!res.ok) return null;
    const data = (await res.json()) as { modelScores?: ModelSkillSummary[] };
    return Array.isArray(data.modelScores) ? data.modelScores : null;
  } catch {
    return null;
  }
}
