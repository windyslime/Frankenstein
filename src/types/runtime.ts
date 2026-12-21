import type { AcceptanceCheck, AnatomicalSlotId, DeliveryMode, PermissionTierId } from './domain';

export type RunState = 'Created' | 'Understanding' | 'AwaitingConfirmation' | 'Planning' | 'Executing' |
  'Verifying' | 'Reviewing' | 'Reworking' | 'Replanning' | 'AwaitingPermission' | 'Paused' |
  'Recovering' | 'Completed' | 'PartiallyCompleted' | 'Failed' | 'Cancelled';

export type EventKind = 'TaskCreated' | 'RequirementConfirmed' | 'PlanGenerated' | 'AgentAssigned' |
  'ExecutionStarted' | 'ArtifactChanged' | 'VerificationFinished' | 'ReviewFinished' |
  'ReworkRequested' | 'CandidateSelected' | 'BudgetExceeded' | 'CheckpointCreated' |
  'TaskRecovered' | 'TaskCompleted' | 'StateChanged' | 'TaskInterrupted' | 'PermissionRequested' | 'PermissionResolved' |
  'RequirementInvalidated' | 'OperationReconciled' | 'PlanReviewed' | 'RouteChanged' | 'MemoryUsed' |
  'NodeChanged' | 'TaskFailed' | 'TaskCancelled' | 'TaskPartial' | 'BudgetExtended';

export interface RunEvent {
  id: string;
  taskId: string;
  runId: string;
  seq: number;
  requirementVersion: number;
  type: EventKind;
  state: RunState;
  at: string;
  detail: string;
  candidateId?: string;
}

export interface Intent {
  notes?: string[];
  what: string;
  why: string;
  how: string[];
  constraints: string[];
  preferences: string[];
}

export interface FrozenRequirement extends Partial<import('./verification').DecisionContract> {
  version: number;
  request: string;
  intent: Intent;
  acceptance: AcceptanceCheck[];
  workspace: string;
  workspaceRevision: string;
  confirmedAt: string;
  digest: string;
}

export interface RequirementChange {
  fromVersion: number;
  toVersion: number;
  material: boolean;
  requestChanged: boolean;
  goalChanged: boolean;
  whyChanged: boolean;
  workspaceRevisionChanged: boolean;
  addedCriteria: string[];
  removedCriteria: string[];
  changedCriteria: { text: string; before?: string; after?: string }[];
  addedConstraints: string[];
  removedConstraints: string[];
  addedMethods: string[];
  removedMethods: string[];
  addedPreferences: string[];
  removedPreferences: string[];
}

export interface RequirementVersionEntry {
  requirement: FrozenRequirement;
  integrityOk: boolean;
  changeFromPrevious: RequirementChange | null;
}

export interface RequirementHistory {
  currentVersion: number | null;
  versions: RequirementVersionEntry[];
}

export interface CriticalWorkflow {
  criterion:string;
  action:string;
  expected:string;
  risk:string;
  impact:string;
  experiment:string;
}

export interface WorkNode {
  focus?:CriticalWorkflow;
  id: string;
  input: string;
  output: string;
  owner: 'right_arm' | 'left_arm';
  dependencies: string[];
  files: string[];
  contract: string;
  acceptance: string[];
  budgetCny: number;
  timeoutMs: number;
  retries: number;
  status: 'pending' | 'running' | 'done' | 'failed' | 'invalidated';
  attempts: number;
  reusedFromWave?: number;
  error?: string;
  failureCause?: FailureCause;
}

export interface Checkpoint {
  id: string;
  requirementVersion: number;
  workspaceRevision: string;
  candidateId: string;
  createdAt: string;
  stage: 'executed' | 'verified' | 'reviewed' | 'published';
  wave: number;
  lane: string;
  digest: string;
}

export type FailureCause = 'requirement' | 'context' | 'planning' | 'implementation' | 'environment' |
  'tool' | 'model' | 'conflict' | 'permission' | 'budget' | 'unknown';

export interface StrategyOptions {
  strategy?: CompetitionStrategy;
  workers?: 1 | 2;
  maxWaves?: 1 | 2 | 3 | 4;
  contextItems?: number;
  recall?: 'normal' | 'preferences' | 'off';
  review?: 'adaptive' | 'always';
  preferred?: Partial<Record<'right_arm' | 'left_arm' | 'torso', string>>;
}

export type RoleRequestIsolation = 'shared' | 'blind' | 'history' | 'regression';

