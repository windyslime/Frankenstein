import { FREE_RIG } from '../data/anatomicalSlots';
import { isStaleTask, runtimeTask } from '../services/runtimeApi';
import type { RunEvent } from '../types/runtime';
import { create } from 'zustand';
import { transitionWorkspace } from '../services/workspaceTransition';
import { persist } from 'zustand/middleware';
import {
  ANATOMICAL_SLOTS,
  ASSEMBLY_PRESET_ID,
  CUSTOM_PRESET_ID,
  buildAssignmentsFromPreset,
  createEmptyRig,
  availablePresets,
} from '../data/anatomicalSlots';
import { INITIAL_POLICY_RULES } from '../data/initialPolicies';
import { cleanBenchmarks, cleanCatalog, cleanModels, cleanSlots, cleanTask } from '../data/legacyData';
import { availableModels } from '../data/availableModels';
import { roleCeiling, isWorkBuddy, modelAllowed, workBuddyModelError,freeEndpoint,freeGatewayId,freeUpstream } from '../services/workbuddy';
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
  apiSteerTask,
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
  gateway?: ProviderConfig['gateway'];
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKeyRef: string;
  accentColor: string;
}

export type SessionReservation = Pick<TaskRecord, 'id' | 'workspacePath'>;

export interface AppState {
  executionChannel?: 'hy4-free' | 'offline';
  activeNav: NavSection;
  mode: WorkMode;
  theme: ThemeMode;
  onboardingCompleted: boolean;
  backendConnected: boolean;
  backendReconnecting: boolean;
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
  sends: Record<string, { pending: boolean; error?: string; queued?: number } | undefined>;
  setDraft: (taskId: string, text: string, workspacePath?: string) => void;

  activePermissionTier: PermissionTierId;
  policyRules: PolicyRuleItem[];
  benchmarks: BenchmarkRow[];
  modelScores: ModelSkillSummary[];
  syncError: string | null;
  clearSyncError: () => void;
  permissionRequests: Record<string, { pending: boolean; error?: string } | undefined>;
  mergeRequests: Record<string, { pending: boolean; error?: string } | undefined>;
  memoryErrors: Record<string, string | undefined>;
  scoreResetState: { pending: boolean; error?: string };
  testingProviders: Record<string, boolean | undefined>;
  syncingProviders: Record<string, boolean | undefined>;
  resetModelScores: (modelId?: string) => Promise<{ ok: boolean; error?: string }>;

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
  assignModelToSlot: (slotId: AnatomicalSlotId, modelId: string) => boolean;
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
  deleteModel: (modelId: string) => void;
  updateModelPrices: (modelId: string, prices: ModelPrices) => void;
  updateModelEffectiveContext: (modelId: string, effectiveContextTokens: number) => void;
  toggleModelCapability: (
    modelId: string,
    cap: 'toolCalls' | 'reasoning' | 'promptCache' | 'vision',
  ) => void;
  clearRoleMemory: (taskId: string, roleKey?: string) => Promise<{ ok: boolean; error?: string }>;

