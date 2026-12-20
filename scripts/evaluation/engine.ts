import fs from 'node:fs';
import { FrankensteinOrchestrator } from '../../server/orchestrator';
import { Recovery } from '../../server/recovery';
import type { RunStore } from '../../server/runStore';
import { Snapshots, workspaceRevision } from '../../server/snapshots';
import type { TaskRecord } from '../../src/types/domain';

// This class only runs in transient evaluation databases. An unattended
// benchmark has no authority to approve a new permission or clarify an issue.
export class EvaluationEngine extends FrankensteinOrchestrator {
  override readonly allowCandidateNetwork = false;
  profile?: import('../../src/types/runtime').ProjectStrategy;
  deadline?: number;
  override projectStrategy() { return this.profile; }
  override async requestInteractivePermission() { return false; }

  async runRegistered(taskId: string, prompt: string) {
    const original = this.db.getTask(taskId);
    if (!original || original.turnCount || original.runtime || original.stream.length)
      throw new Error('评测只接受独立的新任务');
    const draft = await this.runTaskTurn(taskId, prompt);
    if (!draft) throw new Error('评测未能启动');
    const a = draft.alignment;
    if (draft.runtime?.state !== 'AwaitingConfirmation' || !a || a.request !== prompt.trim() ||
        a.workspace !== original.workspacePath || a.confirmed || draft.brief.openQuestions.length ||
        !draft.brief.acceptanceCriteria.length ||
        !draft.stream.find(s => s.id === a.itemId)?.interview?.options.some(o => o.id === 'confirm')) return draft;
    if (this.deadline !== undefined && performance.now() >= this.deadline) return draft;
    const done = await this.runTaskTurn(taskId, { itemId: a.itemId, optionId: 'confirm' });
    if (!done || done.runtime?.requirement?.request !== prompt.trim())
      throw new Error('冻结需求与预登记的任务不一致');
    return done;
  }
}

// An independent grader must be able to detect a good submission rejected
// by the reviewer. Reading that draft must never count as product delivery.
export function gradingDraft(task: TaskRecord, runs: RunStore, pool: Snapshots) {
  const board = task.runtime;
  const selected = task.delivery?.candidates.find(c => c.id === task.delivery?.selected);
  if (!board?.requirement || !selected || selected.passed || task.delivery?.published !== false ||
      board.publishedRevision || board.workspace !== task.workspacePath ||
      board.workspaceRevision !== pool.revision || workspaceRevision(board.workspace) !== pool.revision)
    throw new Error('未发布候选与登记基线不一致');
  const draft = new Recovery(task, runs).artifact(pool, selected.id);
  if (selected.requirementVersion !== board.requirementVersion || workspaceRevision(draft.dir) !== selected.workspaceRevision)
    throw new Error('评分草稿与选定候选版本不一致');
  return draft;
}

// SWE's patch extractor also needs the original Git index and ignored files.
// Overlay the verified draft only on a fresh disposable copy of the trial.
export function copyGradingTree(task: TaskRecord, runs: RunStore, destination: string) {
  if (!task.workspacePath || fs.existsSync(destination)) throw new Error('评分需要独立的空目录');
  fs.cpSync(task.workspacePath, destination, {
    recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true, mode: fs.constants.COPYFILE_FICLONE,
  });
  const pool = new Snapshots(destination);
  try {
    pool.publish(gradingDraft(task, runs, pool).dir);
  } finally { pool.close(); }
}

export function usage(task: TaskRecord) {
  const entries = task.ledger.filter(e => e.type === 'usage');
  return {
    usageEvents: entries.length,
    tokens: entries.reduce((n,e) => n + (e.tokens || 0), 0),
    pricedCny: task.spentCny,
    identityUnconfirmed: entries.some(e => e.identityUnconfirmed),
    costUnknown: entries.some(e => e.excluded?.length || e.costCny == null || e.outcomeUnknown || e.estimatedOutput || e.inputTokens == null) ||
      !!task.runtime?.recovery?.unresolved.length,
    models: [...new Set(entries.map(e => e.modelId).filter(Boolean))],
    state: task.runtime?.state ?? task.state,
    reworks: Math.max(0, ...(task.delivery?.candidates.map(r => r.wave - 1) ?? [])),
  };
}
