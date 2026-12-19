import { isStaleTask, runtimeTask } from '../services/runtimeApi';
import type { RunEvent } from '../types/runtime';
import { create } from 'zustand';
import { transitionWorkspace } from '../services/workspaceTransition';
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
  apiControlTask,
  apiClearTaskMemories,
  apiResetModelScores,
  apiSummarizeTask,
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
  ModelPrices,
  ModelSkillSummary,
  NavSection,
  PermissionTierId,
  PolicyRuleItem,
  ProviderConfig,
  ProviderProtocol,
  RigSlotAssignment,
  RoleContextProfile,
  TaskControlAction,
  TaskDecision,
  TaskHistoryEdit,
  TaskRecord,
  TaskState,
  ThemeMode,
  WorkMode,
} from '../types/domain';

interface NewModelInput {
  prices?: ModelPrices;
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

export type SessionReservation = Pick<TaskRecord, 'id' | 'workspacePath'>;

export interface AppState {
  activeNav: NavSection;
  mode: WorkMode;
  theme: ThemeMode;
  onboardingCompleted: boolean;
  backendConnected: boolean;
  supportsModelEdits: boolean;
  workBuddyModelIds?: readonly string[];
  activeWorkspacePath: string;
  defaultWorkspacePath: string;
  providerTestFeedback: Record<string, { ok: boolean; detail: string }>;

  providers: ProviderConfig[];
  models: ModelConfig[];

  activePresetId: string;
  rigSlots: Record<AnatomicalSlotId, RigSlotAssignment>;
  selectedCandidateModelId: string | null;
  selectedSlotId: AnatomicalSlotId | null;

  tasks: TaskRecord[];
  activeTaskId: string;
  lastTaskByMode: Partial<Record<WorkMode, string>>;
  inspectorTab: 'brief' | 'evidence' | 'roles' | 'ledger';
  selectedDiffFileIdx: number;

  taskControls: Record<string, { action: TaskControlAction; error?: string } | undefined>;
  nextCoordinators: Record<string, string | undefined>;
  drafts: Record<string, { text: string } | undefined>;
  sends: Record<string, { pending: boolean; error?: string } | undefined>;
  setDraft: (taskId: string, text: string, workspacePath?: string) => void;

  activePermissionTier: PermissionTierId;
  policyRules: PolicyRuleItem[];
  benchmarks: BenchmarkRow[];
  modelScores: ModelSkillSummary[];
  resetModelScores: (modelId?: string) => Promise<void>;

  setActiveNav: (nav: NavSection) => void;
  setMode: (mode: WorkMode) => void;
  toggleTheme: () => void;
  completeOnboarding: () => void;
  hydrateFromBackend: () => Promise<void>;
  switchWorkspacePath: (targetPath: string) => Promise<{ ok: boolean; error?: string }>;
  createAndSwitchWorkspace: (path: string) => Promise<{ ok: boolean; error?: string }>;
  saveProviderSecret: (providerId: string, secret: string, verify?: boolean) => Promise<{ ok: boolean; storedInKeychain: boolean; detail?: string }>;
  acceptServerTask: (task: TaskRecord) => void;
  controlTask: (taskId: string, action: TaskControlAction) => Promise<void>;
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
  addProvider: (input: NewProviderInput) => ProviderConfig;
  deleteProvider: (providerId: string) => void;
  testProviderConnection: (providerId: string) => Promise<void>;
  syncProviderModels: (providerId: string) => Promise<{ ok: boolean; detail: string }>;
  addModel: (input: NewModelInput) => ModelConfig;
  updateModelPrices: (modelId: string, prices: ModelPrices) => void;
  updateModelEffectiveContext: (modelId: string, effectiveContextTokens: number) => void;
  toggleModelCapability: (
    modelId: string,
    cap: 'toolCalls' | 'reasoning' | 'promptCache' | 'vision',
  ) => void;
  clearRoleMemory: (taskId: string, roleKey?: string) => Promise<boolean>;

