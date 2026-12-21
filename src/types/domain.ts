import type { DecisionContract, VerificationCheck } from './verification';
import type { EvidenceBinding, ExecutionPreferences, Intent, RunBoard } from './runtime';

export type WorkMode = 'frankenstein' | 'shangyang';
export type TaskControlAction = 'pause' | 'resume' | 'abort';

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

export type ActionSkillId =
  | 'task_decomposition'
  | 'greenfield_codegen'
  | 'surgical_edit'
  | 'visual_webgl_ui'
  | 'cli_test_verification'
  | 'blind_code_review'
  | 'visual_critique'
  | 'research_synthesis';

export interface ActionSkillScore {
  skillId: ActionSkillId;
  score: number;
  sampleCount: number;
  effectiveWeight: number;
  avgToolSuccess: number;
  avgLatencyMs: number;
  avgTokens?: number;
  avgCostCny: number;
  lastObjectiveScore?: number;
  lastLlmReviewScore?: number | null;
  lastReason?: string;
  updatedAt: string;
}

export interface ModelSkillSummary {
  modelId: string;
  modelName: string;
  providerName: string;
  characterId: string | null;
  overallScore: number;
  totalSamples: number;
  avgToolSuccess: number;
  skills: Partial<Record<ActionSkillId, ActionSkillScore>>;
  topSkills: {
    skillId: ActionSkillId;
    label: string;
    score: number;
    sampleCount: number;
  }[];
}

export interface TaskSlotAssignment {
  slotId: AnatomicalSlotId;
  modelId: string;
  reason: string;
  matchedSkills?: ActionSkillId[];
  matchScore?: number;
  source: 'user' | 'coordinator' | 'auto_cold_start' | 'rework_escalation';
  updatedAtTurn: number;
}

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

// CNY per million tokens. Only an explicit zero denotes a free rate.
export interface ModelPrices {
  inputPricePer1M: number | null;
  cachedInputPricePer1M: number | null;
  outputPricePer1M: number | null;
}

export interface ModelConfig extends ModelPrices {
  version?: string;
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
  /** Active route window when it is smaller than the advertised maximum. */
  defaultContextTokens?: number;
  /** Per-response ceiling reported by the provider, separate from the total context. */
  maxOutputTokens?: number;
  maxConcurrency: number;
  priceSource?: 'manual' | 'catalog';
  benchTokPerSec: number;
  benchLatencyMs: number;
  tierLabel: string;
}

