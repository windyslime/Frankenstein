import { configuration } from './configuration';
import { ANATOMICAL_SLOTS } from '../src/data/anatomicalSlots';
import type {
    ActionSkillId, AnatomicalSlotId,
    CustomSpawnedRole, ModelConfig, RigSlotAssignment, TaskRecord,
    TaskSlotAssignment
} from '../src/types/domain';
import {
    getCharacterSkillPrior, inferTaskRequiredSkills, rankModelsForSlotOrSkills
} from './scoring';

import { nowTimeStr, resolveModelFromPool, pickBestModelForCapability, explicitlyAssigned, globalAssignment, isSlotPinned, customRoleSlug } from './routing';
import type { AgentRuntime } from './agentRuntime';

export function applySlotAssignmentList(this: AgentRuntime,
  task: TaskRecord,
  assignments: {
    slotId: AnatomicalSlotId;
    modelId: string;
    reason: string;
    requiredSkills?: ActionSkillId[];
  }[],
  coordinator: ModelConfig,
  originalSlots: Record<AnatomicalSlotId, RigSlotAssignment>,
  candidatePool: ModelConfig[],
  approvedByLabel: string,
  skipLockedSilently = false,
  options?: {
    persistGlobal?: boolean;
    source?: TaskSlotAssignment['source'];
    matchedSkillsBySlot?: Partial<
      Record<AnatomicalSlotId, { skills: ActionSkillId[]; score: number }>
    >;
  },
): { error: string | null; appliedCount: number; summaries: string[] } {
  if (assignments.length === 0) {
    return { error: null, appliedCount: 0, summaries: [] };
  }
  const userText = task.runtime?.requirement?.request ?? [...task.stream].reverse().find(item => item.kind === 'user')?.content ?? '';
  // The v2 workflow has a confirmed requirement and only persists a global
  // assignment after the user explicitly named that role and model. Legacy
  // replay callers have no requirement board and already gate persistGlobal.
  const v2 = task.workflowVersion === 2 && !!task.runtime?.requirement;
  const persistGlobal = options?.persistGlobal === true && (!v2 || assignments.every(a => {
    const m = resolveModelFromPool(a.modelId,candidatePool);
    return m && globalAssignment(userText,a.slotId,m);
  }));
  const requestSource = options?.source ?? (persistGlobal ? 'user' : 'coordinator');
  const slots = this.db.getRigSlots();
  const models = this.db.getModels();
  const rawScores = this.routingScores(task);
  const resolvedChanges: {
    slotId: AnatomicalSlotId;
    source: TaskSlotAssignment['source'];
    model: ModelConfig;
    reason: string;
    matchedSkills: ActionSkillId[];
    matchScore: number;
  }[] = [];

  for (const assignment of assignments) {
    const slot = slots[assignment.slotId];
    if (!slot) continue;
    const matched = resolveModelFromPool(assignment.modelId, candidatePool);
    const named = matched && explicitlyAssigned(userText, assignment.slotId, matched);
    const source = named ? 'user' : requestSource === 'user' ? 'coordinator' : requestSource;
    if (isSlotPinned(task, slot) && (skipLockedSilently || (!named && !slot.locked))) continue;
    if (slot.locked) {
      if (requestSource !== 'user') continue;
      return {
        error: '分工调整未应用，涉及已锁定角色。请先在分工页解锁对应角色。',
        appliedCount: 0,
        summaries: [],
      };
    }
    if (persistGlobal && slot.modelId !== originalSlots[assignment.slotId].modelId) {
      return {
        error: '分工配置在规划期间已更新，请重新发送调整要求。',
        appliedCount: 0,
        summaries: [],
      };
    }
    if (!matched) {
      return {
        error: '分工调整未应用，所选模型当前不可用。请检查模型与服务商配置。',
        appliedCount: 0,
        summaries: [],
      };
    }
    const currentEffectiveId =
      (!persistGlobal ? task.slotAssignments?.[assignment.slotId]?.modelId : undefined) ??
      slot.modelId;
    const precomputed = options?.matchedSkillsBySlot?.[assignment.slotId];
    const skills =
      precomputed?.skills ??
      (assignment.requiredSkills && assignment.requiredSkills.length > 0
        ? assignment.requiredSkills
        : inferTaskRequiredSkills(task.mode, task.brief.goal, assignment.slotId));
    const ranking = rankModelsForSlotOrSkills({
      pool: candidatePool, rawScores, requiredSkills: skills, slotId: assignment.slotId,
    });
    const target = ranking.find(c => c.model.id === matched.id);
    const current = ranking.find(c => c.model.id === currentEffectiveId);
    // Naming a concrete model must not bypass measured execution costs.
    if (source === 'coordinator' && assignment.slotId === 'right_arm' && target && current &&
        target.executionPenalty > current.executionPenalty && target.matchScore < current.matchScore) {
      return {
        error: `保留当前主执行 ${current.model.name}，候选 ${matched.name} 的耗时与用量更高且综合匹配分更低。`,
        appliedCount: 0, summaries: [],
      };
    }
    const matchScore = precomputed?.score ?? target?.matchScore ?? 0;

    const existing = task.slotAssignments?.[assignment.slotId];
    if (currentEffectiveId !== matched.id || (!persistGlobal && !existing) ||
        (source === 'user' && (existing?.source !== 'user' || existing.modelId !== matched.id))) {
      resolvedChanges.push({
        slotId: assignment.slotId,
        source,
        model: matched,
        reason: assignment.reason,
        matchedSkills: skills,
        matchScore,
      });
    }
  }

  if (resolvedChanges.length === 0) {
    return { error: null, appliedCount: 0, summaries: [] };
  }

  const updatedTask: TaskRecord = {
    ...task,
    stream: [...task.stream],
    ledger: [...task.ledger],
    slotAssignments: { ...(task.slotAssignments ?? {}) },
  };
  const timestamp = nowTimeStr();
  const summaries: string[] = [];

  for (const change of resolvedChanges) {
    const slot = ANATOMICAL_SLOTS.find((item) => item.id === change.slotId)!;
    const prevEffectiveId =
      updatedTask.slotAssignments?.[slot.id]?.modelId ?? slots[slot.id].modelId;
    const previousModelName =
      models.find((item) => item.id === prevEffectiveId)?.name ?? '未分配';
    const roleTitle =
      task.mode === 'shangyang' ? slot.shangyangRoleTitle ?? slot.roleTitle : slot.roleTitle;

    updatedTask.slotAssignments![slot.id] = {
      slotId: slot.id,
      modelId: change.model.id,
      reason: change.reason,
      matchedSkills: change.matchedSkills,
      matchScore: change.matchScore,
      source: change.source,
      updatedAtTurn: task.turnCount,
    };

    if (persistGlobal) {
      slots[slot.id] = {
        ...slots[slot.id],
        modelId: change.model.id,
        usedContextTokens: 0,
      };
      originalSlots[slot.id] = { ...slots[slot.id] };
    }

    updatedTask.roleProfiles = updatedTask.roleProfiles.map((profile) =>
      !profile.isCustomRole && profile.slotId === slot.id
        ? {
            ...profile,
            modelName: change.model.name,
            budgetTokens: change.model.effectiveContextTokens,
            usedTokens: 0,
          }
        : profile,
    );
    if (slot.id === 'head') updatedTask.coordinatorModelId = change.model.id;
    updatedTask.stream.push({
      id: `m-assignment-${task.id}-${task.turnCount}-${slot.id}-${Date.now()}`,
      seq: updatedTask.stream.length + 1,
      kind: 'role_spawn',
      timestamp,
      roleSpawn: {
        requestedBy: coordinator.name,
        approvedBy: approvedByLabel,
        newRoleTitle: roleTitle,
        assignedModelName: change.model.name,
        previousModelName,
        reason: change.reason,
        matchedSkills: change.matchedSkills,
        matchScore: change.matchScore,
        scope: persistGlobal ? 'global' : 'task',
      },
    });
    summaries.push(`${roleTitle}：${previousModelName} → ${change.model.name}`);
  }

  const event = {
    seq: task.ledger.length + 1,
    time: timestamp,
    actor: '主控',
    model: coordinator.name,
    type: 'config' as const,
    detail: `${persistGlobal ? '按用户要求调整分工' : '为当前会话动态选角'}。${summaries.join('；')}`,
    tokens: 0,
    costCny: 0,
  };
  updatedTask.ledger.push(event);
  if (persistGlobal) {
    if (v2) {
      const profile = updatedTask.runtime!.strategyProfile;
      if (updatedTask.runtime!.configuration !== configuration(this.db, task, undefined, profile))
        throw new Error('全局配置已经变化，未覆盖较新的设置');
      updatedTask.runtime!.configuration = configuration(this.db, updatedTask, slots, profile);
    }
    this.db.saveTaskAndRigSlots(updatedTask, slots, event);
  } else {
    this.db.saveTask(updatedTask);
    this.db.appendAuditEvent(task.id, event);
  }
  Object.assign(task, updatedTask);
  this.ensureRoleProfiles(task);
  if (persistGlobal) {
    this.broadcast('rig_telemetry', slots);
  }
  this.broadcast('task_updated', task);
  return { error: null, appliedCount: resolvedChanges.length, summaries };
}

