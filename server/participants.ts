import type {
    TaskRecord
} from '../src/types/domain';
import {
    buildModelSkillSummaries,
    computeObjectiveActionScore, fuseAndSmoothSkillScore,
    getCharacterSkillPrior,
    inferExecutedActionSkills
} from './scoring';

import { attributable, measurableOutcome } from './learning';
import { type RoleTurnTelemetry } from './routing';
import type { AgentRuntime } from './agentRuntime';
export function participantScorer(runtime: AgentRuntime, task: TaskRecord, confirmedRequest: string,
  roleTelemetry: RoleTurnTelemetry[], planningError: boolean) {
  const nextTurn = task.turnCount;
  const scoreParticipants = (passedOverall: boolean, completedWave: number,
    evalResult: { verificationFailed: boolean; eyesFailed?: boolean; eyesScore?: number },
    llmScoreByRoleKey: Map<string,{score:number;lesson:string}>) => {
    if (task.workspacePath && !runtime.db.knowledge.enabled(task.workspacePath)) return;
    const reports = task.delivery?.candidates ?? [];
    const selected = reports.find(c=>c.id===task.delivery?.selected);
    if (task.runtime?.requirement && (!selected || !measurableOutcome(selected))) return;
    const currentScores = runtime.db.getRawModelSkillScores(task?.runtime ? task.workspacePath : undefined);
    const nowIso = new Date().toISOString();
    // Deduplicate per (model.id, slotId) within a multi-wave turn so one turn records one fair observation
    // per participant while preserving whether an early reviewer/supervisor caught blockers later fixed.
    const dedupedTelemetryMap = new Map<string, RoleTurnTelemetry>();
    for (const entry of roleTelemetry) {
      // V1 replay has neither run-scoped receipts nor a project model
      // profile. Its historical aggregate stays in the legacy score table.
      if (task.workflowVersion === 2 && !attributable(task,entry.model)) continue;
      const key = `${entry.model.id}::${entry.slotId}`;
      const prev = dedupedTelemetryMap.get(key);
      dedupedTelemetryMap.set(key, {
        ...entry,
        caughtBlockers: Boolean(prev?.caughtBlockers || entry.caughtBlockers),
      });
    }
    const dedupedTelemetry = [...dedupedTelemetryMap.values()];
    for (const entry of dedupedTelemetry) {
      const skills = inferExecutedActionSkills({
        mode: task.mode,
        slotId: entry.slotId,
        roleKind: entry.roleKind,
        promptText: `${task.brief.goal}\n${confirmedRequest}`,
        toolCalls: entry.toolCalls,
        touchedFiles: entry.touchedFiles,
        isRework: entry.isRework,
        hasDeliverable: Boolean(task.deliverableMarkdown),
        explicitSkills: entry.explicitSkills,
      });
      const candidateReports = task.delivery?.candidates ?? [];
      const own = entry.roleKind === 'executor' ? candidateReports.filter(c =>
        (c.authorIds?.length
          ? c.authorIds.length === 1 && c.authorIds[0] === entry.model.id
          : c.authors?.length === 1 && c.authors[0] === entry.model.modelId) &&
        (task.runtime?.requirement ? measurableOutcome(c) : c.evidence.length && !c.deferred) && c.kind !== 'fusion' && c.kind !== 'integrated').at(-1) : undefined;
      // The v2 delivery records attribute each executor score to its own
      // candidate. Legacy replay runs have no candidate ledger, so there the
      // turn-level outcome remains the only evidence of execution quality.
      if (entry.roleKind === 'executor' && candidateReports.length > 0 && !own) continue;
      const accepted = own ? own.passed : passedOverall;
      const obj = computeObjectiveActionScore({
        roleKind: entry.roleKind,
        usedRealApi: entry.usedRealApi,
        passedOverall: accepted,
        convergedWave: accepted ? own?.wave ?? completedWave : null,
        anyBlocked: entry.anyBlocked,
        planningError,
        toolCalls: entry.toolCalls,
        reasoningOnlyNudges: entry.reasoningOnlyNudges,
        repeatErrorLoops: entry.repeatErrorLoops,
        reviewerPassed: entry.reviewerPassed,
        reviewerFormatValid: entry.reviewerFormatValid,
        caughtBlockersLaterFixed: Boolean(entry.caughtBlockers && passedOverall && completedWave > 1),
        legsFailed: own ? own.evidence.some(e=>!e.ok) : evalResult.verificationFailed,
        eyesFailed: Boolean((evalResult as { eyesFailed?: boolean }).eyesFailed),
        visualRubricScore: (evalResult as { eyesScore?: number }).eyesScore,
        verifierRanCheck: entry.verifierRanCheck,
        verifierConsistent: entry.verifierConsistent,
        tokens: entry.tokens,
        latencyMs: entry.latencyMs,
        costCny: entry.costCny,
      });
      const llmMeta =
        entry.slotId === 'head' ? undefined : llmScoreByRoleKey.get(entry.roleKey);
      const llmScore = llmMeta ? llmMeta.score : null;

      for (const skillId of skills) {
        const prior = getCharacterSkillPrior(entry.model, skillId);
        const existing = currentScores[entry.model.id]?.[skillId];
        const { finalTurnScore, next } = fuseAndSmoothSkillScore({
          existing,
          prior,
          objectiveScore: obj.score,
          llmReviewScore: llmScore,
          toolSuccessRate: obj.toolSuccessRate,
          tokens: entry.tokens,
          latencyMs: entry.latencyMs,
          costCny: entry.costCny,
          reason: llmMeta?.lesson ? `${obj.reason}；复盘：${llmMeta.lesson}` : obj.reason,
          timestamp: nowIso,
          skillId,
        });
        if (!currentScores[entry.model.id]) currentScores[entry.model.id] = {};
        currentScores[entry.model.id][skillId] = next;
        if (task.workflowVersion === 2 && task.runtime) {
          runtime.db.knowledge.saveScore(task.workspacePath!, entry.model, next);
        } else {
          runtime.db.saveModelSkillScore(entry.model.id, next);
        }
        runtime.db.appendModelActionEvent({
          taskId: task.id,
          turn: nextTurn,
          modelId: entry.model.id,
          slotId: entry.slotId,
          actionSkill: skillId,
          objectiveScore: obj.score,
          llmReviewScore: llmScore,
          finalScore: finalTurnScore,
          toolSuccessRate: obj.toolSuccessRate,
          tokens: entry.tokens,
          latencyMs: entry.latencyMs,
          costCny: entry.costCny,
          detail: next.lastReason ?? obj.reason,
        });
      }
    }
    runtime.broadcast(
      'scores_updated',
      buildModelSkillSummaries(runtime.db.getModels(), runtime.db.getRawModelSkillScores(task?.runtime ? task.workspacePath : undefined)),
    );
  };

  return scoreParticipants;
}