  setActiveTaskId: (taskId: string) => void;
  editTaskHistory: (taskId: string, edit: TaskHistoryEdit) => Promise<string | undefined>;
  createNewTask: (title: string, isolated?: boolean, retry?: SessionReservation) =>
    Promise<{ ok: true } | { ok: false; error: string; retry?: SessionReservation }>;
  rerunLastTurn: (taskId: string) => void;
  setTaskState: (taskId: string, state: TaskState) => void;
  selectNextCoordinatorModel: (taskId: string, modelId: string) => void;
  sendUserMessage: (taskId: string, content?: string | TaskDecision) => Promise<void>;
  changingRun: Record<string, boolean | undefined>;
  summaryRequests: Record<string, { pending: boolean; error?: string } | undefined>;
  summarizeTask: (taskId: string) => Promise<void>;
  answerInterview: (taskId: string, itemId: string, optionId: string, customAnswer?: string) => void;
  selectPlanCandidate: (taskId: string, itemId: string, planId: string) => void;
  resolvePermissionRequest: (
    taskId: string,
    itemId: string,
    decision: 'approved' | 'rejected',
    scope: 'once' | 'task' | 'whitelist',
  ) => Promise<{ ok: boolean; error?: string }>;
  mergeVerdictPatch: (taskId: string, itemId: string) => Promise<{ ok: boolean; error?: string }>;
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
  if(state.executionChannel==='hy4-free')return FREE_RIG.assignments.head.modelId;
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

const VALID_PERMISSION_TIERS = new Set<PermissionTierId>(['review', 'sandbox', 'auto', 'turbo']);

function sanitizePermissionTier(tier: unknown): PermissionTierId {
  return typeof tier === 'string' && VALID_PERMISSION_TIERS.has(tier as PermissionTierId)
    ? (tier as PermissionTierId)
    : 'sandbox';
}

function nextLedgerSeq(ledger: TaskRecord['ledger']): number {
  return ledger.reduce((max, event) => (event.seq > max ? event.seq : max), 0) + 1;
}

function hasAnyRigAssignment(slots: Record<AnatomicalSlotId, RigSlotAssignment>): boolean {
  return ANATOMICAL_SLOTS.some(({ id }) => Boolean(slots[id].modelId || slots[id].backupModelId));
}

function slotsMatchPreset(
  slots: Record<AnatomicalSlotId, RigSlotAssignment>,
  preset: ReturnType<typeof availablePresets>[number],
): boolean {
  return ANATOMICAL_SLOTS.every(({ id }) => {
    const actual = slots[id];
    const expected = preset.assignments[id];
    return actual.modelId === expected.modelId &&
      actual.backupModelId === expected.backupModelId &&
      actual.locked === expected.locked;
  });
}

function pruneCatalogReferences(
  state: AppState,
  remainingModels: ModelConfig[],
): Pick<AppState, 'rigSlots' | 'selectedCandidateModelId' | 'activePresetId' | 'nextCoordinators'> {
  const validIds = new Set(remainingModels.map((m) => m.id));
  const nextSlots = { ...state.rigSlots };
  let slotsChanged = false;
  for (const { id } of ANATOMICAL_SLOTS) {
    const slot = nextSlots[id];
    const modelRemoved = Boolean(slot.modelId && !validIds.has(slot.modelId));
    const backupRemoved = Boolean(slot.backupModelId && !validIds.has(slot.backupModelId));
    if (modelRemoved) {
      nextSlots[id] = {
        ...slot,
        modelId: null,
        locked: false,
        backupModelId: null,
        runtimeStatus: 'idle',
        liveTokPerSec: 0,
        liveLatencyMs: 0,
        usedContextTokens: 0,
      };
      slotsChanged = true;
    } else if (backupRemoved) {
      nextSlots[id] = { ...slot, backupModelId: null };
      slotsChanged = true;
    }
  }
  const nextCoordinators: Record<string, string | undefined> = {};
  // An unavailable selection must still override the previous coordinator.
  // The composer keeps the draft and asks the user to choose again.
  const taskIds = new Set(state.tasks.map(t => t.id));
  for (const [taskId, modelId] of Object.entries(state.nextCoordinators)) {
    if (modelId && (validIds.has(modelId) || taskIds.has(taskId))) nextCoordinators[taskId] = modelId;
  }
  return {
    rigSlots: nextSlots,
    selectedCandidateModelId:
      state.selectedCandidateModelId && validIds.has(state.selectedCandidateModelId)
        ? state.selectedCandidateModelId
        : null,
    activePresetId: slotsChanged
      ? (hasAnyRigAssignment(nextSlots) ? CUSTOM_PRESET_ID : ASSEMBLY_PRESET_ID)
      : state.activePresetId,
    nextCoordinators,
  };
}

function selectTask(state: AppState, mode: WorkMode, active: TaskRecord | undefined, fallbackPath: string) {
  const activeTaskId = active?.id ?? '';
  const switchedTask = activeTaskId !== state.activeTaskId;
  return {
    mode,
    activeTaskId,
    activeWorkspacePath: active?.workspacePath || fallbackPath,
    ...(switchedTask ? { selectedDiffFileIdx: 0 } : {}),
    lastTaskByMode: state.lastTaskByMode[mode] === activeTaskId
      ? state.lastTaskByMode : { ...state.lastTaskByMode, [mode]: activeTaskId },
  };
}

function selectMode(state: AppState, mode: WorkMode, task?: TaskRecord) {
  if (mode === state.mode) return task ? selectTask(state, mode, task, state.activeWorkspacePath) : state;
  const active = task ?? findActiveTask(state.tasks, state.lastTaskByMode[mode] ?? '', mode);
  const presets = availablePresets(availableModels(state));
  const currentPreset = state.activePresetId !== ASSEMBLY_PRESET_ID && state.activePresetId !== CUSTOM_PRESET_ID
    ? presets.find((item) => item.id === state.activePresetId)
    : undefined;
  const shouldSwitchPreset = Boolean(currentPreset && slotsMatchPreset(state.rigSlots, currentPreset));
  const nextPreset = shouldSwitchPreset ? presets.find((item) => item.mode === mode) : undefined;
  return {
    ...selectTask(state, mode, active, state.defaultWorkspacePath),
    ...(nextPreset
      ? { activePresetId: nextPreset.id, rigSlots: buildAssignmentsFromPreset(nextPreset) }
      : {}),
  };
}

// A lost receipt must not silently retarget the same edit at a newer run.
const submittedChanges = new WeakMap<{text:string}, import('../types/runtime').SteeringInput>();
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
let hydrateSeq = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let retryDelay = 1_000;

function cancelBootstrap() {
  hydrateSeq++;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
}

function scheduleBootstrap() {
  if (reconnectTimer !== undefined) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    const state = useAppStore.getState();
    if (state.backendReconnecting) void state.hydrateFromBackend();
  }, retryDelay);
  retryDelay = Math.min(retryDelay * 2, 30_000);
}

let workspaceSwitchSeq = 0;
let remoteMutationDepth = 0;
const reconnectNotice = '本地引擎正在重连，请稍后重试。';
const isDesktop = () => typeof window !== 'undefined' && window.frankensteinDesktop?.isElectron === true;
let customProviderSeq = 0;
const testSeqByProvider = new Map<string, number>();
const syncSeqByProvider = new Map<string, number>();

function withRemoteMutation<T>(fn: () => T): T {
  remoteMutationDepth += 1;
  try {
    return fn();
  } finally {
    remoteMutationDepth -= 1;
  }
}

