import { create } from 'zustand';
import { transitionStudio } from '../services/studioTransition';
import { persist } from 'zustand/middleware';
import {
  ANATOMICAL_SLOTS,
  ASSEMBLY_PRESET_ID,
  buildAssignmentsFromPreset,
  createEmptyRig,
  availablePresets,
} from '../data/anatomicalSlots';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';
import { cleanBenchmarks, cleanCatalog, cleanModels, cleanSlots, cleanTask } from '../data/legacyData';
import { availableModels } from '../data/availableModels';
import { isWorkBuddy, modelAllowed, workBuddyModelError } from '../services/workbuddy';
import { useMemo } from 'react';
import { INITIAL_PROVIDERS } from '../data/initialProviders';
import {
  apiAbortTask,
  apiClearTaskMemories,
  apiCompressTask,
  apiCreateTask,
  apiCreateWorkspace,
  apiEditTaskHistory,
  apiInspectWorkspace,
  apiMergePatch,
  apiResolvePermission,
  apiSaveProviderSecret,
  apiSendTaskMessage,
  apiSyncProviderModels,
  apiTestProvider,
  fetchBootstrap,
  syncStateToBackend,
} from '../services/localApi';
import {
  AnatomicalSlotId,
  ApprovalAction,
  BenchmarkRow,
  ModelConfig,
  NavSection,
  PermissionTierId,
  PolicyRuleItem,
  ProviderConfig,
  ProviderProtocol,
  RigSlotAssignment,
  RoleContextProfile,
  StreamItem,
  TaskHistoryEdit,
  TaskRecord,
  TaskState,
  ThemeMode,
  WorkMode,
} from '../types/domain';

interface NewModelInput {
  providerId: string;
  name: string;
  modelId: string;
  maxContextTokens: number;
  effectiveContextTokens: number;
  toolCalls: boolean;
  reasoning: boolean;
  localCli: boolean;
}

interface NewProviderInput {
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKeyRef: string;
  accentColor: string;
}

export interface AppState {
  activeNav: NavSection;
  mode: WorkMode;
  theme: ThemeMode;
  onboardingCompleted: boolean;
  backendConnected: boolean;
  supportsModelEdits: boolean;
  workBuddyModelIds?: readonly string[];
  activeWorkspacePath: string;
  providerTestFeedback: Record<string, { ok: boolean; detail: string }>;

  providers: ProviderConfig[];
  models: ModelConfig[];

  activePresetId: string;
  rigSlots: Record<AnatomicalSlotId, RigSlotAssignment>;
  diagnosticsRunning: boolean;
  diagnosticsPhase: number;
  selectedCandidateModelId: string | null;
  selectedSlotId: AnatomicalSlotId | null;

  tasks: TaskRecord[];
  activeTaskId: string;
  inspectorTab: 'brief' | 'evidence' | 'roles' | 'ledger';
  selectedDiffFileIdx: number;

  shangyangStatus: 'running' | 'paused_by_user' | 'paused_manual';
  shangyangIdleCountdown: number;

  activePermissionTier: PermissionTierId;
  policyRules: PolicyRuleItem[];
  benchmarks: BenchmarkRow[];

  setActiveNav: (nav: NavSection) => void;
  setMode: (mode: WorkMode) => void;
  toggleTheme: () => void;
  completeOnboarding: () => void;
  hydrateFromBackend: () => Promise<void>;
  switchWorkspacePath: (targetPath: string) => Promise<{ ok: boolean; error?: string }>;
  createWorkspaceForTask: (
    targetPathOrName: string,
    isNameOnly?: boolean,
  ) => Promise<{ ok: boolean; path?: string; error?: string }>;
  saveProviderSecret: (providerId: string, secret: string, verify?: boolean) => Promise<{ ok: boolean; storedInKeychain: boolean; detail?: string }>;
  abortActiveTask: (taskId: string) => Promise<void>;
  setInspectorTab: (tab: 'brief' | 'evidence' | 'roles' | 'ledger') => void;
  setSelectedDiffFileIdx: (idx: number) => void;

  setSelectedCandidateModelId: (modelId: string | null) => void;
  setSelectedSlotId: (slotId: AnatomicalSlotId | null) => void;
  assignModelToSlot: (slotId: AnatomicalSlotId, modelId: string) => void;
  assignBackupModel: (slotId: AnatomicalSlotId, backupModelId: string | null) => void;
  toggleSlotLock: (slotId: AnatomicalSlotId) => void;
  swapSlots: (fromSlot: AnatomicalSlotId, toSlot: AnatomicalSlotId) => void;
  clearSlot: (slotId: AnatomicalSlotId) => void;
  clearAllSlots: () => void;
  applyRigPreset: (presetId: string) => void;
  setDiagnosticsState: (running: boolean, phase: number) => void;
  stepDiagnosticsTick: () => void;

  addProvider: (input: NewProviderInput) => ProviderConfig;
  deleteProvider: (providerId: string) => void;
  testProviderConnection: (providerId: string) => Promise<void>;
  syncProviderModels: (providerId: string) => Promise<{ ok: boolean; detail: string }>;
  addModel: (input: NewModelInput) => ModelConfig;
  updateModelEffectiveContext: (modelId: string, effectiveContextTokens: number) => void;
  toggleModelCapability: (
    modelId: string,
    cap: 'toolCalls' | 'reasoning' | 'promptCache' | 'vision',
  ) => void;
  clearRoleMemory: (taskId: string, roleKey?: string) => Promise<void>;

