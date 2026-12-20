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

export interface WorkNode {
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

export interface RunBoard {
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
