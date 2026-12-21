import { ANATOMICAL_SLOTS } from '../src/data/anatomicalSlots';
import type {
    AnatomicalSlotId, RoleContextProfile,
    RoleMemoryBucket,
    RoleMemoryEntry, TaskRecord
} from '../src/types/domain';
import {
    inspectWorkspace
} from './workspace';

import { nowTimeStr, getFoundationalSpec, slotRoleKey } from './routing';
import type { AgentRuntime } from './agentRuntime';

export function loadTaskRoleMemories(this: AgentRuntime, task: TaskRecord, workspacePath: string): void {
  const projectMemories = this.db.getProjectRoleMemories(workspacePath);
  const merged: Record<string, RoleMemoryBucket> = {
    ...projectMemories,
    ...(task.roleMemories ?? {}),
  };
  for (const [key, projBucket] of Object.entries(projectMemories)) {
    const taskBucket = task.roleMemories?.[key];
    if (!taskBucket) continue;
    const seenIds = new Set(taskBucket.entries.map((e) => e.id));
    const combinedEntries = [
      ...projBucket.entries.filter((e) => !seenIds.has(e.id)),
      ...taskBucket.entries,
    ].slice(-30);
    merged[key] = {
      ...taskBucket,
      entries: combinedEntries,
      rollingSummary: taskBucket.rollingSummary || projBucket.rollingSummary,
    };
  }
  task.roleMemories = merged;
}

function canRemember(runtime:AgentRuntime,task:TaskRecord){
  return (task.runtime?.strategyProfile?.settings.recall??'normal')==='normal'&&
    (!task.workspacePath||runtime.db.knowledge.enabled(task.workspacePath));
}