export interface ProviderConfig {
  id: string;
  name: string;
  gateway?: 'workbuddy';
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

export type TaskDecision =
  | { itemId: string; optionId: string; customAnswer?: string }
  | { itemId: string; planId: string };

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

export interface TaskSummary {
  preservedRequirements: string[];
  preservedDecisions: string[];
  pendingItems: string[];
}

// Older records include unmeasured compression metadata. Only the summary is useful.
export interface CompressionSnapshotPayload extends TaskSummary {
  id: string;
  eventRange: string;
  beforeTokens: number;
  afterTokens: number;
  compressionModel: string;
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
  matchedSkills?: ActionSkillId[];
  matchScore?: number;
  scope?: 'task' | 'global';
}

export interface PatchCardPayload {
  worktree: string;
  branch: string;
  files: { path: string; additions: number; deletions: number }[];
  summary: string;
}

export type DeliveryMode = 'fast' | 'standard' | 'cooperate' | 'compete';

export interface CompetitionMeasurement {
  id: string;
  label: string;
  direction: 'max' | 'min';
  samples: number;
  value: number;
  feedback: string;
}

export interface PackageReceipt {
  version:1;
  source:string;
  tree:string;
  patch:string;
  count:number;
  bytes:number;
  scope:'project'|'selected';
  environment:string;
  observations:string[];
  install?:string;
}
export interface Evidence extends Partial<EvidenceBinding> {
  package?:PackageReceipt;
  install?:string;
  /** Comparison to a protected input. Never qualifies an edit or test. */
  inputSnapshot?: true;
  /** Issued by the registered verifier and covered by the command evidence digest. */
  measurement?: CompetitionMeasurement;
  digest?: string;
  truncated?: boolean;
  jsonAttempted?: boolean;
  observation?: import('./verification').Observation;
  checkIds?: string[];
  target?: string;
  entry?: string;
  operation?: 'create' | 'modify';
  command?: string;
  expectedExitCode?: number;
  probe?: import('./verification').ProbeSpec;
  page?: Extract<VerificationCheck, { entry: string }>;
  rule?: 'noCommands';
  id: string;
  kind: 'diff' | 'command' | 'browser' | 'document' | 'workflow' | 'history' | 'assertion';
  recipe?: string;
  validator?: import('./verification').ProbeSpec['kind'];
  criterion?: string;
  label: string;
  log: string;
  ok: boolean;
  screenshot?: string;
  reviewPreview?: true;
  /** Intermediate frames from the same isolated input path, in capture order. */
  moments?: { step: number; screenshot: string; reviewPreview?: true; image?: { width:number; height:number } }[];
  replay?: boolean;
  frameRatio?: number;
  historyOf?: { revision: string; candidate: string; failedCommands: string[] };
  blocked?: boolean;
  blockedBy?: 'permission' | 'environment';
  exitCode?: number;
  durationMs?: number;
}

export interface AcceptanceCheck extends Partial<EvidenceBinding> {
  id: string;
  text: string;
  met: boolean;
  status?: 'passed' | 'failed' | 'unverified' | 'blocked' | 'notApplicable';
  requires?: Evidence['kind'] | 'replay';
  checks?: VerificationCheck[];
  readings?: number[];
  checkResults?: { id: string; reason?: string; status: NonNullable<AcceptanceCheck['status']>; evidence: string[]; anyOf?: string }[];
  evidence?: string[];
  reason?: string;
}

export interface CandidateReport {
  failureCause?: import('./runtime').FailureCause;
  retryable?: boolean;
  lane?: 'main' | 'secondary' | 'fusion';
  reviewTokens?: number;
  reviewCostCny?: number | null;
  eliminatedBy?: string;
  requirementVersion?: number;
  workspaceRevision?: string;
  verifiedAt?: string;
  costCny?: number | null;
  durationMs?: number;
  tokens?: number;
  authors?: string[];
  authorIds?: string[];
  files?: DiffFileEvidence[];
  kind?: 'original' | 'repair' | 'fusion' | 'integrated';
  parents?: string[];
  confidence?: number;
  reviewer?: string;
  reviewAccepted?: boolean;
  visualReview?: boolean;
  reviewDurationMs?: number;
  deferred?: boolean;
  quality?: Partial<Record<'correctness' | 'stability' | 'performance' | 'maintenance' | 'usability', number>>;
  id: string;
  wave: number;
  passed: boolean;
  checks: AcceptanceCheck[];
  blockers: string[];
  evidence: Evidence[];
  score: number;
}

export interface CompetitionRound {
  wave: number;
  kind: 'restart' | 'challenger';
  models: Partial<Record<'main'|'secondary', string>>;
  incumbent?: string;
  reason: string;
}

export interface Delivery {
  executionPath?: import('./runtime').RunBoard['executionPath'];
  rounds?: CompetitionRound[];
  mode: DeliveryMode;
  tier: PermissionTierId;
  maxWaves: number;
  strategy?: import('./runtime').CompetitionStrategy;
  fusion?: boolean;
  candidates: CandidateReport[];
  selected?: string;
  /** A selected draft can be inspected or resumed without changing the project. */
  published?: boolean;
  stop?: string;
}

export interface VerdictCardPayload {
  delivery?: Delivery;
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
  | 'task_summary'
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
  requestIssues?: string[];
  interview?: {
    question: string;
    options: InterviewOption[];
    answeredOptionId?: string;
    customAnswer?: string;
  };
  plans?: PlanCandidate[];
  summary?: TaskSummary;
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
  // Reservation for reconstructing a node quota. Never a provider charge.
  reservedCostCny?: number;
  candidateId?: string;
  slotId?: AnatomicalSlotId;
  latencyMs?: number;
  responseModels?: string[];
  outcomeUnknown?: boolean;
  identityUnconfirmed?: boolean;
  providerId?: string;
  estimatedInput?: number;
  estimatedOutput?: boolean;
  inputTokens?: number;
  /** Provider-reported parts of inputTokens. Omitted when not reported. */
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  outputTokens?: number;
  modelId?: string;
  runId?: string;
  operation?: string;
  modelVersion?: string;
  seq: number;
  time: string;
  actor: string;
  model: string;
  type: 'state' | 'tool' | 'policy' | 'context' | 'config' | 'verdict' | 'usage';
  detail: string;
  tokens: number;
  costCny: number | null;
  excluded?: string[];
  free?: boolean;
}

export interface TaskBrief {
  goal: string;
  scope: string;
  acceptanceCriteria: AcceptanceCheck[];
  confirmedDecisions: { kind?: 'plan' | 'confirmation' | 'clarification'; id: string; text: string; source: string; time: string }[];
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
  workflowVersion?: 2;
  alignment?: Partial<DecisionContract> & { request: string; itemId: string; confirmed: boolean; workspace: string;
    intent?: Intent; version?: number; digest?: string; workspaceRevision?: string };
  runtime?: RunBoard;
  preferences?: ExecutionPreferences;
  optionsVersion?: number;
  projectStartSeq?: number;
  delivery?: Delivery;
  coordinatorModelId: string;
  pendingCoordinatorModelId: string | null;
  slotAssignments?: Partial<Record<AnatomicalSlotId, TaskSlotAssignment>>;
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