  setActiveTaskId: (taskId: string) => void;
  editTaskHistory: (taskId: string, edit: TaskHistoryEdit) => Promise<string | undefined>;
  createNewTask: (title: string, customWorkspacePath?: string) => void;
  rerunLastTurn: (taskId: string) => void;
  setTaskState: (taskId: string, state: TaskState) => void;
  toggleTaskPause: (taskId: string) => void;
  selectNextCoordinatorModel: (taskId: string, modelId: string) => void;
  sendUserMessage: (taskId: string, content: string) => void;
  compressTaskHistory: (taskId: string) => void;
  answerInterview: (taskId: string, itemId: string, optionId: string, customAnswer?: string) => void;
  selectPlanCandidate: (taskId: string, itemId: string, planId: string) => void;
  resolvePermissionRequest: (
    taskId: string,
    itemId: string,
    decision: 'approved' | 'rejected',
    scope: 'once' | 'task' | 'whitelist',
  ) => void;
  mergeVerdictPatch: (taskId: string, itemId: string) => void;
  toggleRoleContextField: (
    taskId: string,
    roleId: string,
    field: keyof RoleContextProfile['visibleFields'],
  ) => void;
  toggleRoleIsolatedView: (taskId: string, roleId: string) => void;

  simulateUserInputPause: () => void;
  manualPauseShangyang: () => void;
  resumeShangyang: () => void;
  tickShangyangCountdown: () => void;

  setActivePermissionTier: (tier: PermissionTierId) => void;
  updatePolicyRuleAction: (ruleId: string, action: ApprovalAction) => void;
  addPolicyRulePattern: (ruleId: string, pattern: string) => void;
  removePolicyRulePattern: (ruleId: string, pattern: string) => void;
  resetPolicyRules: () => void;
}

