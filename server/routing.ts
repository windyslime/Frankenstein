import { ANATOMICAL_SLOTS } from '../src/data/anatomicalSlots';
import type {
    ActionSkillId,
    ActionSkillScore, AnatomicalSlotId,
    CustomSpawnedRole, ModelConfig, RigSlotAssignment, TaskDecision,
    TaskRecord
} from '../src/types/domain';
import {
    ACTION_SKILL_SHORT_LABELS, type ExecutedToolTelemetry, getCharacterSkillPrior, isActionSkillId, normalizeActionSkills, rankModelsForSlotOrSkills
} from './scoring';

export function nowTimeStr(): string {
  return new Date().toTimeString().slice(0, 8);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const id = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(id);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}

export const PLACEHOLDER_GOALS = new Set([
  '',
  '等待确认具体目标',
  '新任务',
  '测试',
  'test',
  'new task',
  'untitled',
]);

export interface SpawnRoleSpec {
  roleTitle: string;
  subtask: string;
  reason: string;
  modelId?: string;
  requiredSkills?: ActionSkillId[];
  capability?: 'executor' | 'verifier' | 'reviewer';
  systemPrompt?: string;
  executionPhase?: 'before_main' | 'after_main';
}

export interface CoordinatorPlan {
  nodes?: unknown;
  requiredSkills?: ActionSkillId[];
  message: string;
  adjustmentRequested: boolean;
  continueTask: boolean;
  assignments: {
    slotId: AnatomicalSlotId;
    modelId: string;
    reason: string;
    requiredSkills?: ActionSkillId[];
  }[];
  briefGoal?: string;
  acceptanceCriteria?: string[];
  needsClarification?: boolean;
  interview?: { question: string; options: string[] };
  delegatePlanning?: boolean;
  executionBrief?: string;
  parallelSubtask?: string;
  verificationCommands?: string[];
  probes?: import('./probes').Probe[];
  executionMode?: string;
  spawnRoles?: SpawnRoleSpec[];
}

export interface ReviewVerdict {
  passed: boolean;
  blockers: string[];
  suggestions: string[];
  cleanText: string;
  formatValid?: boolean;
  rubricScore?: number;
  selected?: 'A' | 'B';
}

export interface QueuedDynamicRoleExecution {
  customRole: CustomSpawnedRole;
  subtask: string;
  executionPhase: 'before_main' | 'after_main';
  requiredSkills?: ActionSkillId[];
}

export interface RoleTurnTelemetry {
  slotId: AnatomicalSlotId;
  roleKey: string;
  roleTitle: string;
  roleKind: 'coordinator' | 'planner' | 'executor' | 'verifier' | 'reviewer' | 'supervisor';
  model: ModelConfig;
  usedRealApi: boolean;
  toolCalls: ExecutedToolTelemetry[];
  reasoningOnlyNudges: number;
  repeatErrorLoops: number;
  touchedFiles: string[];
  tokens: number;
  latencyMs: number;
  costCny: number;
  isRework?: boolean;
  explicitSkills?: ActionSkillId[];
  summaryText: string;
  reviewerPassed?: boolean;
  reviewerFormatValid?: boolean;
  caughtBlockers?: boolean;
  verifierRanCheck?: boolean;
  verifierConsistent?: boolean;
  anyBlocked?: boolean;
}

export const clarificationBoundary = '\n用户补充（以最新说明为准）\n';

export function filterModelsByProviderConstraint(models: ModelConfig[], providerId?: string): ModelConfig[] {
  return providerId === undefined ? models : models.filter(m => m.providerId === providerId);
}

export function filterExecutorPool(models: ModelConfig[], excludedIds: readonly string[] = []): ModelConfig[] {
  const excluded = new Set(excludedIds);
  return models.filter(m => !excluded.has(m.id));
}

export function rankModelsForPrompt(
  models: ModelConfig[],
  rawScores: Record<string, Partial<Record<ActionSkillId, ActionSkillScore>>> = {},
  requiredSkills: ActionSkillId[] = ['greenfield_codegen', 'task_decomposition'],
): ModelConfig[] {
  return rankModelsForSlotOrSkills({
    pool: models,
    rawScores,
    requiredSkills,
  }).map((entry) => entry.model);
}