export function registerCustomRole(this: AgentRuntime, params: {
  task: TaskRecord;
  roleTitle: string;
  modelId?: string;
  requiredSkills?: ActionSkillId[];
  capability: 'executor' | 'verifier' | 'reviewer';
  systemPrompt?: string;
  reason: string;
  requestedBy: string;
  approvedBy: string;
  candidatePool: ModelConfig[];
  fallbackModel: ModelConfig;
  primaryExecutorModel?: ModelConfig | null;
}): {
  customRole: CustomSpawnedRole;
  chosenModel: ModelConfig;
  reused: boolean;
  matchedSkills: ActionSkillId[];
  matchScore: number;
} {
  const {
    task,
    roleTitle,
    modelId,
    requiredSkills,
    capability,
    systemPrompt,
    reason,
    requestedBy,
    approvedBy,
    candidatePool,
    fallbackModel,
    primaryExecutorModel,
  } = params;

  const rawScores = this.routingScores(task);
  const mappedSlot: AnatomicalSlotId =
    capability === 'reviewer'
      ? 'torso'
      : capability === 'verifier'
        ? 'legs'
        : 'left_arm';
  const effectiveSkills =
    requiredSkills && requiredSkills.length > 0
      ? requiredSkills
      : inferTaskRequiredSkills(task.mode, `${roleTitle} ${reason}`, mappedSlot);

  const explicitModel =
    modelId && modelId.toLowerCase() !== 'auto'
      ? resolveModelFromPool(modelId, candidatePool)
      : null;
  const autoPick = pickBestModelForCapability(
    capability,
    candidatePool,
    fallbackModel,
    rawScores,
    {
      requiredSkills: effectiveSkills,
      slotId: mappedSlot,
      primaryExecutorModel,
      enableExploration: true,
    },
  );
  const chosenModel = explicitModel ?? autoPick.model;
  const matchScore = explicitModel
    ? Number(
        (
          effectiveSkills.reduce(
            (acc, sk) =>
              acc +
              (rawScores[explicitModel.id]?.[sk]?.score ??
                getCharacterSkillPrior(explicitModel, sk)),
            0,
          ) / Math.max(1, effectiveSkills.length)
        ).toFixed(1),
      )
    : autoPick.matchScore;

  if (!task.customRoles) task.customRoles = [];
  const existing = task.customRoles.find(
    (r) => r.roleTitle.trim().toLowerCase() === roleTitle.trim().toLowerCase(),
  );

  const roleKey = customRoleSlug(roleTitle);
  const customRole: CustomSpawnedRole = existing
    ? {
        ...existing,
        modelId: chosenModel.id,
        modelName: chosenModel.name,
        capability,
        systemPrompt: systemPrompt?.trim() || existing.systemPrompt,
        reason,
      }
    : {
        id: `role-custom-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
        roleTitle: roleTitle.trim(),
        modelId: chosenModel.id,
        modelName: chosenModel.name,
        capability,
        systemPrompt:
          systemPrompt?.trim() ||
          `你是临时创建的专项专家角色「${roleTitle.trim()}」。请专注高质量交付指派给你的子任务与模块文件，完成后用简洁中文汇报产出与接口约定。`,
        reason,
        requestedBy,
        approvedBy,
        createdAtTurn: task.turnCount,
      };

  if (existing) {
    task.customRoles = task.customRoles.map((r) =>
      r.id === existing.id ? customRole : r,
    );
  } else {
    task.customRoles = [...task.customRoles, customRole];
  }

  const hasProfile = task.roleProfiles.some((rp) => rp.roleId === customRole.id);
  if (!hasProfile) {
    task.roleProfiles = [
      ...task.roleProfiles,
      {
        roleId: customRole.id,
        slotId: mappedSlot,
        roleKey,
        isCustomRole: true,
        roleTitle: customRole.roleTitle,
        modelName: chosenModel.name,
        status: 'active',
        usedTokens: 0,
        budgetTokens: chosenModel.effectiveContextTokens,
        isolatedReviewView: capability === 'reviewer',
        visibleFields: {
          taskBrief: true,
          projectTree: true,
          codeDiff: true,
          peerReasoning: capability !== 'reviewer',
          terminalLogs: true,
        },
      },
    ];
  }

  const timestamp = nowTimeStr();
  task.stream = [
    ...task.stream,
    {
      id: `m-spawn-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`,
      seq: task.stream.length + 1,
      kind: 'role_spawn',
      timestamp,
      roleSpawn: {
        requestedBy,
        approvedBy,
        newRoleTitle: customRole.roleTitle,
        assignedModelName: chosenModel.name,
        reason,
        matchedSkills: effectiveSkills,
        matchScore,
        scope: 'task',
      },
    },
  ];
  const ev = {
    seq: task.ledger.length + 1,
    time: timestamp,
    actor: approvedBy,
    model: chosenModel.name,
    type: 'config' as const,
    detail: `${existing ? '唤醒' : '动态新建'}专家角色「${customRole.roleTitle}」→ ${chosenModel.name}（${reason}）`,
    tokens: 0,
    costCny: 0,
  };
  task.ledger.push(ev);
  this.db.appendAuditEvent(task.id, ev);
  this.persistAndPushTask(task);

  return {
    customRole,
    chosenModel,
    reused: Boolean(existing),
    matchedSkills: effectiveSkills,
    matchScore,
  };
}