// Only local edits own catalog writes. Bootstrap, SSE and provider checks already
// reflect server state and must never replay another window's stale catalog.
let catalogWrites = Promise.resolve<string | undefined>(undefined);
function queueStateSync(payload: Record<string, unknown>, options?: { keepalive?: boolean }) {
  catalogWrites = catalogWrites.then(async () => {
    const error = await syncStateToBackend(payload, options);
    useAppStore.setState({ syncError: error ?? null });
    return error;
  });
  return catalogWrites;
}

function editCatalog(update: (state: AppState) => Partial<AppState>) {
  const state = useAppStore.getState();
  const patch = update(state);
  if (state.backendConnected) {
    withRemoteMutation(() => useAppStore.setState(patch));
  } else {
    useAppStore.setState(patch);
  }
  if (state.backendConnected) {
    const { models, providers, rigSlots, activePresetId } = patch;
    const previous = new Set(state.models);
    const modelEdits = models?.filter((model) => !previous.has(model));
    const removedModelIds = models
      ? state.models.filter((m) => !models.some((next) => next.id === m.id)).map((m) => m.id)
      : undefined;
    const basePayload: Record<string, unknown> = {
      ...(providers !== undefined ? { providers } : {}),
      ...(rigSlots !== undefined ? { rigSlots } : {}),
      ...(activePresetId !== undefined ? { activePresetId } : {}),
    };
    const payload = state.supportsModelEdits && (!removedModelIds || removedModelIds.length === 0)
      ? { ...basePayload, ...(modelEdits ? { modelEdits } : {}) }
      : { ...basePayload, ...(models !== undefined ? { models } : {}) };
    void queueStateSync(payload);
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
      backendReconnecting: isDesktop(),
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
      syncError: null,
      clearSyncError: () => set({ syncError: null }),
      permissionRequests: {},
      mergeRequests: {},
      memoryErrors: {},
      scoreResetState: { pending: false },
      testingProviders: {},
      syncingProviders: {},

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
        cancelBootstrap();
        const seq = hydrateSeq;
        if (isDesktop() && !get().backendConnected && !get().backendReconnecting) {
          set({ backendReconnecting: true });
        }
        const data = await fetchBootstrap();
        if (seq !== hydrateSeq) return;
        if (!data?.settings || !Array.isArray(data.tasks) || !Array.isArray(data.models) ||
            !Array.isArray(data.providers) || !data.rigSlots || !Array.isArray(data.benchmarks)) {
          if (get().backendReconnecting) scheduleBootstrap();
          return;
        }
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
        const safeTier = sanitizePermissionTier(data.settings.activePermissionTier);

        withRemoteMutation(() => {
          set((state) => ({
            backendConnected: true,
            backendReconnecting: false,
            executionChannel: data.executionChannel,
            supportsModelEdits: Boolean(data.supportsModelEdits),
            workBuddyModelIds: data.workBuddyModelIds,
            defaultWorkspacePath: data.settings.workspacePath,
            ...selectTask(state, mode, active, data.settings.workspacePath),
            activePermissionTier: safeTier,
            activePresetId: data.executionChannel==='hy4-free'? FREE_RIG.id : data.models.length === catalog.models.length ? data.settings.activePresetId : ASSEMBLY_PRESET_ID,
            ...catalog,
            policyRules: Array.isArray(data.policyRules) ? data.policyRules : INITIAL_POLICY_RULES,
            benchmarks: cleanBenchmarks(data.benchmarks),
            modelScores: Array.isArray(data.modelScores) ? data.modelScores : [],
            tasks,
          }));
        });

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
          es.onopen = () => {
            if (activeEventSource !== es) return;
            if (get().backendReconnecting) {
              void get().hydrateFromBackend();
            } else {
              retryDelay = 1_000;
              withRemoteMutation(() => set({ backendConnected: true }));
            }
          };

          es.onerror = () => {
            if (activeEventSource !== es) return;
            cancelBootstrap();
            withRemoteMutation(() => set({ backendConnected: false, backendReconnecting: true }));
            // A closed stream will not reconnect on its own.
            if (es.readyState != null && es.readyState === EventSource.CLOSED) scheduleBootstrap();
          };

          es.addEventListener('task_updated', (ev) => {
            try {
              const updated = cleanTask(JSON.parse((ev as MessageEvent).data) as TaskRecord);
              if (!updated) return;
              withRemoteMutation(() => {
                set((state) => {
                  const previous = state.tasks.find(t => t.id === updated.id);
                  if (isStaleTask(previous, updated)) return state;
                  if (!updated.workspacePath) {
                    updated.workspacePath = previous?.workspacePath || state.defaultWorkspacePath;
                  }
                  const control = state.taskControls[updated.id];
                  const confirmed = control && (!updated.running || updated.turnCount !== previous?.turnCount ||
                    (control.action !== 'abort' && updated.paused === (control.action === 'pause')));
                  return {
                    ...(confirmed ? { taskControls: { ...state.taskControls, [updated.id]: undefined } } : {}),
                    ...applyTaskUpdate(state, updated),
                  };
                });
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
              withRemoteMutation(() => set({ rigSlots: cleanSlots(nextRig) }));
            } catch {
              // Ignore
            }
          });

          es.addEventListener('models_updated', (ev) => {
            try {
              const models = JSON.parse((ev as MessageEvent).data) as ModelConfig[];
              if (Array.isArray(models)) withRemoteMutation(() => set({ models: cleanModels(models) }));
            } catch {
              // Ignore malformed SSE events.
            }
          });

          es.addEventListener('provider_updated', (ev) => {
            try {
              const updated = JSON.parse((ev as MessageEvent).data) as ProviderConfig;
              withRemoteMutation(() => {
                set((state) => ({
                  providers: state.providers.map((p) =>
                    p.id === updated.id ? updated : p,
                  ),
                }));
              });
            } catch {
              // Ignore
            }
          });

          es.addEventListener('policy_updated', (ev) => {
            try {
              const nextRules = JSON.parse(
                (ev as MessageEvent).data,
              ) as PolicyRuleItem[];
              if (Array.isArray(nextRules)) {
                withRemoteMutation(() => set({ policyRules: nextRules }));
              }
            } catch {
              // Ignore
            }
          });

          es.addEventListener('scores_updated', (ev) => {
            try {
              const nextScores = JSON.parse(
                (ev as MessageEvent).data,
              ) as ModelSkillSummary[];
              if (Array.isArray(nextScores)) withRemoteMutation(() => set({ modelScores: nextScores }));
            } catch {
              // Ignore
            }
          });
        }
      },

      switchWorkspacePath: async (targetPath) => {
        const current = get();
        const activeTaskId = current.activeTaskId;
        const activeTask = current.tasks.find((t) => t.id === activeTaskId);
        if (activeTask?.running) {
          return { ok: false, error: '当前任务正在运行中，请等待结束或停止后再切换工作区。' };
        }
        const seq = ++workspaceSwitchSeq;
        const res = await apiInspectWorkspace(targetPath, activeTaskId);
        if (!res.ok || !res.workspace) {
          return { ok: false, error: res.error || '目录不可用' };
        }
        if (seq !== workspaceSwitchSeq) {
          return { ok: false, error: '已发起新的目录切换请求' };
        }
        const ws = res.workspace;
        if (res.task?.id === activeTaskId) get().acceptServerTask(res.task);
        else set((state) => {
          const target = state.tasks.find((t) => t.id === activeTaskId);
          if (target?.running) return state;
          const isCurrent = state.activeTaskId === activeTaskId;
          return {
            activeWorkspacePath: isCurrent ? ws.path : state.activeWorkspacePath,
            ...(isCurrent ? { selectedDiffFileIdx: 0 } : {}),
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
          };
        });
        return { ok: true };
      },

      createAndSwitchWorkspace: async (path) => {
        const current = get();
        const activeTaskId = current.activeTaskId;
        const activeTask = current.tasks.find((t) => t.id === activeTaskId);
        if (activeTask?.running) {
          return { ok: false, error: '当前任务正在运行中，请等待结束或停止后再切换工作区。' };
        }
        const seq = ++workspaceSwitchSeq;
        const res = await apiCreateWorkspace({ path, taskId: activeTaskId });
        if (!res.ok || !res.workspace) {
          return { ok: false, error: res.error || '无法创建该目录' };
        }
        if (seq !== workspaceSwitchSeq) {
          return { ok: false, error: '已发起新的目录切换请求' };
        }
        const ws = res.workspace;
        if (res.task?.id === activeTaskId) get().acceptServerTask(res.task);
        else set((state) => {
          const target = state.tasks.find((t) => t.id === activeTaskId);
          if (target?.running) return state;
          const isCurrent = state.activeTaskId === activeTaskId;
          return {
            activeWorkspacePath: isCurrent ? ws.path : state.activeWorkspacePath,
            ...(isCurrent ? { selectedDiffFileIdx: 0 } : {}),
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
          };
        });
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

      assignModelToSlot: (slotId, modelId) => {
        let assigned = false;
        set((state) => {
          if (state.executionChannel) return state;
          const model = availableModels(state).find(m => m.id === modelId);
          if (!model) return state;
          assigned = true;
          const prevSlot = state.rigSlots[slotId];
          const nextRigSlots = {
            ...state.rigSlots,
            [slotId]: {
              ...prevSlot,
              modelId,
              backupModelId: prevSlot.backupModelId === modelId ? null : prevSlot.backupModelId,
              locked: slotId === 'right_arm' || prevSlot.locked,
              runtimeStatus: 'standby' as const,
              liveTokPerSec: 0,
              liveLatencyMs: 0,
              usedContextTokens: prevSlot.modelId === modelId ? prevSlot.usedContextTokens : 0,
            },
          };
          return {
            activePresetId: CUSTOM_PRESET_ID,
            rigSlots: nextRigSlots,
            selectedCandidateModelId: null,
            selectedSlotId: slotId,
            ...(slotId === 'head' && state.activeTaskId ? {
              nextCoordinators: { ...state.nextCoordinators, [state.activeTaskId]: modelId },
            } : {}),
          };
        });
        return assigned;
      },

      assignBackupModel: (slotId, backupModelId) =>
        set((state) => {
          if (state.executionChannel) return state;
          const slot = state.rigSlots[slotId];
          if (backupModelId && backupModelId === slot.modelId) return state;
          return {
            activePresetId: CUSTOM_PRESET_ID,
            rigSlots: {
              ...state.rigSlots,
              [slotId]: {
                ...slot,
                backupModelId,
              },
            },
          };
        }),

      toggleSlotLock: (slotId) =>
        set((state) => state.executionChannel ? state : ({
          activePresetId: CUSTOM_PRESET_ID,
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
          if (state.executionChannel) return state;
          if (fromSlot === toSlot) return state;
          const from = state.rigSlots[fromSlot];
          const to = state.rigSlots[toSlot];
          const nextSlots = {
            ...state.rigSlots,
            [fromSlot]: {
              ...from,
              modelId: to.modelId,
              locked: Boolean(to.modelId) && (fromSlot === 'right_arm' || from.locked),
              backupModelId: to.backupModelId === to.modelId ? null : to.backupModelId,
              runtimeStatus: to.modelId ? to.runtimeStatus : ('idle' as const),
              liveTokPerSec: to.modelId ? to.liveTokPerSec : 0,
              liveLatencyMs: to.modelId ? to.liveLatencyMs : 0,
              usedContextTokens: to.modelId ? to.usedContextTokens : 0,
            },
            [toSlot]: {
              ...to,
              modelId: from.modelId,
              locked: Boolean(from.modelId) && (toSlot === 'right_arm' || to.locked),
              backupModelId: from.backupModelId === from.modelId ? null : from.backupModelId,
              runtimeStatus: from.modelId ? from.runtimeStatus : ('idle' as const),
              liveTokPerSec: from.modelId ? from.liveTokPerSec : 0,
              liveLatencyMs: from.modelId ? from.liveLatencyMs : 0,
              usedContextTokens: from.modelId ? from.usedContextTokens : 0,
            },
          };
          const headChanged = fromSlot === 'head' || toSlot === 'head';
          const nextHeadId = nextSlots.head.modelId ?? undefined;
          return {
            activePresetId: hasAnyRigAssignment(nextSlots) ? CUSTOM_PRESET_ID : ASSEMBLY_PRESET_ID,
            rigSlots: nextSlots,
            selectedSlotId: toSlot,
            ...(headChanged && state.activeTaskId ? {
              nextCoordinators: { ...state.nextCoordinators, [state.activeTaskId]: nextHeadId },
            } : {}),
          };
        }),

      clearSlot: (slotId) =>
        set((state) => {
          if (state.executionChannel) return state;
          const nextSlots = {
            ...state.rigSlots,
            [slotId]: {
              ...state.rigSlots[slotId],
              modelId: null,
              locked: false,
              backupModelId: null,
              runtimeStatus: 'idle' as const,
              liveTokPerSec: 0,
              liveLatencyMs: 0,
              usedContextTokens: 0,
            },
          };
          return {
            activePresetId: hasAnyRigAssignment(nextSlots) ? CUSTOM_PRESET_ID : ASSEMBLY_PRESET_ID,
            rigSlots: nextSlots,
            ...(slotId === 'head' && state.activeTaskId ? {
              nextCoordinators: { ...state.nextCoordinators, [state.activeTaskId]: undefined },
            } : {}),
          };
        }),

      clearAllSlots: () => set((state) => state.executionChannel ? state : ({
        activePresetId: ASSEMBLY_PRESET_ID,
        rigSlots: createEmptyRig(),
        selectedCandidateModelId: null,
        selectedSlotId: 'head',
        ...(state.activeTaskId ? {
          nextCoordinators: { ...state.nextCoordinators, [state.activeTaskId]: undefined },
        } : {}),
      })),

      applyRigPreset: (presetId) => {
        if(get().executionChannel)return;
        if (presetId === ASSEMBLY_PRESET_ID) {
          get().clearAllSlots();
          return;
        }
        const preset = availablePresets(availableModels(get())).find((item) => item.id === presetId);
        if (!preset) return;
        set(state => {
          const nextSlots = buildAssignmentsFromPreset(preset);
          return {
            ...selectMode(state, preset.mode),
            activePresetId: preset.id,
            rigSlots: nextSlots,
            ...(state.activeTaskId ? {
              nextCoordinators: { ...state.nextCoordinators, [state.activeTaskId]: nextSlots.head.modelId ?? undefined },
            } : {}),
          };
        });
      },

      addProvider: (input) => {
        const pinned=get().executionChannel==='hy4-free'&&input.gateway==='workbuddy';
        if(pinned&&!freeEndpoint(input))throw Error('免费通道只支持本机 WorkBuddy 的 /v1 地址。');
        if(pinned&&get().providers.some(p=>p.id===freeGatewayId))
          throw Error('已有免费通道，请在原有 WorkBuddy 网关上更新配置。');
        const id = pinned?freeGatewayId:`custom-${Date.now()}${String(++customProviderSeq).padStart(2, '0')}`;
        const created: ProviderConfig = {
          id,
          name: input.name,
          gateway: input.gateway,
          protocol: input.protocol,
          baseUrl: input.baseUrl,
          apiKeyRef: input.apiKeyRef,
          accentColor: input.accentColor,
          status: 'untested',
          cacheProfile: {
            verifiedDate: '未验证',
            sessionContinuity: '客户端历史重建',
            responseIdTtl: '未知',
            cacheType: 'stateless',
            cacheTtl: '未知（待测试验证）',
            notes: '用户自定义接入端点',
          },
        };
        if (isWorkBuddy(created)) created.allowedModelIds = pinned?
          (get().workBuddyModelIds??[freeUpstream]).filter(id=>id===freeUpstream):get().workBuddyModelIds;
        editCatalog((state) => ({ providers: [...state.providers, created] }));
        return created;
      },

      deleteProvider: (providerId) =>
        editCatalog((state) => {
          const remainingModels = state.models.filter((m) => m.providerId !== providerId);
          const nextFeedback = { ...state.providerTestFeedback };
          delete nextFeedback[providerId];
          return {
            providers: state.providers.filter((p) => p.id !== providerId),
            models: remainingModels,
            providerTestFeedback: nextFeedback,
            ...pruneCatalogReferences(state, remainingModels),
          };
        }),

      testProviderConnection: async (providerId) => {
        const online = get().backendConnected;
        const seq = (testSeqByProvider.get(providerId) ?? 0) + 1;
        testSeqByProvider.set(providerId, seq);
        set((state) => ({
          testingProviders: { ...state.testingProviders, [providerId]: true },
        }));
        if (online) await catalogWrites;
        const res = online ? await apiTestProvider(providerId) : null;
        if (testSeqByProvider.get(providerId) !== seq) return;
        const feedback = res?.result ?? {
          ok: false,
          detail: online ? '连接检测请求失败，请检查本地引擎。' : '本地引擎未连接，无法测试连接。',
        };
        set((state) => {
          const exists = state.providers.some((p) => p.id === providerId);
          const nextTesting = { ...state.testingProviders };
          delete nextTesting[providerId];
          if (!exists) return { testingProviders: nextTesting };
          return {
            testingProviders: nextTesting,
            providers: state.providers.map((p) => p.id === providerId
              ? res?.provider ?? { ...p, status: 'untested' as const, lastLatencyMs: undefined }
              : p),
            providerTestFeedback: {
              ...state.providerTestFeedback,
              [providerId]: { ok: feedback.ok, detail: feedback.detail },
            },
          };
        });
      },

      syncProviderModels: async (providerId) => {
        const online = get().backendConnected;
        const seq = (syncSeqByProvider.get(providerId) ?? 0) + 1;
        syncSeqByProvider.set(providerId, seq);
        set((state) => ({
          syncingProviders: { ...state.syncingProviders, [providerId]: true },
        }));
        if (online) await catalogWrites;
        const before = new Set(get().models);
        const beforeIds = new Set(get().models.map((m) => m.id));
        const res = online ? await apiSyncProviderModels(providerId) : null;
        if (syncSeqByProvider.get(providerId) !== seq) {
          return { ok: false, detail: '已被更新的同步请求替代' };
        }
        const ok = Boolean(res?.ok && res.models);
        const detail = res?.detail || (ok ? '同步完成' : online
          ? '同步请求失败，请检查本地引擎。'
          : '本地引擎未连接，无法同步远端模型目录');
        set((state) => {
          const nextSyncing = { ...state.syncingProviders };
          delete nextSyncing[providerId];
          const providerIds = new Set(state.providers.map((p) => p.id));
          if (!providerIds.has(providerId)) return { syncingProviders: nextSyncing };
          const feedback = { ...state.providerTestFeedback, [providerId]: { ok, detail } };
          if (!ok || !res?.models) return { syncingProviders: nextSyncing, providerTestFeedback: feedback };
          // SSE updates and local edits/deletions can arrive before this HTTP response.
          const currentIds = new Set(state.models.map((m) => m.id));
          const merged = new Map<string, ModelConfig>();
          for (const model of cleanModels(res.models)) {
            if (!providerIds.has(model.providerId)) continue;
            if (beforeIds.has(model.id) && !currentIds.has(model.id)) continue;
            merged.set(model.id, model);
          }
          for (const model of state.models) {
            if (!before.has(model) && providerIds.has(model.providerId)) {
              merged.set(model.id, model);
            }
          }
          const nextModels = [...merged.values()];
          return {
            syncingProviders: nextSyncing,
            models: nextModels,
            providerTestFeedback: feedback,
            ...pruneCatalogReferences(state, nextModels),
          };
        });
        return { ok, detail };
      },

      addModel: (input) => {
        const provider = get().providers.find((p) => p.id === input.providerId);
        const pinned=get().executionChannel==='hy4-free'&&input.providerId===freeGatewayId;
        if (!modelAllowed(provider, input.modelId)||pinned&&(!provider||input.modelId!==freeUpstream))
          throw new Error(workBuddyModelError);
        if(pinned&&get().models.some(m=>m.providerId===input.providerId&&m.modelId===input.modelId))
          throw Error('已有免费模型，请使用同步目录更新。');
        const created: ModelConfig = {
          id: pinned?FREE_RIG.assignments.head.modelId:`model-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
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

      deleteModel: (modelId) =>
        editCatalog((state) => {
          const remainingModels = state.models.filter((m) => m.id !== modelId);
          return {
            models: remainingModels,
            ...pruneCatalogReferences(state, remainingModels),
          };
        }),

      updateModelPrices: (modelId, prices) =>
        editCatalog(state => ({
          models: state.models.map(m => m.id === modelId ? { ...m, ...prices, priceSource: 'manual' } : m),
        })),

      updateModelEffectiveContext: (modelId, effectiveContextTokens) =>
        editCatalog((state) => ({
          models: state.models.map((m) => {
            if (m.id !== modelId) return m;
            if (!Number.isFinite(effectiveContextTokens) || effectiveContextTokens <= 0) return m;
            const ceiling=roleCeiling(m),minCtx=Math.min(8000,ceiling);
            const clamped = Math.round(Math.max(minCtx, Math.min(ceiling, effectiveContextTokens)));
            return { ...m, effectiveContextTokens: clamped };
          }),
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
        if (get().backendReconnecting) {
          set(s => ({ memoryErrors: { ...s.memoryErrors, [taskId]: reconnectNotice } }));
          return { ok: false, error: reconnectNotice };
        }
        if (get().backendConnected) {
          const target = get().tasks.find((t) => t.id === taskId);
          const result = await apiClearTaskMemories(taskId, roleKey);
          const current = get().tasks.find(t => t.id === taskId);
          if (!current || current.workspacePath !== target?.workspacePath ||
              ('task' in result && isStaleTask(current, result.task))) return { ok: false };
          if ('error' in result) {
            set((state) => ({
              memoryErrors: { ...state.memoryErrors, [taskId]: result.error },
            }));
            return { ok: false, error: result.error };
          }
          set((state) => {
            const nextErrors = { ...state.memoryErrors };
            delete nextErrors[taskId];
            return {
              memoryErrors: nextErrors,
              tasks: state.tasks.map((t) =>
                t.id !== taskId
                  ? t
                  : t === target
                    ? result.task
                    : { ...t, roleMemories: result.task.roleMemories },
              ),
            };
          });
          return { ok: true };
        }
        set((state) => {
          const nextErrors = { ...state.memoryErrors };
          delete nextErrors[taskId];
          return {
            memoryErrors: nextErrors,
            tasks: state.tasks.map((t) => {
              if (t.id !== taskId) return t;
              if (!roleKey) return { ...t, roleMemories: {} };
              const nextMem = { ...(t.roleMemories ?? {}) };
              delete nextMem[roleKey];
              return { ...t, roleMemories: nextMem };
            }),
          };
        });
        return { ok: true };
      },

      setActiveTaskId: (taskId) => set(state => {
        const task = state.tasks.find(t => t.id === taskId && !t.archived);
        return task ? selectMode(state, task.mode, task) : state;
      }),

      editTaskHistory: async (taskId, edit) => {
        if (get().backendReconnecting) return reconnectNotice;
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
        // Only a standalone preview can create in-memory sessions. Reconnecting
        // replaces the task list with the daemon's authoritative snapshot.
        if (state.backendReconnecting) return { ok: false, error: reconnectNotice };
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
        // Catalog order cannot authorize a replacement for an unavailable coordinator.
        const headModel = models.find(m => m.id === state.rigSlots.head.modelId);
        const headModelId = headModel?.id ?? '';
        const execModel =
          models.find((m) => m.id === state.rigSlots.right_arm.modelId) ??
          headModel;
        const reviewModel =
          models.find((m) => m.id === state.rigSlots.torso.modelId) ??
          headModel;
        const verifyModel =
          models.find((m) => m.id === state.rigSlots.legs.modelId) ??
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
                      seq: nextLedgerSeq(t.ledger),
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
          if (state.executionChannel || !task || state.sends[taskId]?.pending) return state;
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
        if (!task || task.runtime?.recovery) return;
        const key = draftKey(task);
        const draft = content === undefined ? snap.drafts[key] : undefined;
        const trimmed = typeof content === 'object' ? content : (content ?? draft?.text ?? '').trim();
        if (typeof trimmed === "object" && "optionId" in trimmed && trimmed.optionId === "custom" && !trimmed.customAnswer?.trim()) return;
        if (!trimmed || !snap.backendConnected || snap.sends[taskId]?.pending || snap.changingRun[taskId]) return;
        const retry = draft && submittedChanges.get(draft);
        if (task.running || retry) {
          if (!task.runtime || typeof trimmed !== 'string' || (!retry && task.runtime.publishedRevision)) return;
          const change = retry ?? { key:crypto.randomUUID(), runId:task.runtime.runId,
            version:task.runtime.requirementVersion, content:trimmed };
          if (draft) submittedChanges.set(draft,change);
          set({sends:{...snap.sends,[taskId]:{pending:true}}});
          const error = await apiSteerTask(taskId,change);
          set(state=>({
            sends:{...state.sends,[taskId]:error ? {pending:false,error} : {pending:false,queued:change.version+1}},
            ...(!error && draft && state.drafts[key] === draft ? {drafts:{...state.drafts,[key]:undefined}} : {}),
          }));
          return;
        }
        const coordinatorModelId = coordinatorForTask(snap, task);
        if (!coordinatorModelId || !availableModels(snap).some(m => m.id === coordinatorModelId)) return;
        set({ sends: { ...snap.sends, [taskId]: { pending: true } } });
        await catalogWrites;
        const latest = get();
        let configuration: string | undefined;
        const error = await syncStateToBackend({
          mode: latest.mode,
          activePermissionTier: latest.activePermissionTier,
          rigSlots: latest.rigSlots,
          policyRules: latest.policyRules,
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
            task?.stream.find(i=>i.id===itemId)?.permission?.decision !== 'pending') return { ok: false };
        const setRequest = (value?: { pending:boolean; error?:string }) => set(s=>({
          permissionRequests: { ...s.permissionRequests, [key]:value },
        }));
        if (!state.backendConnected) {
          setRequest({pending:false,error:'未连接本地引擎，恢复连接后请核对权限状态'});
          return { ok: false };
        }
        setRequest({pending:true});
        const reply = await apiResolvePermission(taskId,itemId,decision,decision === "rejected" ? "once" : scope);
        const updated = ("task" in reply ? reply.task : undefined) ?? await runtimeTask(taskId).catch(()=>undefined);
        if (updated) get().acceptServerTask(updated);
        const latest = get().tasks.find(t=>t.id===taskId)?.stream.find(i=>i.id===itemId)?.permission;
        setRequest(latest?.decision==='pending'
          ? {pending:false,error:'error' in reply ? '未确认权限决定，' + reply.error : '未确认权限决定，请核对当前状态后重试'}
          : undefined);
        return { ok: latest?.decision === decision };
      },

      mergeVerdictPatch: async (taskId, itemId) => {
        const key = taskId + '/' + itemId;
        const current = get();
        if (!current.backendConnected) {
          const error = '本地引擎未连接，无法写入改动。';
          set((state) => ({
            mergeRequests: { ...state.mergeRequests, [key]: { pending: false, error } },
          }));
          return { ok: false, error };
        }
        if (current.mergeRequests[key]?.pending) {
          return { ok: false, error: '正在写入中，请稍候。' };
        }
        const target = current.tasks.find((t) => t.id === taskId);
        set((state) => ({
          mergeRequests: { ...state.mergeRequests, [key]: { pending: true } },
        }));
        const result = await apiMergePatch(taskId, itemId);
        if ('error' in result) {
          set((state) => ({
            mergeRequests: { ...state.mergeRequests, [key]: { pending: false, error: result.error } },
          }));
          return { ok: false, error: result.error };
        }
        const mergedItem = result.task.stream.find((item) => item.id === itemId);
        set((state) => {
          const nextRequests = { ...state.mergeRequests };
          delete nextRequests[key];
          return {
            mergeRequests: nextRequests,
            tasks: state.tasks.map((t) => {
              if (t.id !== taskId || t.workspacePath !== target?.workspacePath || isStaleTask(t, result.task)) return t;
              if (t === target) return result.task;
              if (!mergedItem) return t;
              return {
                ...t,
                stream: t.stream.map((item) => (item.id === itemId ? mergedItem : item)),
              };
            }),
          };
        });
        return { ok: true };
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
                  seq: nextLedgerSeq(t.ledger),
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
        if (get().backendReconnecting) {
          set({ scoreResetState: { pending: false, error: reconnectNotice } });
          return { ok: false, error: reconnectNotice };
        }
        if (get().backendConnected) {
          if (get().scoreResetState.pending) {
            return { ok: false, error: '正在重置评分，请稍候。' };
          }
          set({ scoreResetState: { pending: true } });
          const result = await apiResetModelScores(modelId);
          if ('error' in result) {
            set({ scoreResetState: { pending: false, error: result.error } });
            return { ok: false, error: result.error };
          }
          set({ modelScores: result.modelScores, scoreResetState: { pending: false } });
          return { ok: true };
        }
        set((state) => ({
          scoreResetState: { pending: false },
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
        return { ok: true };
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
          activePermissionTier: sanitizePermissionTier(saved.activePermissionTier),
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

function buildSyncPayload(s: AppState): Record<string, unknown> {
  return {
    mode: s.mode,
    activePermissionTier: s.activePermissionTier,
    activePresetId: s.activePresetId,
    activeTaskId: s.activeTaskId,
    rigSlots: s.rigSlots,
    policyRules: s.policyRules,
  };
}

function flushPendingSync(keepalive = false) {
  if (!syncTimer) return;
  clearTimeout(syncTimer);
  syncTimer = null;
  const s = useAppStore.getState();
  if (!s.backendConnected) return;
  void queueStateSync(buildSyncPayload(s), { keepalive });
}

if (typeof window !== 'undefined') {
  const onBeforeUnload = () => {
    flushPendingSync(true);
    cancelBootstrap();
    activeEventSource?.close();
    activeEventSource = null;
  };
  const onOnline = () => {
    if (!useAppStore.getState().backendConnected) {
      void useAppStore.getState().hydrateFromBackend();
    }
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('online', onOnline);
  import.meta.hot?.dispose(() => {
    cancelBootstrap();
    window.removeEventListener('beforeunload', onBeforeUnload);
    window.removeEventListener('online', onOnline);
    activeEventSource?.close();
    activeEventSource = null;
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
  });
} else {
  import.meta.hot?.dispose(() => {
    activeEventSource?.close();
    activeEventSource = null;
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
  });
}

useAppStore.subscribe((state, prev) => {
  if (!state.backendConnected) {
    if (syncTimer) {
      clearTimeout(syncTimer);
      syncTimer = null;
    }
    return;
  }
  if (remoteMutationDepth > 0 || !prev.backendConnected) return;
  const securityChanged =
    state.activePermissionTier !== prev.activePermissionTier ||
    state.policyRules !== prev.policyRules;
  const changed =
    securityChanged ||
    state.mode !== prev.mode ||
    state.activePresetId !== prev.activePresetId ||
    state.rigSlots !== prev.rigSlots;
  if (!changed) return;

  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  if (securityChanged) {
    void queueStateSync(buildSyncPayload(state));
    return;
  }
  syncTimer = setTimeout(() => {
    syncTimer = null;
    const s = useAppStore.getState();
    if (!s.backendConnected) return;
    void queueStateSync(buildSyncPayload(s));
  }, 250);
});

export function useAvailableModels() {
  const models = useAppStore(s => s.models);
  const providers = useAppStore(s => s.providers);
  const channel = useAppStore(s=>s.executionChannel);
  return useMemo(() => availableModels({ models, providers }).filter(m=>!channel||
    channel==='hy4-free'&&m.id===FREE_RIG.assignments.head.modelId), [models, providers, channel]);
}
