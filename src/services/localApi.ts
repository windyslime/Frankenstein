import type {
  AnatomicalSlotId,
  BenchmarkRow,
  ModelConfig,
  PermissionTierId,
  PolicyRuleItem,
  ProviderConfig,
  RigSlotAssignment,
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

export async function syncStateToBackend(payload: Record<string, unknown>): Promise<void> {
  try {
    await fetch('/api/state/sync', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // Ignore transient network errors when daemon is offline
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
): Promise<{ ok: boolean; workspace?: WorkspaceInspection; error?: string }> {
  try {
    const res = await fetch('/api/workspace/inspect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: targetPath, taskId }),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      workspace?: WorkspaceInspection;
      error?: string;
    };
    if (!res.ok) return { ok: false, error: data.error || '无法读取该目录' };
    return { ok: true, workspace: data.workspace };
  } catch {
    return { ok: false, error: '本地引擎未连接' };
  }
}

export async function apiCreateWorkspace(input: {
  path?: string;
  name?: string;
  taskId?: string;
}): Promise<{ ok: boolean; workspace?: WorkspaceInspection; error?: string }> {
  try {
    const res = await fetch('/api/workspace/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    const data = (await res.json()) as {
      ok?: boolean;
      workspace?: WorkspaceInspection;
      error?: string;
    };
    if (!res.ok) return { ok: false, error: data.error || '无法创建该目录' };
    return { ok: true, workspace: data.workspace };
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

export async function apiCreateTask(task: TaskRecord): Promise<TaskRecord | null> {
  try {
    const res = await fetch('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { task?: TaskRecord };
    return data.task ?? null;
  } catch {
    return null;
  }
}

export async function apiSendTaskMessage(taskId: string, content: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function apiAbortTask(taskId: string): Promise<void> {
  try {
    await fetch(`/api/tasks/${encodeURIComponent(taskId)}/abort`, {
      method: 'POST',
    });
  } catch {
    // Ignore
  }
}

export async function apiCompressTask(taskId: string): Promise<TaskRecord | null> {
  try {
    const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/compress`, {
      method: 'POST',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { task?: TaskRecord };
    return data.task ?? null;
  } catch {
    return null;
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
      },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { task?: TaskRecord };
    return data.task ?? null;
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