export function recordRoleMemory(this: AgentRuntime,
  task: TaskRecord,
  workspacePath: string,
  roleKey: string,
  roleTitle: string,
  modelName: string,
  kind: RoleMemoryEntry['kind'],
  rawContent: string,
): string {
  if(!canRemember(this,task))return '当前运行不保存跨任务记忆。';
  const content = rawContent.trim().slice(0, 600);
  if (!content) return '记忆内容为空，已忽略。';
  if (!task.roleMemories) task.roleMemories = {};
  const existing = task.roleMemories[roleKey] ?? {
    roleKey,
    roleTitle,
    modelName,
    rollingSummary: '',
    entries: [],
    updatedAt: nowTimeStr(),
  };
  const duplicate = existing.entries
    .slice(-4)
    .some((e) => e.content === content && e.kind === kind);
  const entries = duplicate
    ? existing.entries
    : [
        ...existing.entries,
        {
          id: `mem-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          turn: task.turnCount,
          timestamp: nowTimeStr(),
          kind,
          content,
        },
      ].slice(-30);

  const rollingSummary = entries
    .slice(-5)
    .map((e) => `[T${e.turn}/${e.kind}] ${e.content.slice(0, 140)}`)
    .join(' | ');

  const bucket: RoleMemoryBucket = {
    roleKey,
    roleTitle,
    modelName,
    rollingSummary,
    entries,
    updatedAt: nowTimeStr(),
  };
  task.roleMemories = {
    ...task.roleMemories,
    [roleKey]: bucket,
  };
  this.db.saveProjectRoleMemory(workspacePath, bucket);
  this.persistAndPushTask(task);
  return `已写入 [${roleTitle}] 持久记忆（共 ${entries.length} 条）：${content}`;
}

export function formatRoleMemoryForPrompt(this: AgentRuntime,
  task: TaskRecord,
  roleKey: string,
  isBlindReviewer = false,
): string {
  if(!canRemember(this,task))return '';
  const bucket = task.roleMemories?.[roleKey];
  if (!bucket || bucket.entries.length === 0) return '';
  const recent = bucket.entries
    .slice(-10)
    .map((e) => `- [第${e.turn}轮 · ${e.kind} · ${e.timestamp}] ${e.content}`)
    .join('\n');
  const heading = isBlindReviewer
    ? '## 你的独立审查历史记忆（仅你自己的历史审查记录）'
    : `## 你的角色专属记忆（${bucket.roleTitle}，跨轮次持久化）`;
  return `${heading}\n${recent}`;
}

export function recallRoleMemoriesForTool(this: AgentRuntime,
  task: TaskRecord,
  roleKey: string,
  query: string,
  includeTeam: boolean,
  isBlindReviewer: boolean,
): string {
  if(!canRemember(this,task))return '当前运行未启用跨任务记忆。';
  const all = task.roleMemories ?? {};
  const buckets: RoleMemoryBucket[] = [];
  if (all[roleKey]) buckets.push(all[roleKey]);
  if (includeTeam && !isBlindReviewer) {
    for (const [k, b] of Object.entries(all)) {
      if (k !== roleKey) buckets.push(b);
    }
  }
  const q = query.trim().toLowerCase();
  const lines: string[] = [];
  for (const b of buckets) {
    const matched = q
      ? b.entries.filter(
          (e) =>
            e.content.toLowerCase().includes(q) ||
            e.kind.toLowerCase().includes(q) ||
            b.roleTitle.toLowerCase().includes(q),
        )
      : b.entries.slice(-8);
    for (const e of matched.slice(-10)) {
      lines.push(`[${b.roleTitle} · 第${e.turn}轮 · ${e.kind}] ${e.content}`);
    }
  }
  return lines.length > 0
    ? lines.join('\n')
    : q
      ? `未检索到与「${query}」相关的角色记忆。`
      : '当前角色暂无历史记忆。';
}

export function ensureRoleProfiles(this: AgentRuntime, task: TaskRecord): void {
  const slots = this.getRigSlots();
  const models = this.db.getModels();
  const coreSlots: AnatomicalSlotId[] = ['head', 'right_arm', 'torso', 'legs'];
  if (slots.left_arm?.modelId || task.slotAssignments?.left_arm?.modelId) coreSlots.push('left_arm');
  if (slots.chest?.modelId || task.slotAssignments?.chest?.modelId) coreSlots.push('chest');
  if (slots.eyes?.modelId || task.slotAssignments?.eyes?.modelId) coreSlots.push('eyes');

  const bySlot = new Map<AnatomicalSlotId, RoleContextProfile>();
  const customProfiles: RoleContextProfile[] = [];
  for (const rp of task.roleProfiles) {
    if (rp.isCustomRole || rp.roleId.startsWith('role-custom-')) {
      customProfiles.push(rp);
    } else {
      bySlot.set(rp.slotId, rp);
    }
  }

  const updated: RoleContextProfile[] = [];
  for (const slotId of coreSlots) {
    const meta = ANATOMICAL_SLOTS.find((s) => s.id === slotId)!;
    const resolved = this.getSlotModelAndProvider(slotId, task.coordinatorModelId, task);
    const existing = bySlot.get(slotId);
    const roleTitle =
      task.mode === 'shangyang'
        ? meta.shangyangRoleTitle ?? meta.roleTitle
        : meta.roleTitle;
    const roleKey = slotRoleKey(slotId);
    if (existing) {
      updated.push({
        ...existing,
        roleKey,
        roleTitle,
        modelName: resolved.model.name,
        budgetTokens: resolved.model.effectiveContextTokens,
      });
    } else {
      const isReviewer = slotId === 'torso';
      updated.push({
        roleId: `role-${slotId}-${task.id}`,
        slotId,
        roleKey,
        roleTitle,
        modelName: resolved.model.name,
        status: slotId === 'head' ? 'active' : 'standby',
        usedTokens: 0,
        budgetTokens: resolved.model.effectiveContextTokens,
        isolatedReviewView: isReviewer,
        visibleFields: {
          taskBrief: true,
          projectTree: !isReviewer,
          codeDiff: true,
          peerReasoning: !isReviewer,
          terminalLogs: true,
        },
      });
    }
  }

  for (const [slotId, rp] of bySlot.entries()) {
    if (!coreSlots.includes(slotId)) {
      const model = models.find((m) => m.id === slots[slotId]?.modelId);
      updated.push({
        ...rp,
        roleKey: rp.roleKey ?? slotRoleKey(slotId),
        ...(model ? { modelName: model.name } : {}),
      });
    }
  }

  // Preserve all dynamically spawned custom role profiles
  const seenCustom = new Set<string>();
  for (const cp of customProfiles) {
    if (seenCustom.has(cp.roleId)) continue;
    seenCustom.add(cp.roleId);
    updated.push(cp);
  }

  task.roleProfiles = updated;
  syncRoleUsage(task);
}

export function bumpRoleTokens(this: AgentRuntime,
  task: TaskRecord,
  slotId: AnatomicalSlotId,
  tokens: number,
  customRoleId?: string,
): void {
  if (!tokens) return;
  // New runs derive role usage from the immutable usage ledger. The old
  // additive counters remain for legacy tasks whose ledger has no slotId.
  if (task.runtime && Array.isArray(task.runtime.roleRequests)) return;
  task.roleProfiles = task.roleProfiles.map((rp) => {
    const match = customRoleId
      ? rp.roleId === customRoleId
      : !rp.isCustomRole && rp.slotId === slotId;
    return match
      ? { ...rp, usedTokens: Math.min(rp.budgetTokens, rp.usedTokens + tokens) }
      : rp;
  });
  if (!customRoleId) {
    const slots = this.getRigSlots();
    if (slots[slotId]) {
      slots[slotId] = {
        ...slots[slotId],
        usedContextTokens: (slots[slotId].usedContextTokens ?? 0) + tokens,
      };
      this.saveRigTelemetry(slots);
    }
  }
}

// Role usage is shown from completed usage rows rather than from additive
// counters. A recovered request replays its cached result and adds no ledger
// row, so the count cannot grow twice across pause/recovery.
export function syncRoleUsage(task: TaskRecord): void {
  const board = task.runtime;
  if (!board || !Array.isArray(board.roleRequests)) return;
  const totals = new Map<AnatomicalSlotId, number>();
  for (const event of task.ledger) {
    if (event.type !== 'usage' || !event.slotId) continue;
    if (event.runId && event.runId !== board.runId) continue;
    totals.set(event.slotId, (totals.get(event.slotId) ?? 0) + event.tokens);
  }
  task.roleProfiles = task.roleProfiles.map((profile) =>
    profile.isCustomRole ? profile : {
      ...profile,
      usedTokens: totals.get(profile.slotId) ?? 0,
    },
  );
}

export function buildSessionContext(this: AgentRuntime,
  task: TaskRecord,
  slotId: AnatomicalSlotId,
  wsInfo: ReturnType<typeof inspectWorkspace>,
  currentUserMessage: string,
  extraNote?: string,
  customRoleKey?: string,
): string {
  const roleKey = customRoleKey ?? slotRoleKey(slotId);
  const profile = task.roleProfiles.find((r) =>
    customRoleKey ? r.roleKey === customRoleKey : !r.isCustomRole && r.slotId === slotId,
  );
  const vis = profile?.visibleFields ?? {
    taskBrief: true,
    projectTree: true,
    codeDiff: true,
    peerReasoning: slotId !== 'torso',
    terminalLogs: true,
  };
  const isBlind = Boolean(profile?.isolatedReviewView && slotId === 'torso');

  const sections: string[] = [];

  if (vis.taskBrief) {
    sections.push(`## 任务简报\n目标：${task.brief.goal}\n范围：${task.brief.scope}`);
    const acList = task.brief.acceptanceCriteria ?? [];
    if (acList.length > 0) {
      sections.push(
        `验收要求：\n${acList
          .map((ac) => `- [${ac.met ? 'x' : ' '}] ${ac.text}`)
          .join('\n')}`,
      );
    }
    const decisions = task.brief.confirmedDecisions ?? [];
    if (decisions.length > 0) {
      sections.push(
        `已确认决策：\n${decisions
          .slice(-6)
          .map((d) => `- ${d.text}（${d.source}）`)
          .join('\n')}`,
      );
    }
  }

  const memorySection = this.formatRoleMemoryForPrompt(task, roleKey, isBlind);
  if (memorySection) {
    sections.push(memorySection);
  }

  const foundationalSpec = getFoundationalSpec(task);
  if (foundationalSpec && foundationalSpec !== currentUserMessage) {
    sections.push(`## 初始核心需求（完整保留，不可遗忘）\n${foundationalSpec}`);
  }

  // Local snapshots are for the user. They must neither duplicate the task brief
  // in prompts nor push actual dialogue out of the recent history window.
  const priorItems = task.stream
    .filter(item => item.seq >= (task.projectStartSeq ?? 0) && item.kind !== 'task_summary' && item.kind !== 'compression')
    .slice(0, -1).slice(-14);
  const historyLines: string[] = [];
  for (const item of priorItems) {
    if (item.kind === 'user' && item.content) {
      if (item.content.trim() === foundationalSpec) continue;
      historyLines.push(`[用户] ${item.content.slice(0, 600)}`);
    } else if (item.kind === 'agent' && item.content && !isBlind) {
      if (!vis.peerReasoning && item.slotId !== slotId) continue;
      const toolsSummary = item.toolCalls?.length
        ? `（已执行工具：${item.toolCalls.map((t) => t.label).slice(0, 6).join('；')}）`
        : '';
      historyLines.push(
        `[${item.roleTitle ?? '助手'} · ${item.modelName ?? ''}]${toolsSummary} ${item.content.slice(0, 600)}`,
      );
    } else if (item.kind === 'patch' && item.patch) {
      historyLines.push(
        `[已修改文件] ${item.patch.files.map((f) => `${f.path} (+${f.additions}/-${f.deletions})`).join(', ')}`,
      );
    }
  }
  if (historyLines.length > 0) {
    sections.push(`## 近期进展\n${historyLines.join('\n')}`);
  }

  if (vis.projectTree) {
    sections.push(
      `## 本地工作区\n目录：${wsInfo.path}（名称：${wsInfo.label}，分支：${wsInfo.branch}，变更/文件数：${wsInfo.changedFilesCount}）\n现有文件：${wsInfo.topFiles.slice(0, 32).join(', ') || '（空目录）'}`,
    );
  }

  if (extraNote) {
    sections.push(extraNote);
  }

  sections.push(`## 本轮用户消息\n${currentUserMessage}`);
  return sections.join('\n\n');
}