  setActiveTaskId: (taskId: string) => void;
  editTaskHistory: (taskId: string, edit: TaskHistoryEdit) => Promise<string | undefined>;
  createNewTask: (title: string, isolated?: boolean, retry?: SessionReservation) =>
    Promise<{ ok: true } | { ok: false; error: string; retry?: SessionReservation }>;
  rerunLastTurn: (taskId: string) => void;
  setTaskState: (taskId: string, state: TaskState) => void;
  selectNextCoordinatorModel: (taskId: string, modelId: string) => void;
  sendUserMessage: (taskId: string, content?: string | TaskDecision) => Promise<void>;
  changingRun: Record<string, boolean | undefined>;
  permissionRequests: Record<string, { pending:boolean; error?:string } | undefined>;
  summaryRequests: Record<string, { pending: boolean; error?: string } | undefined>;
  summarizeTask: (taskId: string) => Promise<void>;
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

  setActivePermissionTier: (tier: PermissionTierId) => void;
  updatePolicyRuleAction: (ruleId: string, action: ApprovalAction) => void;
  addPolicyRulePattern: (ruleId: string, pattern: string) => void;
  removePolicyRulePattern: (ruleId: string, pattern: string) => void;
  resetPolicyRules: () => void;
}

export function coordinatorForTask(state: AppState, task: TaskRecord) {
  return state.nextCoordinators[task.id] ?? task.pendingCoordinatorModelId ??
    (task.coordinatorModelId || state.rigSlots.head.modelId);
}

function nowTimeStr(): string {
  const d = new Date();
  return d.toTimeString().slice(0, 8);
}

export function findActiveTask(tasks: TaskRecord[], id: string, mode: WorkMode) {
  const selectable = (task: TaskRecord) => task.mode === mode && !task.archived;
  return tasks.find(t => t.id === id && selectable(t)) ?? tasks.find(selectable);
}

function selectTask(state: AppState, mode: WorkMode, active: TaskRecord | undefined, fallbackPath: string) {
  const activeTaskId = active?.id ?? '';
  return {
    mode,
    activeTaskId,
    activeWorkspacePath: active?.workspacePath || fallbackPath,
    lastTaskByMode: state.lastTaskByMode[mode] === activeTaskId
      ? state.lastTaskByMode : { ...state.lastTaskByMode, [mode]: activeTaskId },
  };
}

function selectMode(state: AppState, mode: WorkMode, task?: TaskRecord) {
  if (mode === state.mode) return task ? selectTask(state, mode, task, state.activeWorkspacePath) : state;
  const active = task ?? findActiveTask(state.tasks, state.lastTaskByMode[mode] ?? '', mode);
  const preset = state.activePresetId === ASSEMBLY_PRESET_ID
    ? undefined
    : availablePresets(availableModels(state)).find(item => item.mode === mode);
  return {
    ...selectTask(state, mode, active, state.defaultWorkspacePath),
    activePresetId: preset?.id ?? state.activePresetId,
    rigSlots: preset ? buildAssignmentsFromPreset(preset) : state.rigSlots,
  };
}

export const draftKey = (task: Pick<TaskRecord, 'id' | 'workspacePath'>) =>
  JSON.stringify([task.id,task.workspacePath ?? '']);

// Local edits and updates from another window must choose the same fallback.
function applyTaskUpdate(state: AppState, updated: TaskRecord) {
  if (isStaleTask(state.tasks.find(t => t.id === updated.id), updated)) return { tasks: state.tasks };
  const tasks = state.tasks.some(t => t.id === updated.id)
    ? state.tasks.map(t => t.id === updated.id ? updated : t)
    : [updated, ...state.tasks];
  if (updated.mode !== state.mode) return { tasks };
  const active = findActiveTask(tasks, state.activeTaskId, state.mode);
  return { tasks, ...selectTask(state, state.mode, active, state.activeWorkspacePath) };
}

let activeEventSource: EventSource | null = null;

// Only local edits own catalog writes. Bootstrap, SSE and provider checks already
// reflect server state and must never replay another window's stale catalog.
let catalogWrites = Promise.resolve<string | undefined>(undefined);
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
  activeNav: state.activeNav,
  lastTaskByMode: state.lastTaskByMode,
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
      defaultWorkspacePath: '',
      providerTestFeedback: {},