export function resolveModelFromPool(
  ref: string | undefined,
  pool: ModelConfig[],
): ModelConfig | null {
  return pool.find(m => m.id === ref) ?? null;
}

export function pickBestModelForCapability(
  capability: 'executor' | 'verifier' | 'reviewer' | 'supervisor',
  pool: ModelConfig[],
  fallback: ModelConfig,
  rawScores: Record<string, Partial<Record<ActionSkillId, ActionSkillScore>>> = {},
  options?: {
    requiredSkills?: ActionSkillId[];
    slotId?: AnatomicalSlotId;
    primaryExecutorModel?: ModelConfig | null;
    enableExploration?: boolean;
  },
): { model: ModelConfig; matchScore: number; matchedSkills: ActionSkillId[]; reason: string } {
  const defaultSkills: ActionSkillId[] =
    capability === 'supervisor'
      ? ['visual_critique']
      : capability === 'reviewer'
        ? ['blind_code_review']
        : capability === 'verifier'
          ? ['cli_test_verification']
          : ['greenfield_codegen'];
  const skills =
    options?.requiredSkills && options.requiredSkills.length > 0
      ? options.requiredSkills
      : defaultSkills;
  const slotId =
    options?.slotId ??
    (capability === 'supervisor'
      ? 'eyes'
      : capability === 'reviewer'
        ? 'torso'
        : capability === 'verifier'
          ? 'legs'
          : 'right_arm');
  const ranked = rankModelsForSlotOrSkills({
    pool,
    rawScores,
    requiredSkills: skills,
    slotId,
    primaryExecutorModel: options?.primaryExecutorModel,
    enableExploration: options?.enableExploration,
  });
  if (ranked.length === 0) {
    return {
      model: fallback,
      matchScore: getCharacterSkillPrior(fallback, skills[0]),
      matchedSkills: skills,
      reason: `${ACTION_SKILL_SHORT_LABELS[skills[0]]} 兜底选择`,
    };
  }
  return {
    model: ranked[0].model,
    matchScore: ranked[0].matchScore,
    matchedSkills: ranked[0].matchedSkills,
    reason: ranked[0].reason,
  };
}

export function parseCoordinatorPlan(text: string): CoordinatorPlan | null {
  const validSkills = (skills: unknown) =>
    skills === undefined || (Array.isArray(skills) && skills.every(isActionSkillId));
  const tryParse = (candidate: string): CoordinatorPlan | null => {
    try {
      const value = JSON.parse(candidate) as CoordinatorPlan;
      if (
        !value ||
        typeof value.message !== 'string' ||
        typeof value.adjustmentRequested !== 'boolean' ||
        typeof value.continueTask !== 'boolean' ||
        !Array.isArray(value.assignments) ||
        !validSkills(value.requiredSkills)
      ) {
        return null;
      }
      // Some models put execution-node objects (id/owner/files/contract) under
      // "assignments" when the plan's output example is not read carefully.
      // Treat that as nodes only when every entry has node shape and no slots
      // are actually assigned; explicit slot assignments remain strict.
      let rawAssignments: unknown[] = value.assignments;
      let rawNodes = value.nodes;
      const nodeShaped = rawAssignments.length > 0 && rawAssignments.every((entry) => {
        const item = entry as Record<string, unknown> | null;
        return !!item && typeof item === 'object' && !('slotId' in item) &&
          typeof item.owner === 'string' && Array.isArray(item.files);
      });
      if (nodeShaped && (rawNodes === undefined || (Array.isArray(rawNodes) && rawNodes.length === 0))) {
        rawNodes = rawAssignments;
        rawAssignments = [];
      }
      const seenSlots = new Set<string>();
      const normalizedAssignments: CoordinatorPlan['assignments'] = [];
      for (const assignment of rawAssignments as CoordinatorPlan['assignments']) {
        if (
          !assignment ||
          !ANATOMICAL_SLOTS.some((slot) => slot.id === assignment.slotId) ||
          typeof assignment.modelId !== 'string' ||
          !validSkills(assignment.requiredSkills)
        ) {
          return null;
        }
        if (seenSlots.has(assignment.slotId)) continue;
        seenSlots.add(assignment.slotId);
        const roleFallback = (assignment as unknown as { role?: unknown }).role;
        const reason =
          typeof assignment.reason === 'string' && assignment.reason.trim()
            ? assignment.reason
            : typeof roleFallback === 'string' && roleFallback.trim()
              ? roleFallback.trim()
              : '主控分配';
        normalizedAssignments.push({
          slotId: assignment.slotId,
          modelId: assignment.modelId,
          reason,
          requiredSkills: normalizeActionSkills(assignment.requiredSkills),
        });
      }
      return {
        ...value,
        requiredSkills: normalizeActionSkills(value.requiredSkills),
        nodes: rawNodes,
        assignments: normalizedAssignments,
      };
    } catch {
      return null;
    }
  };

  const trimmed = text.trim();
  const direct = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const directParsed = tryParse(direct);
  if (directParsed) return directParsed;

  const fencedMatch = trimmed.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/i);
  if (fencedMatch?.[1]) {
    const fencedParsed = tryParse(fencedMatch[1]);
    if (fencedParsed) return fencedParsed;
  }

  // Try extracting outermost {...} if model wrapped JSON with short intro/outro text
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliceParsed = tryParse(trimmed.slice(firstBrace, lastBrace + 1));
    if (sliceParsed) return sliceParsed;
  }

  return null;
}

