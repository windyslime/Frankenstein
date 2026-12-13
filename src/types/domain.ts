export type WorkMode = 'frankenstein' | 'shangyang';

export type ThemeMode = 'dark' | 'light';

export type NavSection =
  | 'rig'
  | 'workbench'
  | 'providers'
  | 'permissions'
  | 'benchmarks';

export type AnatomicalSlotId =
  | 'head'
  | 'eyes'
  | 'throat'
  | 'chest'
  | 'right_arm'
  | 'left_arm'
  | 'torso'
  | 'legs';

export type PermissionTierId = 'review' | 'sandbox' | 'auto' | 'turbo';

export type TaskState =
  | '新建'
  | '问清需求'
  | '待规划'
  | '审方案'
  | '执行中'
  | '审代码'
  | '跑测试'
  | '等你拍板'
  | '已完成'
  | '已停止';

export type ProviderProtocol =
  | 'openai-compatible'
  | 'anthropic-messages'
  | 'responses-api'
  | 'local-cli';

export type CacheStrategy = 'explicit' | 'implicit' | 'stateless';

export interface ProviderCacheProfile {
  verifiedDate: string;
  sessionContinuity: string;
  responseIdTtl: string;
  cacheType: CacheStrategy;
  cacheTtl: string;
  notes: string;
}

export interface ModelConfig {
  id: string;
  providerId: string;
  providerName: string;
  name: string;
  modelId: string;
  accentColor: string;
  capabilities: {
    toolCalls: boolean;
    streaming: boolean;
    reasoning: boolean;
    promptCache: boolean;
    localCli: boolean;
    vision?: boolean;
  };
  maxContextTokens: number;
  effectiveContextTokens: number;
  maxConcurrency: number;
  inputPricePer1M: number; // CNY / 1M tokens
  cachedInputPricePer1M: number;
  outputPricePer1M: number;
  benchTokPerSec: number;
  benchLatencyMs: number;
  tierLabel: string;
}

export interface ProviderConfig {
  id: string;
  name: string;
  /** Runtime only. The daemon supplies this for locally restricted gateways. */
  allowedModelIds?: readonly string[];
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKeyRef: string;
  accentColor: string;
  status: 'connected' | 'untested' | 'error';
  lastLatencyMs?: number;
  hasSecret?: boolean;
  secretPreview?: string;
  lastError?: string | null;
  cacheProfile: ProviderCacheProfile;
}

export interface AnatomicalSlotMeta {
  id: AnatomicalSlotId;
  anatomyLabel: string;
  roleTitle: string;
  shangyangRoleTitle?: string;
  side: 'left' | 'right';
  typicalInput: string;
  typicalOutput: string;
  defaultConcurrency: number;
}

export interface RigSlotAssignment {
  slotId: AnatomicalSlotId;
  modelId: string | null;
  backupModelId: string | null;
  locked: boolean;
  runtimeStatus: 'standby' | 'running' | 'reviewing' | 'idle';
  liveTokPerSec: number;
  liveLatencyMs: number;
  usedContextTokens: number;
}

export interface RigPreset {
  id: string;
  name: string;
  mode: WorkMode;
  assignments: Record<AnatomicalSlotId, { modelId: string; backupModelId: string | null; locked: boolean }>;
}

export interface InterviewOption {
  id: string;
  label: string;
}

export interface PlanCandidate {
  id: string;
  authorModel: string;
  title: string;
  worktree: string;
  filesCount: number;
  riskLevel: '低' | '中' | '高';
  estimatedDuration: string;
  summary: string;
  selected?: boolean;
}

export interface PermissionRequestPayload {
  id: string;
  roleTitle: string;
  modelName: string;
  commandOrResource: string;
  matchedRule: string;
  expectedSideEffect: string;
  scope: 'once' | 'task' | 'whitelist';
  decision: 'pending' | 'approved' | 'rejected';
}

export interface CompressionSnapshotPayload {
  id: string;
  eventRange: string;
  beforeTokens: number;
  afterTokens: number;
  compressionModel: string;
  preservedRequirements: string[];
  preservedDecisions: string[];
  pendingItems: string[];
  sourceRefs: string[];
}

export interface ModelSwitchPayload {
  kind: 'pending' | 'applied';
  oldModelName: string;
  newModelName: string;
  effectiveTurn: number;
  timestamp: string;
}

export interface DynamicRoleSpawnPayload {
  requestedBy: string;
  approvedBy: string;
  newRoleTitle: string;
  assignedModelName: string;
  reason: string;
  previousModelName?: string;
}

export interface PatchCardPayload {
  worktree: string;
  branch: string;
  files: { path: string; additions: number; deletions: number }[];
  summary: string;
}

export interface VerdictCardPayload {
  reviewFindings: { blockers: number; suggestions: number };
  verificationCommand: string;
  exitCode: number;
  passedCases: number;
  totalCases: number;
  recommendation: string;
  merged: boolean;
}