      providers: INITIAL_PROVIDERS,
      models: [],

      activePresetId: ASSEMBLY_PRESET_ID,
      rigSlots: createEmptyRig(),
      selectedCandidateModelId: null,
      selectedSlotId: 'head',

      tasks: [],
      activeTaskId: '',
      lastTaskByMode: {},
      inspectorTab: 'evidence',
      selectedDiffFileIdx: 0,

      taskControls: {},
      summaryRequests: {},
      changingRun: {},
      permissionRequests: {},
      drafts: {},
      nextCoordinators: {},
      sends: {},
      setDraft: (taskId, text, workspacePath) => set(state => {
        const task=state.tasks.find(t=>t.id===taskId);
        if (!task) return state;
        const key=draftKey({id:taskId, workspacePath:workspacePath ?? task.workspacePath});
        return { drafts:{...state.drafts,[key]:{text}} };
      }),

      activePermissionTier: 'sandbox',
      policyRules: INITIAL_POLICY_RULES,
      benchmarks: [],
      modelScores: [],

      setActiveNav: (nav) => {
        const { activeNav, onboardingCompleted } = get();
        transitionWorkspace(() => set({ activeNav: nav }), onboardingCompleted && activeNav !== nav);
      },

      setMode: mode => set(state => selectMode(state, mode)),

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
        // Older sessions used the daemon default. Resolve it before another
        // session's workspace can become the active path.
        const tasks = data.tasks.map(cleanTask).filter((t): t is TaskRecord => t !== null)
          .map(task => task.workspacePath ? task : { ...task, workspacePath: data.settings.workspacePath });
        // The engine has one global selection. Use it only until this client has
        // selected a mode, including an explicitly empty one.
        const { mode: localMode, lastTaskByMode } = get();
        const mode = lastTaskByMode[localMode] === undefined ? data.settings.mode : localMode;
        const active = findActiveTask(tasks, lastTaskByMode[mode] ?? data.settings.activeTaskId, mode);

        set((state) => ({
          backendConnected: true,
          supportsModelEdits: Boolean(data.supportsModelEdits),
          workBuddyModelIds: data.workBuddyModelIds,
          defaultWorkspacePath: data.settings.workspacePath,
          ...selectTask(state, mode, active, data.settings.workspacePath),
          activePermissionTier: data.settings.activePermissionTier,
          activePresetId: data.models.length === catalog.models.length ? data.settings.activePresetId : ASSEMBLY_PRESET_ID,
          ...catalog,
          policyRules: data.policyRules,
          benchmarks: cleanBenchmarks(data.benchmarks),
          modelScores: Array.isArray(data.modelScores) ? data.modelScores : [],
          tasks,
        }));