export function resolveDecision(task: TaskRecord, decision: TaskDecision) {
  const item = task.stream.find(i => i.id === decision.itemId && i.seq >= (task.projectStartSeq ?? 0));
  if (!item) return;
  if ('planId' in decision) {
    const plan = item.plans?.find(p => p.id === decision.planId);
    if (!plan) return;
    return {
      content: `已选用方案「${plan.title}」，请开始执行。`,
      apply() {
        for (const candidate of item.plans!) candidate.selected = candidate.id === plan.id;
        task.brief.confirmedDecisions.push({
          kind: 'plan', id: `dec-plan-${Date.now()}`, time: nowTimeStr(), text: `选用方案：${plan.title}`, source: '方案选择 · 用户确认',
        });
      },
    };
  }
  const interview = item.interview;
  if (!interview) return;
  const answer = decision.optionId === 'custom' ? decision.customAnswer?.trim()
    : interview.options.find(o => o.id === decision.optionId)?.label;
  if (!answer) return;
  return {
    content: `已确认：${answer}。请按此继续执行。`,
    apply() {
      interview.answeredOptionId = decision.optionId;
      interview.customAnswer = decision.customAnswer;
      task.brief.confirmedDecisions.push({
        kind: decision.optionId === 'confirm' && item.id === task.alignment?.itemId ? 'confirmation' : 'clarification',
        id: `dec-${Date.now()}`, time: nowTimeStr(), text: answer, source: '意图访谈 · 用户确认',
      });
    },
  };
}

export function getFoundationalSpec(task: TaskRecord, previous?: import('../src/types/runtime').FrozenRequirement): string {
  const frozen = task.runtime?.requirement ?? previous;
  return frozen?.workspace === task.workspacePath ? frozen?.request ?? '' : '';
}

export function isSlotPinned(task: TaskRecord, slot: RigSlotAssignment): boolean {
  return slot.locked || task.slotAssignments?.[slot.slotId]?.source === 'user';
}

export function slotRoleKey(slotId: AnatomicalSlotId): string {
  return `slot:${slotId}`;
}

export function customRoleSlug(roleTitle: string): string {
  const base = roleTitle
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return `custom:${base || Date.now()}`;
}

export interface PermissionResolution {
  decision: 'approved' | 'rejected';
  scope: 'once' | 'task' | 'whitelist';
}

export function summarizeSpecForGoal(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const heading = lines.find((l) => /^#{1,3}\s+/.test(l))?.replace(/^#{1,3}\s+/, '');
  const firstBody = lines.find((l) => !/^#{1,3}\s+/.test(l));
  if (heading && firstBody && firstBody.length > 8) {
    return `${heading} — ${firstBody}`.slice(0, 220);
  }
  if (heading) return heading.slice(0, 220);
  return text.replace(/\s+/g, ' ').trim().slice(0, 220);
}