function nowTimeStr(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

export function findActiveTask(tasks: TaskRecord[], id: string) {
  return tasks.find(t => t.id === id && !t.archived) ?? tasks.find(t => !t.archived);
}

// Local edits and updates from another window must choose the same fallback.
function applyTaskUpdate(state: AppState, updated: TaskRecord) {
  const tasks = state.tasks.some(t => t.id === updated.id)
    ? state.tasks.map(t => t.id === updated.id ? updated : t)
    : [updated, ...state.tasks];
  const active = findActiveTask(tasks, state.activeTaskId);
  return {
    tasks,
    activeTaskId: active?.id ?? '',
    activeWorkspacePath: active?.workspacePath || state.activeWorkspacePath,
  };
}

let activeEventSource: EventSource | null = null;

// Only local edits own catalog writes. Bootstrap, SSE and provider checks already
// reflect server state and must never replay another window's stale catalog.
let catalogWrites = Promise.resolve();
function editCatalog(update: (state: AppState) => Partial<Pick<AppState, 'providers' | 'models' | 'rigSlots'>>) {
  const state = useAppStore.getState();
  const patch = update(state);
  useAppStore.setState(patch);
  if (state.backendConnected) {
    const { models, ...rest } = patch;
    const previous = new Set(state.models);
    const modelEdits = models?.filter(model => !previous.has(model));
    const payload = state.supportsModelEdits ? { ...rest, modelEdits } : patch;
    catalogWrites = catalogWrites.then(() => syncStateToBackend(payload));
  }
}

const selectPersistedSettings = (state: AppState) => ({
  theme: state.theme,
  onboardingCompleted: state.onboardingCompleted,
  mode: state.mode,
  providers: state.providers.map(({ allowedModelIds: _, ...provider }) => provider),
  models: state.models,
  activePresetId: state.activePresetId,
  rigSlots: state.rigSlots,
  activePermissionTier: state.activePermissionTier,
  policyRules: state.policyRules,
});

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => ({
      activeNav: 'rig',
      mode: 'frankenstein',
      theme: 'light',
      onboardingCompleted: false,
      backendConnected: false,
      supportsModelEdits: false,
      activeWorkspacePath: '',
      providerTestFeedback: {},

      providers: INITIAL_PROVIDERS,
      models: [],

      activePresetId: ASSEMBLY_PRESET_ID,
      rigSlots: createEmptyRig(),
      diagnosticsRunning: false,
      diagnosticsPhase: 0,
      selectedCandidateModelId: null,
      selectedSlotId: 'head',

      tasks: [],
      activeTaskId: '',
      inspectorTab: 'evidence',
      selectedDiffFileIdx: 0,

      shangyangStatus: 'running',
      shangyangIdleCountdown: 5,

      activePermissionTier: 'sandbox',
      policyRules: INITIAL_POLICY_RULES,
      benchmarks: [],

      setActiveNav: (nav) => {
        const { activeNav, onboardingCompleted } = get();
        const navigate = () => set({ activeNav: nav });
        if (onboardingCompleted && (activeNav === 'rig') !== (nav === 'rig')) {
          transitionStudio(navigate);
        } else {
          navigate();
        }
      },

      setMode: (mode) =>
        set((state) => {
          if (state.mode === mode) return state;
          const matchingTask = state.tasks.find((task) => !task.archived && task.mode === mode);
          const preset = state.activePresetId === ASSEMBLY_PRESET_ID
            ? undefined
            : availablePresets(availableModels(state)).find((item) => item.mode === mode);
          return {
            mode,
            activeTaskId: matchingTask?.id ?? state.activeTaskId,
            activePresetId: preset?.id ?? state.activePresetId,
            rigSlots: preset ? buildAssignmentsFromPreset(preset) : state.rigSlots,
          };
        }),

      toggleTheme: () =>
        set((state) => ({
          theme: state.theme === 'dark' ? 'light' : 'dark',
        })),

      completeOnboarding: () => set({ onboardingCompleted: true }),

      hydrateFromBackend: async () => {
        const data = await fetchBootstrap();
        if (!data) return;
        // Older running daemons may still send starter data until restarted.
        const catalog = cleanCatalog(data);
        const tasks = data.tasks.map(cleanTask).filter((t): t is TaskRecord => t !== null);

        const active = findActiveTask(tasks, data.settings.activeTaskId);
        set((state) => ({
          backendConnected: true,
          supportsModelEdits: Boolean(data.supportsModelEdits),
          workBuddyModelIds: data.workBuddyModelIds,
          activeWorkspacePath: active?.workspacePath || data.settings.workspacePath || state.activeWorkspacePath,
          mode: data.settings.mode,
          activePermissionTier: data.settings.activePermissionTier,
          activePresetId: data.models.length === catalog.models.length ? data.settings.activePresetId : ASSEMBLY_PRESET_ID,
          ...catalog,
          policyRules: data.policyRules,
          benchmarks: cleanBenchmarks(data.benchmarks),
          tasks,
          activeTaskId: active?.id ?? '',
        }));

        if (typeof window !== 'undefined' && typeof EventSource !== 'undefined') {
          activeEventSource?.close();
          const es = new EventSource('/api/events');
          activeEventSource = es;

          es.addEventListener('task_updated', (ev) => {
            try {
              const updated = cleanTask(JSON.parse((ev as MessageEvent).data) as TaskRecord);
              if (!updated) return;
              set(state => applyTaskUpdate(state, updated));
            } catch {
              // Ignore malformed SSE event
            }
          });

          es.addEventListener('rig_telemetry', (ev) => {
            try {
              const nextRig = JSON.parse(
                (ev as MessageEvent).data,
              ) as Record<AnatomicalSlotId, RigSlotAssignment>;
              set({ rigSlots: cleanSlots(nextRig) });
            } catch {
              // Ignore
            }
          });

          es.addEventListener('models_updated', (ev) => {
            try {
              const models = JSON.parse((ev as MessageEvent).data) as ModelConfig[];
              if (Array.isArray(models)) set({ models: cleanModels(models) });
            } catch {
              // Ignore malformed SSE events.
            }
          });

          es.addEventListener('provider_updated', (ev) => {
            try {
              const updated = JSON.parse((ev as MessageEvent).data) as ProviderConfig;
              set((state) => ({
                providers: state.providers.map((p) =>
                  p.id === updated.id ? updated : p,
                ),
              }));
            } catch {
              // Ignore
            }
          });

          es.addEventListener('policy_updated', (ev) => {
            try {
              const nextRules = JSON.parse(
                (ev as MessageEvent).data,
              ) as PolicyRuleItem[];
              set({ policyRules: nextRules });
            } catch {
              // Ignore
            }
          });
        }
      },

      switchWorkspacePath: async (targetPath) => {
        const activeTaskId = get().activeTaskId;
        const res = await apiInspectWorkspace(targetPath, activeTaskId);
        if (!res.ok || !res.workspace) {
          return { ok: false, error: res.error || '目录不可用' };
        }
        const ws = res.workspace;
        set((state) => ({
          activeWorkspacePath: ws.path,
          tasks: state.tasks.map((t) =>
            t.id === activeTaskId
              ? {
                  ...t,
                  workspacePath: ws.path,
                  workspaceLabel: ws.label,
                  branchOrCollection: ws.branch,
                  worktreeCount: ws.worktreeCount,
                  diffFiles: ws.diffFiles,
                }
              : t,
          ),
        }));
        return { ok: true };
      },

      createWorkspaceForTask: async (targetPathOrName, isNameOnly = false) => {
        const activeTaskId = get().activeTaskId;
        const res = await apiCreateWorkspace(
          isNameOnly
            ? { name: targetPathOrName, taskId: activeTaskId }
            : { path: targetPathOrName, taskId: activeTaskId },
        );
        if (!res.ok || !res.workspace) {
          return { ok: false, error: res.error || '无法创建该目录' };
        }
        const ws = res.workspace;
        set((state) => ({
          activeWorkspacePath: ws.path,
          tasks: state.tasks.map((t) =>
            t.id === activeTaskId
              ? {
                  ...t,
                  workspacePath: ws.path,
                  workspaceLabel: ws.label,
                  branchOrCollection: ws.branch,
                  worktreeCount: ws.worktreeCount,
                  diffFiles: ws.diffFiles,
                }
              : t,
          ),
        }));
        return { ok: true, path: ws.path };
      },

      saveProviderSecret: async (providerId, secret, verify) => {
        await catalogWrites;
        const res = await apiSaveProviderSecret(providerId, secret, verify);
        if (!res) return { ok: false, storedInKeychain: false };
        if (res.provider) {
          set((state) => ({
            providers: state.providers.map((p) =>
              p.id === providerId ? res.provider! : p,
            ),
          }));
        }
        return { ok: res.ok, storedInKeychain: res.storedInKeychain, detail: res.detail };
      },

      abortActiveTask: async (taskId) => {
        if (get().backendConnected) {
          await apiAbortTask(taskId);
        }
        set((state) => ({
          tasks: state.tasks.map((t) =>
            t.id === taskId ? { ...t, running: false, state: '已停止' } : t,
          ),
        }));
      },

      setInspectorTab: (tab) => set({ inspectorTab: tab }),
      setSelectedDiffFileIdx: (idx) => set({ selectedDiffFileIdx: idx }),

      setSelectedCandidateModelId: (modelId) =>
        set({ selectedCandidateModelId: modelId }),

      setSelectedSlotId: (slotId) => set({ selectedSlotId: slotId }),

      assignModelToSlot: (slotId, modelId) =>
        set((state) => {
          const model = availableModels(state).find(m => m.id === modelId);
          if (!model) return state;
          const prevSlot = state.rigSlots[slotId];
          const nextRigSlots = {
            ...state.rigSlots,
            [slotId]: {
              ...prevSlot,
              modelId,
              runtimeStatus: slotId === 'head' ? 'standby' : 'running',
              liveTokPerSec: model.benchTokPerSec,
              liveLatencyMs: model.benchLatencyMs,
              usedContextTokens: prevSlot.usedContextTokens || 12400,
            },
          };
          const nextTasks =
            slotId === 'head'
              ? state.tasks.map((t) =>
                  t.id === state.activeTaskId
                    ? { ...t, coordinatorModelId: modelId, pendingCoordinatorModelId: null }
                    : t,
                )
              : state.tasks;
          return {
            rigSlots: nextRigSlots,
            selectedCandidateModelId: null,
            selectedSlotId: slotId,
            tasks: nextTasks,
          };
        }),

      assignBackupModel: (slotId, backupModelId) =>
        set((state) => ({
          rigSlots: {
            ...state.rigSlots,
            [slotId]: {
              ...state.rigSlots[slotId],
              backupModelId,
            },
          },
        })),

      toggleSlotLock: (slotId) =>
        set((state) => ({
          rigSlots: {
            ...state.rigSlots,
            [slotId]: {
              ...state.rigSlots[slotId],
              locked: !state.rigSlots[slotId].locked,
            },
          },
        })),

      swapSlots: (fromSlot, toSlot) =>
        set((state) => {
          if (fromSlot === toSlot) return state;
          const from = state.rigSlots[fromSlot];
          const to = state.rigSlots[toSlot];
          return {
            rigSlots: {
              ...state.rigSlots,
              [fromSlot]: {
                ...from,
                modelId: to.modelId,
                backupModelId: to.backupModelId,
                liveTokPerSec: to.liveTokPerSec,
                liveLatencyMs: to.liveLatencyMs,
              },
              [toSlot]: {
                ...to,
                modelId: from.modelId,
                backupModelId: from.backupModelId,
                liveTokPerSec: from.liveTokPerSec,
                liveLatencyMs: from.liveLatencyMs,
              },
            },
            selectedSlotId: toSlot,
          };
        }),

      clearSlot: (slotId) =>
        set((state) => ({
          rigSlots: {
            ...state.rigSlots,
            [slotId]: {
              ...state.rigSlots[slotId],
              modelId: null,
              backupModelId: null,
              runtimeStatus: 'idle',
              liveTokPerSec: 0,
              liveLatencyMs: 0,
            },
          },
        })),

      clearAllSlots: () => set({
        activePresetId: ASSEMBLY_PRESET_ID,
        rigSlots: createEmptyRig(),
        selectedCandidateModelId: null,
        selectedSlotId: 'head',
        diagnosticsRunning: false,
        diagnosticsPhase: 0,
      }),

      applyRigPreset: (presetId) => {
        if (presetId === ASSEMBLY_PRESET_ID) {
          get().clearAllSlots();
          return;
        }
        const preset = availablePresets(availableModels(get())).find((item) => item.id === presetId);
        if (!preset) return;
        set({
          activePresetId: preset.id,
          mode: preset.mode,
          rigSlots: buildAssignmentsFromPreset(preset),
        });
      },

      setDiagnosticsState: (running, phase) =>
        set({ diagnosticsRunning: running, diagnosticsPhase: phase }),

      stepDiagnosticsTick: () =>
        set((state) => {
          if (!state.diagnosticsRunning) return state;
          const nextPhase = state.diagnosticsPhase + 1;
          if (nextPhase > 8) {
            const finalized = { ...state.rigSlots };
            for (const slot of ANATOMICAL_SLOTS) {
              const m = state.models.find((item) => item.id === finalized[slot.id].modelId);
              finalized[slot.id] = {
                ...finalized[slot.id],
                runtimeStatus: m ? (slot.id === 'head' ? 'standby' : 'idle') : 'idle',
                liveTokPerSec: m ? m.benchTokPerSec : 0,
                liveLatencyMs: m ? m.benchLatencyMs : 0,
              };
            }
            return {
              diagnosticsRunning: false,
              diagnosticsPhase: 0,
              rigSlots: finalized,
            };
          }
          const order: AnatomicalSlotId[] = [
            'head',
            'eyes',
            'throat',
            'chest',
            'right_arm',
            'left_arm',
            'torso',
            'legs',
          ];
          const activeIdx = nextPhase - 1;
          const updated = { ...state.rigSlots };
          order.forEach((slotId, idx) => {
            const m = state.models.find((item) => item.id === updated[slotId].modelId);
            if (!m) return;
            const jitter = ((idx * 7 + nextPhase * 11) % 15) - 7;
            updated[slotId] = {
              ...updated[slotId],
              runtimeStatus:
                idx === activeIdx
                  ? slotId === 'torso' || slotId === 'eyes'
                    ? 'reviewing'
                    : 'running'
                  : idx < activeIdx
                    ? 'standby'
                    : 'idle',
              liveTokPerSec: Math.max(20, m.benchTokPerSec + jitter),
              liveLatencyMs: Math.max(40, m.benchLatencyMs - jitter * 2),
            };
          });
          return { diagnosticsPhase: nextPhase, rigSlots: updated };
        }),

      addProvider: (input) => {
        const id = `custom-${Date.now()}`;
        const created: ProviderConfig = {
          id,
          name: input.name,
          protocol: input.protocol,
          baseUrl: input.baseUrl,
          apiKeyRef: input.apiKeyRef,
          accentColor: input.accentColor,
          status: 'untested',
          cacheProfile: {
            verifiedDate: '2026-12-11',
            sessionContinuity: '客户端历史重建',
            responseIdTtl: '未知',
            cacheType: 'stateless',
            cacheTtl: '未知（待测试验证）',
            notes: '用户自定义接入端点',
          },
        };
        if (isWorkBuddy(created)) created.allowedModelIds = get().workBuddyModelIds;
        editCatalog((state) => ({ providers: [...state.providers, created] }));
        return created;
      },

      deleteProvider: (providerId) =>
        editCatalog((state) => {
          const remainingModels = state.models.filter((m) => m.providerId !== providerId);
          const validIds = new Set(remainingModels.map((m) => m.id));
          const nextSlots = { ...state.rigSlots };
          for (const slot of ANATOMICAL_SLOTS) {
            if (nextSlots[slot.id].modelId && !validIds.has(nextSlots[slot.id].modelId!)) {
              nextSlots[slot.id] = { ...nextSlots[slot.id], modelId: null, runtimeStatus: 'idle' };
            }
          }
          return {
            providers: state.providers.filter((p) => p.id !== providerId),
            models: remainingModels,
            rigSlots: nextSlots,
          };
        }),

      testProviderConnection: async (providerId) => {
        const online = get().backendConnected;
        if (online) await catalogWrites;
        const res = online ? await apiTestProvider(providerId) : null;
        const feedback = res?.result ?? {
          ok: false,
          detail: online ? '连接检测请求失败，请检查本地引擎。' : '本地引擎未连接，无法测试连接。',
        };
        set((state) => ({
          providers: state.providers.map((p) => p.id === providerId
            ? res?.provider ?? { ...p, status: 'untested' as const, lastLatencyMs: undefined }
            : p),
          providerTestFeedback: {
            ...state.providerTestFeedback,
            [providerId]: { ok: feedback.ok, detail: feedback.detail },
          },
        }));
      },

      syncProviderModels: async (providerId) => {
        const online = get().backendConnected;
        if (online) await catalogWrites;
        const before = new Set(get().models);
        const res = online ? await apiSyncProviderModels(providerId) : null;
        const ok = Boolean(res?.ok && res.models);
        const detail = res?.detail || (ok ? '同步完成' : online
          ? '同步请求失败，请检查本地引擎。'
          : '本地引擎未连接，无法同步远端模型目录');
        set((state) => {
          const feedback = { ...state.providerTestFeedback, [providerId]: { ok, detail } };
          if (!ok || !res?.models) return { providerTestFeedback: feedback };
          // SSE updates and local edits can arrive before this HTTP response.
          const merged = new Map(cleanModels(res.models).map(model => [model.id, model]));
          for (const model of state.models) {
            if (!before.has(model)) merged.set(model.id, model);
          }
          return { models: [...merged.values()], providerTestFeedback: feedback };
        });
        return { ok, detail };
      },

      addModel: (input) => {
        const provider = get().providers.find((p) => p.id === input.providerId);
        if (!modelAllowed(provider, input.modelId)) throw new Error(workBuddyModelError);
        const created: ModelConfig = {
          id: `model-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          providerId: input.providerId,
          providerName: provider?.name ?? '自定义',
          name: input.name,
          modelId: input.modelId,
          accentColor: provider?.accentColor ?? '#06B6D4',
          capabilities: {
            toolCalls: input.toolCalls,
            streaming: true,
            reasoning: input.reasoning,
            promptCache: !input.localCli,
            localCli: input.localCli,
          },
          maxContextTokens: input.maxContextTokens,
          effectiveContextTokens: input.effectiveContextTokens,
          maxConcurrency: 4,
          inputPricePer1M: 10,
          cachedInputPricePer1M: 2,
          outputPricePer1M: 30,
          benchTokPerSec: 88,
          benchLatencyMs: 210,
          tierLabel: '自定义',
        };
        editCatalog((state) => ({ models: [...state.models, created] }));
        return created;
      },

      updateModelEffectiveContext: (modelId, effectiveContextTokens) =>
        editCatalog((state) => ({
          models: state.models.map((m) =>
            m.id === modelId ? { ...m, effectiveContextTokens } : m,
          ),
        })),

      toggleModelCapability: (modelId, cap) =>
        editCatalog((state) => ({
          models: state.models.map((m) =>
            m.id === modelId
              ? {
                  ...m,
                  capabilities: {
                    ...m.capabilities,
                    [cap]: !m.capabilities[cap],
                  },
                }
              : m,
          ),
        })),

      clearRoleMemory: async (taskId, roleKey) => {
        if (get().backendConnected) {
          const updated = await apiClearTaskMemories(taskId, roleKey);
          if (updated) {
            set((state) => ({
              tasks: state.tasks.map((t) => (t.id === updated.id ? updated : t)),
            }));
            return;
          }
        }
        set((state) => ({
          tasks: state.tasks.map((t) => {
            if (t.id !== taskId) return t;
            if (!roleKey) return { ...t, roleMemories: {} };
            const nextMem = { ...(t.roleMemories ?? {}) };
            delete nextMem[roleKey];
            return { ...t, roleMemories: nextMem };
          }),
        }));
      },

      setActiveTaskId: (taskId) => set(state => {
        const task = state.tasks.find(t => t.id === taskId && !t.archived);
        return task ? {
          activeTaskId: task.id,
          activeWorkspacePath: task.workspacePath || state.activeWorkspacePath,
        } : state;
      }),

      editTaskHistory: async (taskId, edit) => {
        const { tasks, backendConnected } = get();
        const target = tasks.find(t => t.id === taskId);
        if (!target) return '会话不存在';
        if (target.running) return '请在任务结束后管理会话';
        if ('title' in edit) {
          if (!edit.title.trim()) return '会话标题不能为空';
          edit = { title: edit.title.trim() };
        }
        if (backendConnected) {
          const error = await apiEditTaskHistory(taskId, edit);
          if (error) return error;
        }
        // SSE may already have delivered this edit and a subsequent undo.
        set(state => state.tasks.includes(target)
          ? applyTaskUpdate(state, { ...target, ...edit })
          : state);
      },

      createNewTask: (title, customWorkspacePath) => {
        const state = get();
        const models = availableModels(state);
        const headModel = models.find(m => m.id === state.rigSlots.head.modelId) ?? models[0];
        const headModelId = headModel?.id ?? '';
        const execModel =
          state.models.find((m) => m.id === state.rigSlots.right_arm.modelId) ??
          headModel;
        const reviewModel =
          state.models.find((m) => m.id === state.rigSlots.torso.modelId) ??
          headModel;
        const verifyModel =
          state.models.find((m) => m.id === state.rigSlots.legs.modelId) ??
          execModel;
        const id = `task-${Date.now()}`;
        const wsPath = customWorkspacePath || state.activeWorkspacePath || undefined;
        const wsLabel = wsPath
          ? wsPath.split('/').filter(Boolean).pop() ?? wsPath
          : '未选择工作区';
        const newTask: TaskRecord = {
          id,
          title: title.trim() || '新任务',
          mode: state.mode,
          state: '问清需求',
          paused: false,
          workspacePath: wsPath,
          workspaceLabel: wsLabel,
          branchOrCollection:
            state.mode === 'frankenstein' ? 'main' : '新建资料集',
          worktreeCount: state.mode === 'frankenstein' ? 1 : 0,
          turnCount: 0,
          spentCny: 0,
          budgetCny: 5.0,
          coordinatorModelId: headModelId,
          pendingCoordinatorModelId: null,
          brief: {
            goal: title.trim() || '等待确认具体目标',
            scope: state.mode === 'frankenstein' ? '当前项目目录' : '网页资料与本地文件',
            acceptanceCriteria: [
              { id: 'ac-new-1', text: '改动经审查与测试验证通过', met: false },
            ],
            confirmedDecisions: [],
            openQuestions: ['等待补充约束条件'],
          },
          stream: [],
          roleProfiles: [
            {
              roleId: `role-head-${id}`,
              slotId: 'head',
              roleTitle: '主控',
              modelName: headModel?.name ?? '未分配',
              status: 'active',
              usedTokens: 0,
              budgetTokens: headModel?.effectiveContextTokens ?? 96000,
              isolatedReviewView: false,
              visibleFields: {
                taskBrief: true,
                projectTree: true,
                codeDiff: true,
                peerReasoning: true,
                terminalLogs: true,
              },
            },
            {
              roleId: `role-exec-${id}`,
              slotId: 'right_arm',
              roleTitle: state.mode === 'frankenstein' ? '主执行' : '写内容',
              modelName: execModel?.name ?? '未分配',
              status: 'standby',
              usedTokens: 0,
              budgetTokens: execModel?.effectiveContextTokens ?? 96000,
              isolatedReviewView: false,
              visibleFields: {
                taskBrief: true,
                projectTree: true,
                codeDiff: true,
                peerReasoning: true,
                terminalLogs: true,
              },
            },
            {
              roleId: `role-rev-${id}`,
              slotId: 'torso',
              roleTitle: state.mode === 'frankenstein' ? '代码审查' : '核对事实',
              modelName: reviewModel?.name ?? '未分配',
              status: 'standby',
              usedTokens: 0,
              budgetTokens: reviewModel?.effectiveContextTokens ?? 64000,
              isolatedReviewView: true,
              visibleFields: {
                taskBrief: true,
                projectTree: false,
                codeDiff: true,
                peerReasoning: false,
                terminalLogs: true,
              },
            },
            {
              roleId: `role-legs-${id}`,
              slotId: 'legs',
              roleTitle: state.mode === 'frankenstein' ? '跑测试' : '验结果',
              modelName: verifyModel?.name ?? '未分配',
              status: 'standby',
              usedTokens: 0,
              budgetTokens: verifyModel?.effectiveContextTokens ?? 64000,
              isolatedReviewView: false,
              visibleFields: {
                taskBrief: true,
                projectTree: true,
                codeDiff: true,
                peerReasoning: false,
                terminalLogs: true,
              },
            },
          ],
          diffFiles: [],
          terminalOutput: {
            command: '等待运行命令...',
            exitCode: 0,
            durationMs: 0,
            lines: ['Ready.'],
          },
          ledger: [
            {
              seq: 1,
              time: nowTimeStr(),
              actor: '系统',
              model: headModel?.name ?? '-',
              type: 'state',
              detail: `在${state.mode === 'frankenstein' ? '弗兰肯斯坦' : '商鞅'}模式新建任务`,
              tokens: 0,
              costCny: 0,
            },
          ],
        };
        set((prev) => ({
          tasks: [newTask, ...prev.tasks],
          activeTaskId: id,
          ...(wsPath ? { activeWorkspacePath: wsPath } : {}),
        }));
        if (state.backendConnected) {
          void apiCreateTask(newTask).then((saved) => {
            if (!saved) return;
            set((prev) => ({
              tasks: prev.tasks.map((t) => (t.id === saved.id ? saved : t)),
            }));
          });
        }
      },

      rerunLastTurn: (taskId) => {
        const state = get();
        const task = state.tasks.find((t) => t.id === taskId);
        if (!task || task.running) return;
        const lastUserMsg = task.stream
          .filter((item) => item.kind === 'user' && item.content?.trim())
          .at(-1)?.content;
        state.sendUserMessage(
          taskId,
          lastUserMsg || '请继续完成当前任务并验证结果',
        );
      },

      setTaskState: (taskId, nextState) =>
        set((state) => ({
          tasks: state.tasks.map((t) =>
            t.id === taskId
              ? {
                  ...t,
                  state: nextState,
                  ledger: [
                    ...t.ledger,
                    {
                      seq: t.ledger.length + 1,
                      time: nowTimeStr(),
                      actor: '用户/调度器',
                      model: '-',
                      type: 'state',
                      detail: `任务状态切换为 ${nextState}`,
                      tokens: 0,
                      costCny: 0,
                    },
                  ],
                }
              : t,
          ),
        })),

      toggleTaskPause: (taskId) =>
        set((state) => ({
          tasks: state.tasks.map((t) =>
            t.id === taskId ? { ...t, paused: !t.paused } : t,
          ),
        })),

      selectNextCoordinatorModel: (taskId, modelId) =>
        set((state) => {
          const task = state.tasks.find((t) => t.id === taskId);
          if (!task) return state;
          const currentModelId = state.rigSlots.head.modelId ?? task.coordinatorModelId;
          const oldModel = state.models.find((m) => m.id === currentModelId);
          const newModel = state.models.find((m) => m.id === modelId);
          if (!newModel || modelId === (task.pendingCoordinatorModelId ?? currentModelId)) return state;
          if (modelId === currentModelId) {
            return {
              tasks: state.tasks.map((t) => t.id !== taskId ? t : {
                ...t,
                pendingCoordinatorModelId: null,
                stream: t.stream.filter((item) =>
                  item.modelSwitch?.kind !== 'pending' || item.modelSwitch.effectiveTurn !== t.turnCount + 1,
                ),
              }),
            };
          }

          const ts = nowTimeStr();
          const pendingItem: StreamItem = {
            id: `m-switch-pending-${Date.now()}`,
            seq: task.stream.length + 1,
            kind: 'model_switch',
            timestamp: ts,
            modelSwitch: {
              kind: 'pending',
              oldModelName: oldModel?.name ?? currentModelId,
              newModelName: newModel.name,
              effectiveTurn: task.turnCount + 1,
              timestamp: ts,
            },
          };

          return {
            tasks: state.tasks.map((t) =>
              t.id === taskId
                ? {
                    ...t,
                    pendingCoordinatorModelId: modelId,
                    stream: [...t.stream, pendingItem],
                    ledger: [
                      ...t.ledger,
                      {
                        seq: t.ledger.length + 1,
                        time: ts,
                        actor: '用户',
                        model: newModel.name,
                        type: 'config',
                        detail: `预约下一轮切换决策者模型为 ${newModel.name}`,
                        tokens: 0,
                        costCny: 0,
                      },
                    ],
                  }
                : t,
            ),
          };
        }),

      sendUserMessage: (taskId, content) => {
        const trimmed = content.trim();
        if (!trimmed) return;

        if (!get().backendConnected) return;
        const snap = get();
        const targetTask = snap.tasks.find((t) => t.id === taskId);
        if (!targetTask || !availableModels(snap).length) return;
        void catalogWrites.then(() => syncStateToBackend({
          mode: snap.mode,
          activePermissionTier: snap.activePermissionTier,
          rigSlots: snap.rigSlots,
          policyRules: snap.policyRules,
          ...(targetTask.turnCount === 0 ? { tasks: [targetTask] } : {}),
        })).then(() => apiSendTaskMessage(taskId, trimmed));
      },

      compressTaskHistory: (taskId) => {
        if (!get().backendConnected) return;
        void apiCompressTask(taskId).then((updated) => {
          if (!updated) return;
          set((state) => ({
            tasks: state.tasks.map((t) => (t.id === updated.id ? updated : t)),
          }));
        });
      },

      answerInterview: (taskId, itemId, optionId, customAnswer) => {
        let decisionText = customAnswer?.trim() || optionId;
        set((state) => ({
          tasks: state.tasks.map((t) => {
            if (t.id !== taskId) return t;
            const targetItem = t.stream.find((m) => m.id === itemId);
            const selectedOption = targetItem?.interview?.options.find(
              (o) => o.id === optionId,
            );
            decisionText = customAnswer?.trim() || selectedOption?.label || optionId;
            return {
              ...t,
              brief: {
                ...t.brief,
                confirmedDecisions: [
                  ...t.brief.confirmedDecisions,
                  {
                    id: `dec-${Date.now()}`,
                    text: decisionText,
                    source: '意图访谈 · 用户确认',
                    time: nowTimeStr(),
                  },
                ],
              },
              stream: t.stream.map((m) =>
                m.id === itemId && m.interview
                  ? {
                      ...m,
                      interview: {
                        ...m.interview,
                        answeredOptionId: optionId,
                        customAnswer,
                      },
                    }
                  : m,
              ),
            };
          }),
        }));
        if (get().backendConnected) {
          const snap = get();
          void syncStateToBackend({ tasks: snap.tasks }).then(() =>
            apiSendTaskMessage(taskId, `已确认：${decisionText}。请按此继续执行。`),
          );
        }
      },

      selectPlanCandidate: (taskId, itemId, planId) => {
        let chosenTitle = planId;
        set((state) => ({
          tasks: state.tasks.map((t) => {
            if (t.id !== taskId) return t;
            const target = t.stream.find((m) => m.id === itemId);
            const chosen = target?.plans?.find((p) => p.id === planId);
            if (chosen) chosenTitle = chosen.title;
            return {
              ...t,
              state: '执行中',
              brief: {
                ...t.brief,
                confirmedDecisions: [
                  ...t.brief.confirmedDecisions,
                  {
                    id: `dec-plan-${Date.now()}`,
                    text: `选用方案：${chosenTitle}`,
                    source: '方案选择 · 用户确认',
                    time: nowTimeStr(),
                  },
                ],
              },
              stream: t.stream.map((m) =>
                m.id === itemId && m.plans
                  ? {
                      ...m,
                      plans: m.plans.map((p) => ({
                        ...p,
                        selected: p.id === planId,
                      })),
                    }
                  : m,
              ),
            };
          }),
        }));
        if (get().backendConnected) {
          const snap = get();
          void syncStateToBackend({ tasks: snap.tasks }).then(() =>
            apiSendTaskMessage(taskId, `已选用方案「${chosenTitle}」，请开始执行。`),
          );
        }
      },

      resolvePermissionRequest: (taskId, itemId, decision, scope) => {
        if (!get().backendConnected) return;
        void apiResolvePermission(taskId, itemId, decision, scope).then((updated) => {
          if (!updated) return;
          set((state) => ({
            tasks: state.tasks.map((t) => (t.id === updated.id ? updated : t)),
          }));
        });
      },

      mergeVerdictPatch: (taskId, itemId) => {
        if (!get().backendConnected) return;
        void apiMergePatch(taskId, itemId).then((updated) => {
          if (!updated) return;
          set((state) => ({
            tasks: state.tasks.map((t) => (t.id === updated.id ? updated : t)),
          }));
        });
      },

      toggleRoleContextField: (taskId, roleId, field) =>
        set((state) => ({
          tasks: state.tasks.map((t) => {
            if (t.id !== taskId) return t;
            const target = t.roleProfiles.find((r) => r.roleId === roleId);
            const nextVal = target ? !target.visibleFields[field] : true;
            return {
              ...t,
              roleProfiles: t.roleProfiles.map((r) =>
                r.roleId === roleId
                  ? {
                      ...r,
                      visibleFields: {
                        ...r.visibleFields,
                        [field]: nextVal,
                      },
                    }
                  : r,
              ),
              ledger: [
                ...t.ledger,
                {
                  seq: t.ledger.length + 1,
                  time: nowTimeStr(),
                  actor: '用户',
                  model: target?.modelName ?? '-',
                  type: 'context',
                  detail: `调整 [${target?.roleTitle ?? roleId}] 上下文可见项 ${field} -> ${nextVal ? '可见' : '屏蔽'}`,
                  tokens: 0,
                  costCny: 0,
                },
              ],
            };
          }),
        })),

      toggleRoleIsolatedView: (taskId, roleId) =>
        set((state) => ({
          tasks: state.tasks.map((t) =>
            t.id === taskId
              ? {
                  ...t,
                  roleProfiles: t.roleProfiles.map((r) =>
                    r.roleId === roleId
                      ? { ...r, isolatedReviewView: !r.isolatedReviewView }
                      : r,
                  ),
                }
              : t,
          ),
        })),

      simulateUserInputPause: () =>
        set({ shangyangStatus: 'paused_by_user', shangyangIdleCountdown: 5 }),

      manualPauseShangyang: () =>
        set({ shangyangStatus: 'paused_manual', shangyangIdleCountdown: 0 }),

      resumeShangyang: () =>
        set({ shangyangStatus: 'running', shangyangIdleCountdown: 5 }),

      tickShangyangCountdown: () =>
        set((state) => {
          if (state.shangyangStatus !== 'paused_by_user') return state;
          if (state.shangyangIdleCountdown <= 1) {
            return { shangyangStatus: 'running', shangyangIdleCountdown: 5 };
          }
          return { shangyangIdleCountdown: state.shangyangIdleCountdown - 1 };
        }),

      setActivePermissionTier: (tier) => set({ activePermissionTier: tier }),

      updatePolicyRuleAction: (ruleId, action) =>
        set((state) => ({
          policyRules: state.policyRules.map((r) =>
            r.id === ruleId ? { ...r, action } : r,
          ),
        })),

      addPolicyRulePattern: (ruleId, pattern) =>
        set((state) => {
          const clean = pattern.trim();
          if (!clean) return state;
          return {
            policyRules: state.policyRules.map((r) =>
              r.id === ruleId && !r.patterns.includes(clean)
                ? { ...r, patterns: [...r.patterns, clean] }
                : r,
            ),
          };
        }),

      removePolicyRulePattern: (ruleId, pattern) =>
        set((state) => ({
          policyRules: state.policyRules.map((r) =>
            r.id === ruleId
              ? { ...r, patterns: r.patterns.filter((item) => item !== pattern) }
              : r,
          ),
        })),

      resetPolicyRules: () => set({ policyRules: INITIAL_POLICY_RULES }),
    }),
    {
      name: 'frankenstein-desktop-v2',
      version: 3,
      migrate: (state, version) => {
        const saved = state as ReturnType<typeof selectPersistedSettings> &
          Partial<Pick<AppState, 'tasks' | 'activeTaskId' | 'benchmarks'>>;
        const tasks = (saved.tasks ?? []).map(cleanTask).filter((t): t is TaskRecord => t !== null);
        const catalog = cleanCatalog({
          models: saved.models ?? [], providers: saved.providers ?? INITIAL_PROVIDERS,
          rigSlots: saved.rigSlots ?? createEmptyRig(),
        });
        return {
          ...saved,
          ...catalog,
          activePresetId: ASSEMBLY_PRESET_ID,
          tasks,
          activeTaskId: findActiveTask(tasks, saved.activeTaskId ?? '')?.id ?? '',
          benchmarks: cleanBenchmarks(saved.benchmarks ?? []),
          ...(version === 0 ? { theme: 'light' as const, onboardingCompleted: false } : {}),
        };
      },
      partialize: selectPersistedSettings,
    },
  ),
);

// Persist configuration mutations back to local SQLite daemon when connected
let syncTimer: ReturnType<typeof setTimeout> | null = null;
useAppStore.subscribe((state, prev) => {
  if (!state.backendConnected) return;
  const changed =
    state.mode !== prev.mode ||
    state.activePermissionTier !== prev.activePermissionTier ||
    state.activePresetId !== prev.activePresetId ||
    state.rigSlots !== prev.rigSlots ||
    state.policyRules !== prev.policyRules;
  if (!changed) return;

  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    const s = useAppStore.getState();
    if (!s.backendConnected) return;
    void syncStateToBackend({
      mode: s.mode,
      activePermissionTier: s.activePermissionTier,
      activePresetId: s.activePresetId,
      activeTaskId: s.activeTaskId,
      rigSlots: s.rigSlots,
      policyRules: s.policyRules,
    });
  }, 250);
});

export function useAvailableModels() {
  const models = useAppStore(s => s.models);
  const providers = useAppStore(s => s.providers);
  return useMemo(() => availableModels({ models, providers }), [models, providers]);
}