        if (typeof window !== 'undefined' && typeof EventSource !== 'undefined') {
          activeEventSource?.close();
          const es = new EventSource('/api/events');
          activeEventSource = es;

          // A compact event can arrive before a full task broadcast. Coalesce
          // repeated hints, and fill gaps only if the full snapshot is behind.
          const latest = new Map<string, number>();
          const refresh = (id: string, seq: number) => {
            const pending = latest.get(id);
            latest.set(id, Math.max(seq, pending ?? 0));
            if (pending !== undefined) return;
            setTimeout(() => {
              const wanted = latest.get(id)!;
              latest.delete(id);
              const previous = get().tasks.find(t => t.id === id);
              if (es !== activeEventSource || (previous?.runtime?.seq ?? -1) >= wanted) return;
              void runtimeTask(id).then(next => {
                const current = get().tasks.find(t => t.id === id);
                if (es !== activeEventSource || (current !== previous &&
                    (current?.runtime?.seq ?? -1) >= (next.runtime?.seq ?? -1))) return;
                get().acceptServerTask(next);
              }).catch(() => { /* A subsequent event or reconnect resynchronizes. */ });
            }, 120);
          };
          es.addEventListener('open', () => {
            const { activeTaskId, tasks } = get();
            for (const t of tasks) {
              if (t.running || t.runtime?.recovery || t.id === activeTaskId) refresh(t.id, Infinity);
            }
          });
          es.addEventListener('run_event', ev => {
            try {
              const e: RunEvent = JSON.parse((ev as MessageEvent).data);
              if (typeof e.taskId === 'string' && Number.isSafeInteger(e.seq)) refresh(e.taskId, e.seq);
            } catch { /* Ignore malformed notifications. */ }
          });

          es.addEventListener('task_updated', (ev) => {
            try {
              const updated = cleanTask(JSON.parse((ev as MessageEvent).data) as TaskRecord);
              if (!updated) return;
              set((state) => {
                const previous = state.tasks.find(t => t.id === updated.id);
                if (isStaleTask(previous, updated)) return state;
                if (!updated.workspacePath) updated.workspacePath = previous?.workspacePath || data.settings.workspacePath;
                const control = state.taskControls[updated.id];
                const confirmed = control && (!updated.running || updated.turnCount !== previous?.turnCount ||
                  (control.action !== 'abort' && updated.paused === (control.action === 'pause')));
                return {
                  ...(confirmed ? { taskControls: { ...state.taskControls, [updated.id]: undefined } } : {}),
                  ...applyTaskUpdate(state, updated),
                };
              });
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

          es.addEventListener('scores_updated', (ev) => {
            try {
              const nextScores = JSON.parse(
                (ev as MessageEvent).data,
              ) as ModelSkillSummary[];
              if (Array.isArray(nextScores)) set({ modelScores: nextScores });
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
        if (res.task?.id === activeTaskId) get().acceptServerTask(res.task);
        else set((state) => ({
          activeWorkspacePath: state.activeTaskId === activeTaskId ? ws.path : state.activeWorkspacePath,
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

      createAndSwitchWorkspace: async (path) => {
        const activeTaskId = get().activeTaskId;
        const res = await apiCreateWorkspace({ path, taskId: activeTaskId });
        if (!res.ok || !res.workspace) {
          return { ok: false, error: res.error || '无法创建该目录' };
        }
        const ws = res.workspace;
        if (res.task?.id === activeTaskId) get().acceptServerTask(res.task);
        else set((state) => ({
          activeWorkspacePath: state.activeTaskId === activeTaskId ? ws.path : state.activeWorkspacePath,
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
        const connectDeepSeek = providerId === 'deepseek' && Boolean(secret.trim());
        const res = await apiSaveProviderSecret(providerId, secret, connectDeepSeek || verify);
        if (!res) return { ok: false, storedInKeychain: false };
        if (res.provider) {
          set((state) => ({
            providers: state.providers.map((p) =>
              p.id === providerId ? res.provider! : p,
            ),
          }));
        }
        if (res.ok && connectDeepSeek) await get().syncProviderModels(providerId);
        return { ok: res.ok, storedInKeychain: res.storedInKeychain, detail: res.detail };
      },

      acceptServerTask: (task) => {
        const cleaned = cleanTask(task);
        if (cleaned) set(state => applyTaskUpdate(state, cleaned));
      },

      controlTask: async (taskId, action) => {
        const { tasks, taskControls, backendConnected } = get();
        const task = tasks.find(t => t.id === taskId);
        if (!task || !(task.running || (action === 'abort' && task.runtime?.recovery))) return;
        const current = taskControls[taskId];
        // Stop may supersede a pending pause while the current tool finishes.
        if (current && !current.error && (action !== 'abort' || current.action === 'abort')) return;
        const request = { action };
        set({ taskControls: { ...taskControls, [taskId]: request } });
        const result = backendConnected
          ? await apiControlTask(task, action)
          : { error: '本地引擎未连接' };
        set(state => {
          if (state.taskControls[taskId] !== request) return state;
          const controls = { ...state.taskControls };
          delete controls[taskId];
          const latest = state.tasks.find(t => t.id === taskId);
          if (!latest || (!latest.running && !latest.runtime?.recovery) || latest.turnCount !== task.turnCount ||
              ('task' in result && isStaleTask(latest, result.task))) return { taskControls: controls };
          if ('error' in result) {
            controls[taskId] = { action, error: result.error };
            return { taskControls: controls };
          }
          return {
            taskControls: controls,
            tasks: state.tasks.map(t => t.id !== taskId ? t : action === 'abort' || result.task.runtime
              ? result.task : { ...t, paused: result.task.paused }),
          };
        });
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
              locked: slotId === 'right_arm' || prevSlot.locked,
              runtimeStatus: 'standby',
              liveTokPerSec: 0,
              liveLatencyMs: 0,
              usedContextTokens: prevSlot.modelId === modelId ? prevSlot.usedContextTokens : 0,
            },
          };
          return {
            rigSlots: nextRigSlots,
            selectedCandidateModelId: null,
            selectedSlotId: slotId,
            ...(slotId === 'head' && state.activeTaskId ? {
              nextCoordinators: { ...state.nextCoordinators, [state.activeTaskId]: modelId },
            } : {}),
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
                locked: Boolean(to.modelId) && (fromSlot === 'right_arm' || from.locked),
                backupModelId: to.backupModelId,
                liveTokPerSec: to.liveTokPerSec,
                liveLatencyMs: to.liveLatencyMs,
              },
              [toSlot]: {
                ...to,
                modelId: from.modelId,
                locked: Boolean(from.modelId) && (toSlot === 'right_arm' || to.locked),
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
              locked: false,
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
      }),

      applyRigPreset: (presetId) => {
        if (presetId === ASSEMBLY_PRESET_ID) {
          get().clearAllSlots();
          return;
        }
        const preset = availablePresets(availableModels(get())).find((item) => item.id === presetId);
        if (!preset) return;
        set(state => ({
          ...selectMode(state, preset.mode),
          activePresetId: preset.id,
          rigSlots: buildAssignmentsFromPreset(preset),
        }));
      },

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
          inputPricePer1M: null,
          cachedInputPricePer1M: null,
          outputPricePer1M: null,
          ...(input.prices && Object.values(input.prices).some(price => price !== null) &&
            { ...input.prices, priceSource: 'manual' }),
          benchTokPerSec: 0,
          benchLatencyMs: 0,
          tierLabel: '自定义',
        };
        editCatalog((state) => ({ models: [...state.models, created] }));
        return created;
      },

      updateModelPrices: (modelId, prices) =>
        editCatalog(state => ({
          models: state.models.map(m => m.id === modelId ? { ...m, ...prices, priceSource: 'manual' } : m),
        })),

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
          if (!updated || updated.id !== taskId) return false;
          get().acceptServerTask(updated);
          return true;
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
        return true;
      },

      setActiveTaskId: (taskId) => set(state => {
        const task = state.tasks.find(t => t.id === taskId && !t.archived);
        return task ? selectMode(state, task.mode, task) : state;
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

      createNewTask: async (title, isolated, retry) => {
        const state = get();
        const active = findActiveTask(state.tasks, state.activeTaskId, state.mode);
        let wsPath = retry?.workspacePath || active?.workspacePath || state.activeWorkspacePath || undefined;
        if (isolated && !retry?.workspacePath) {
          const created = await apiCreateWorkspace({ name: title.trim() });
          if (!created.ok || !created.workspace?.path) {
            return { ok: false, error: created.error || '无法创建独立目录' };
          }
          wsPath = created.workspace.path;
        }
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
        const id = retry?.id ?? `task-${crypto.randomUUID()}`;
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
        const saved = state.backendConnected || isolated || retry
          ? await apiCreateTask(newTask) : { task: newTask };
        if ('error' in saved) {
          return { ok: false, error: saved.error, retry: { id, workspacePath: wsPath } };
        }
        set((prev) => ({
          tasks: [saved.task, ...prev.tasks.filter(t => t.id !== id)],
          ...(prev.mode === saved.task.mode
            ? selectTask(prev, prev.mode, saved.task, prev.activeWorkspacePath)
            : { lastTaskByMode: { ...prev.lastTaskByMode, [saved.task.mode]: id } }),
        }));
        return { ok: true };
      },

      rerunLastTurn: (taskId) => {
        const state = get();
        const task = state.tasks.find((t) => t.id === taskId);
        if (!task || task.running || task.runtime?.recovery || task.runtime?.state === 'AwaitingConfirmation') return;
        const lastUserMsg = task.runtime?.originalRequest || task.stream
          .filter((item) => item.seq >= (task.projectStartSeq ?? 0) && item.kind === 'user' && item.content?.trim())
          .at(-1)?.content;
        if (lastUserMsg) void state.sendUserMessage(taskId, lastUserMsg);
      },

      setTaskState: (taskId, nextState) =>
        set((state) => ({
          tasks: state.tasks.map((t) =>
            t.id === taskId && !t.runtime && !t.running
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

      selectNextCoordinatorModel: (taskId, modelId) =>
        set(state => {
          const task = state.tasks.find(t => t.id === taskId);
          if (!task || state.sends[taskId]?.pending) return state;
          const current = task.coordinatorModelId || state.rigSlots.head.modelId;
          return {
            nextCoordinators: {
              ...state.nextCoordinators,
              [taskId]: modelId === current && !task.pendingCoordinatorModelId ? undefined : modelId,
            },
            sends: { ...state.sends, [taskId]: undefined },
          };
        }),

      sendUserMessage: async (taskId, content) => {
        const snap = get();
        const task = snap.tasks.find(t => t.id === taskId);
        if (!task || task.running || task.runtime?.recovery) return;
        const key = draftKey(task);
        const draft = content === undefined ? snap.drafts[key] : undefined;
        const trimmed = typeof content === 'object' ? content : (content ?? draft?.text ?? '').trim();
        if (!trimmed || !snap.backendConnected || snap.sends[taskId]?.pending || snap.changingRun[taskId]) return;
        const coordinatorModelId = coordinatorForTask(snap, task);
        if (!coordinatorModelId || !availableModels(snap).some(m => m.id === coordinatorModelId)) return;
        set({ sends: { ...snap.sends, [taskId]: { pending: true } } });
        await catalogWrites;
        let configuration: string | undefined;
        const error = await syncStateToBackend({
          mode: snap.mode,
          activePermissionTier: snap.activePermissionTier,
          rigSlots: snap.rigSlots,
          policyRules: snap.policyRules,
        }, version => { configuration = version; }) || await apiSendTaskMessage(taskId, trimmed,
          { coordinatorModelId, turnCount: task.turnCount }, task.workspacePath, task.optionsVersion, configuration);
        set(state => {
          if (error) return { sends: { ...state.sends, [taskId]: { pending: false, error } } };
          return {
            sends: { ...state.sends, [taskId]: undefined },
            ...(state.nextCoordinators[taskId] === snap.nextCoordinators[taskId]
              ? { nextCoordinators: { ...state.nextCoordinators, [taskId]: undefined } } : {}),
            // The acknowledgement can arrive before or after the task stream.
            tasks: state.tasks.map(t => t.id === taskId && t.turnCount === task.turnCount
              ? { ...t, coordinatorModelId, pendingCoordinatorModelId: null } : t),
            // A response belongs to this exact edit, even if the user retyped identical text.
            ...(draft && state.drafts[key] === draft
              ? { drafts: { ...state.drafts, [key]: undefined } } : {}),
          };
        });
      },

      summarizeTask: async (taskId) => {
        const { backendConnected, tasks, summaryRequests } = get();
        const target = tasks.find(t => t.id === taskId);
        if (!backendConnected || !target || target.running || summaryRequests[taskId]?.pending) return;
        set({ summaryRequests: { ...summaryRequests, [taskId]: { pending: true } } });
        const result = await apiSummarizeTask(taskId);
        set(state => ({
          summaryRequests: {
            ...state.summaryRequests,
            [taskId]: 'error' in result ? { pending: false, error: result.error } : undefined,
          },
          // A newer SSE update may have already delivered this snapshot or started the next turn.
          ...('task' in result ? { tasks: state.tasks.map(t => t === target ? result.task : t) } : {}),
        }));
      },

      answerInterview: (taskId, itemId, optionId, customAnswer) => {
        void get().sendUserMessage(taskId, { itemId, optionId, customAnswer });
      },

      selectPlanCandidate: (taskId, itemId, planId) => {
        void get().sendUserMessage(taskId, { itemId, planId });
      },

      resolvePermissionRequest: async (taskId, itemId, decision, scope) => {
        const state = get();
        const key = taskId + '/' + itemId;
        const task = state.tasks.find(t => t.id===taskId);
        if (state.permissionRequests[key]?.pending ||
            task?.stream.find(i=>i.id===itemId)?.permission?.decision !== 'pending') return;
        const setRequest = (value?: { pending:boolean; error?:string }) => set(s=>({
          permissionRequests: { ...s.permissionRequests, [key]:value },
        }));
        if (!state.backendConnected) {
          setRequest({pending:false,error:'未连接本地引擎，恢复连接后请核对权限状态'});
          return;
        }
        setRequest({pending:true});
        const reply = await apiResolvePermission(taskId,itemId,decision,scope);
        const updated = reply ?? await runtimeTask(taskId).catch(()=>undefined);
        if (updated) get().acceptServerTask(updated);
        const latest = get().tasks.find(t=>t.id===taskId)?.stream.find(i=>i.id===itemId)?.permission;
        setRequest(latest?.decision==='pending'
          ? {pending:false,error:'未确认权限决定，请核对当前状态后重试'}
          : undefined);
      },

      mergeVerdictPatch: (taskId, itemId) => {
        if (!get().backendConnected) return;
        void apiMergePatch(taskId, itemId).then((updated) => {
          if (updated?.id === taskId) get().acceptServerTask(updated);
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

      resetModelScores: async (modelId) => {
        if (get().backendConnected) {
          const updated = await apiResetModelScores(modelId);
          if (updated) {
            set({ modelScores: updated });
            return;
          }
        }
        set((state) => ({
          modelScores: state.modelScores.map((summary) => {
            if (modelId && summary.modelId !== modelId) return summary;
            const clearedSkills = Object.fromEntries(
              Object.entries(summary.skills).map(([k, v]) => [
                k,
                v ? { ...v, sampleCount: 0, effectiveWeight: 0, updatedAt: '' } : v,
              ]),
            );
            return {
              ...summary,
              totalSamples: 0,
              avgToolSuccess: 1,
              skills: clearedSkills,
              topSkills: summary.topSkills.map((t) => ({ ...t, sampleCount: 0 })),
            };
          }),
        }));
      },
    }),
    {
      name: 'frankenstein-desktop-v2',
      version: 4,
      migrate: (state, version) => {
        const saved = state as ReturnType<typeof selectPersistedSettings> &
          Partial<Pick<AppState, 'tasks' | 'activeTaskId' | 'benchmarks'>>;
        if (version === 3) return { ...saved, models: cleanModels(saved.models ?? []) };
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
          activeTaskId: findActiveTask(tasks, saved.activeTaskId ?? '', saved.mode)?.id ?? '',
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
import.meta.hot?.dispose(() => {
  activeEventSource?.close();
  if (syncTimer) clearTimeout(syncTimer);
});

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