export type StreamItemKind =
  | 'user'
  | 'agent'
  | 'interview'
  | 'plans'
  | 'compression'
  | 'model_switch'
  | 'role_spawn'
  | 'patch'
  | 'permission'
  | 'verdict';

export interface AgentToolCallItem {
  id: string;
  label: string;
  detail: string;
  status: 'running' | 'done' | 'blocked' | 'error';
  durationMs?: number;
}

export interface StreamItem {
  id: string;
  seq: number;
  kind: StreamItemKind;
  timestamp: string;
  slotId?: AnatomicalSlotId;
  roleTitle?: string;
  modelName?: string;
  tokens?: number;
  latencyMs?: number;
  content?: string;
  streaming?: boolean;
  reasoningText?: string;
  executionSource?: 'cloud-api' | 'local-cli' | 'local-engine';
  toolCalls?: AgentToolCallItem[];
  interview?: {
    question: string;
    options: InterviewOption[];
    answeredOptionId?: string;
    customAnswer?: string;
  };
  plans?: PlanCandidate[];
  compression?: CompressionSnapshotPayload;
  modelSwitch?: ModelSwitchPayload;
  roleSpawn?: DynamicRoleSpawnPayload;
  patch?: PatchCardPayload;
  permission?: PermissionRequestPayload;
  verdict?: VerdictCardPayload;
}

export interface RoleMemoryEntry {
  id: string;
  turn: number;
  timestamp: string;
  kind: 'decision' | 'artifact' | 'lesson' | 'review_finding' | 'todo';
  content: string;
}

export interface RoleMemoryBucket {
  roleKey: string;
  roleTitle: string;
  modelName: string;
  rollingSummary: string;
  entries: RoleMemoryEntry[];
  updatedAt: string;
}

export interface CustomSpawnedRole {
  id: string;
  roleTitle: string;
  modelId: string;
  modelName: string;
  capability: 'executor' | 'verifier' | 'reviewer';
  systemPrompt: string;
  reason: string;
  requestedBy: string;
  approvedBy: string;
  createdAtTurn: number;
}

export interface RoleContextProfile {
  roleId: string;
  slotId: AnatomicalSlotId;
  roleKey?: string;
  isCustomRole?: boolean;
  roleTitle: string;
  modelName: string;
  status: 'active' | 'standby' | 'reviewing';
  usedTokens: number;
  budgetTokens: number;
  isolatedReviewView: boolean;
  visibleFields: {
    taskBrief: boolean;
    projectTree: boolean;
    codeDiff: boolean;
    peerReasoning: boolean;
    terminalLogs: boolean;
  };
}

export interface DiffFileEvidence {
  path: string;
  additions: number;
  deletions: number;
  hunks: { type: 'ctx' | 'add' | 'del'; line: string }[];
}

export interface LedgerEvent {
  seq: number;
  time: string;
  actor: string;
  model: string;
  type: 'state' | 'tool' | 'policy' | 'context' | 'config' | 'verdict';
  detail: string;
  tokens: number;
  costCny: number;
}

export interface TaskBrief {
  goal: string;
  scope: string;
  acceptanceCriteria: { id: string; text: string; met: boolean }[];
  confirmedDecisions: { id: string; text: string; source: string; time: string }[];
  openQuestions: string[];
}

export interface WorkspaceInspection {
  path: string;
  label: string;
  isGitRepo: boolean;
  branch: string;
  worktreeCount: number;
  changedFilesCount: number;
  topFiles: string[];
  diffFiles: DiffFileEvidence[];
}

export type TaskHistoryEdit = { title: string } | { archived: boolean };

export interface TaskRecord {
  id: string;
  title: string;
  archived?: boolean;
  mode: WorkMode;
  state: TaskState;
  paused: boolean;
  running?: boolean;
  workspacePath?: string;
  workspaceLabel: string;
  branchOrCollection: string;
  worktreeCount: number;
  turnCount: number;
  spentCny: number;
  budgetCny: number;
  coordinatorModelId: string;
  pendingCoordinatorModelId: string | null;
  brief: TaskBrief;
  stream: StreamItem[];
  roleProfiles: RoleContextProfile[];
  customRoles?: CustomSpawnedRole[];
  roleMemories?: Record<string, RoleMemoryBucket>;
  diffFiles: DiffFileEvidence[];
  terminalOutput: {
    command: string;
    exitCode: number;
    durationMs: number;
    lines: string[];
  };
  deliverableMarkdown?: string;
  desktopTrace?: { time: string; target: string; action: string; status: 'ok' | 'paused' }[];
  ledger: LedgerEvent[];
}

export type ApprovalAction = 'allow' | 'ask' | 'deny';

export interface PolicyRuleItem {
  id: string;
  category: string;
  sensitive: boolean;
  action: ApprovalAction;
  patterns: string[];
}

export interface BenchmarkRow {
  id: string;
  strategy: string;
  passRatePct: number;
  firstPassPct: number;
  avgReworkRounds: number;
  reviewPrecisionPct: number;
  reviewRecallPct: number;
  policyApprovalPct: number;
  avgDurationSec: number;
  avgCostCny: number;
}