// A compact, prompt-free record of one real model request. Sources and tools
// are the ones offered to that call, never the model's reasoning or the raw
// prompt. Cached operation replays do not add a second entry.
export interface RoleRequestAudit {
  id: string;
  roleKey: string;
  slotId: AnatomicalSlotId;
  roleTitle: string;
  operation: string;
  modelId: string;
  modelName: string;
  sources: string[];
  tools: string[];
  candidateId?: string;
  isolation: RoleRequestIsolation;
  at: string;
  state: 'requested' | 'returned' | 'failed' | 'unknown';
  attempts: number;
  tokens: number;
  costCny: number | null;
}

export interface ProjectStrategy {
  version: string;
  settings: StrategyOptions;
  models: string[];
}

export interface SteeringInput {
  runId:string;
  version:number;
  key:string;
  content:string;
}
export interface ExecutorRecord {
  id:string;
  kind:'native'|'pi';
  version:string;
  operation:string;
  slot:AnatomicalSlotId;
  state:'ready'|'running'|'returned'|'interrupted';
  generation:number;
  requirement:number;
  provider?:string;
  model?:string;
  feedback?:number;
  requests:number;
  tools:number;
  files:string[];
  stop?:string;
}
export type Capability='messages'|'claims'|'facts'|'integration'|'competition'|'independentReview'|'memory'|'takeover';
export type PublicScope={request:string;base:string;command:string;targets:string[];fresh?:true};
export interface RunProfile {
  arm:'first'|'product'|'one'|'independent'|'single';
  scope?:PublicScope;
  disabled:readonly Capability[];
}
export interface RunBoard {
  profile?: RunProfile;
  sessions?:ExecutorRecord[];
  compactions?:{operation:string;step:number;archive:string;before:number;after:number;removed:number}[];
  steering?:{from:string;version:number;changes:SteeringInput[];reused:string[];reopened:string[];removed:string[];elapsedMs:number};
  superseded?:boolean;
  team?: import('./team').TeamSnapshot;
  channel?: {
    model: string;
    endpoint: string;
    /** Terminal tasks lose recovery controls but must retain outstanding bills. */
    unresolvedModel?: boolean;
    rateChangedAt?: number;
    freeUntil?: number;
    receipts: {verified?:boolean;observed:string;quotaModel?:string;originalCredit?:number;gatewayRequest?:number; checkedAt:number; responseCredit:0|null; rateCheckedAt:number; zeroSampleAt:number}[];
  };
  diagnostics?: import('./engineering').DiagnosticSet;
  defects?: import('./engineering').Defect[];
  trials?: import('./engineering').Trial[];
  refinements?: import('./engineering').Refinement[];
  /** Local command, single executor with checks, or the multi-role workflow. */
  executionPath?: 'solo' | 'team' | 'local';
  strategyProfile?: ProjectStrategy;
  runId: string;
  state: RunState;
  seq: number;
  requirementVersion: number;
  originalRequest: string;
  workspaceRevision: string;
  requirement?: FrozenRequirement;
  workspace: string;
  ownerPid?: number;
  ownerInstance?: string;
  ownerStart?: string;
  coordinatorId?: string;
  coordinatorSwitched?: boolean;
  basedOnVersion?: number;
  plannedSkills?: import('./domain').ActionSkillId[];
  providerId?: string;
  tokenShortfall?: number;
  costShortfall?: number;
  startedAt: string;
  updatedAt: string;
  resumeState?: RunState;
  permissionState?: RunState;
  recovery?: { reason: string; unresolved: string[]; previousState: RunState };
  nodes: WorkNode[];
  packageProtocol?:1;
  graphChanges?:{wave:number;reason:string;before:string;after:string;retired:string[];reopened:string[]}[];
  assignments: Partial<Record<AnatomicalSlotId, string>>;
  executionModels?: Partial<Record<AnatomicalSlotId, string>>;
  errors: { cause: FailureCause; message: string; action: string; retryable?: boolean }[];
  checkpoints: Checkpoint[];
  bestCandidateId?: string;
  usedMemories: string[];
  memoryRevision?: string;
  usedRecipes?: string[];
  sources: string[];
  // Absent on older runs; those keep the legacy role-profile display.
  roleRequests?: RoleRequestAudit[];
  mode?: DeliveryMode;
  tier?: PermissionTierId;
  policyOverride?: PermissionTierId;
  warnings: string[];
  publishedRevision?: string;
  recovering?: boolean;
  recoveryCount?: number;
  configuration?: string;
  authorizedBudget?: number;
}

export type CompetitionStrategy = 'sequential' | 'parallel' | 'elimination';
export interface ExecutionPreferences {
  providerId?: string;
  mode?: DeliveryMode | 'auto';
  strategy?: CompetitionStrategy;
  fusion?: boolean;
  tokenLimit?: number;
  timeoutMs?: number;
}

export interface EvidenceBinding {
  candidateId: string;
  requirementVersion: number;
  workspaceRevision: string;
  verifiedAt: string;
}
