import { FrankensteinOrchestrator } from '../../server/orchestrator';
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
