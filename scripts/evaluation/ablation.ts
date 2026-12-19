import { hasPublicTests } from './publicChecks';
import { Recovery } from '../../server/recovery';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AcceptanceCheck } from '../../src/types/domain';
import { assess } from '../../server/delivery';
import { reviewProjection, contextWindow, projectPrompt } from '../../server/context';
import { newBoard, isTerminal } from '../../server/lifecycle';
import { digest } from '../../server/runStore';
import { workspaceRevision } from '../../server/snapshots';
import { TaskRun } from '../../server/taskRun';
import { candidateUsage, tournament } from '../../server/tournament';
import { WorkspaceChanges } from '../../server/workspace';
import { collectEvidence, type TestPlan } from '../../server/verification';
import { rankModelsForPrompt } from '../../server/routing';
import { inferTaskRequiredSkills } from '../../server/scoring';
import type { EvaluationEngine } from './engine';

export const tracks = ['A','B','C','D','E','F','G','reference'] as const;
export type Track = typeof tracks[number];
export interface Registration {
  track: Track;
  prompt: string;
  criteria: string[];
  publicTests: TestPlan;
}

// Only the harness may supply a pre-registered trial. An ablation never
// records a product completion or updates the project's learning state.
export async function runAblation(engine: EvaluationEngine, taskId: string, registration: Registration) {
  const { track, prompt, publicTests } = registration;
  const task = engine.db.getTask(taskId);
  if (!task || task.runtime || task.turnCount || task.stream.length || !task.workspacePath ||
      !tracks.includes(track) || !prompt.trim() || !registration.criteria.length ||
      registration.criteria.some(c => !c.trim())) throw new Error('实验要求全新工作区和预登记任务');
  if (track === 'G') return engine.runRegistered(taskId, prompt);
  const direct = track === 'A' || track === 'reference';
  const compete = !direct && track !== 'B';
  const objective = ['D','E','F'].includes(track);
  if (objective && !hasPublicTests(publicTests)) throw new Error('缺少预登记客观检查');
  const routed = track === 'E' || track === 'F';
  const workspace = task.workspacePath;
  const runs = engine.db.runs;
  const board = newBoard(task, prompt, workspace, workspaceRevision(workspace));
  task.runtime = board;
  task.turnCount = 1;
  task.workflowVersion = 2;
  const criteria: AcceptanceCheck[] = registration.criteria.map((text,i) => ({ id: 'C' + (i+1), text, met: false }));
  const spec = { request: prompt, version: 1, workspace, workspaceRevision: board.workspaceRevision,
    acceptance: criteria, confirmedAt: new Date().toISOString(),
    intent: { what: task.title, why: '', how: [], constraints: ['离线评测'], preferences: [] } };
  const run = new TaskRun(task, t => engine.persistAndPushTask(t));
  run.rules = engine.db.getPolicyRules();
  const signal = run.controller.signal;
  const tier = engine.db.getSettings().activePermissionTier;
  board.tier = tier;
  engine.activeRuns.set(task.id, run);
  try {
    runs.record(task, 'TaskCreated', '隔离实验 ' + track);
    runs.record(task, 'StateChanged', '读取登记原文', { next: 'Understanding' });
    runs.record(task, 'StateChanged', '核对登记清单', { next: 'AwaitingConfirmation' });
    board.requirement = { ...spec, digest: digest(spec) };
    task.brief.acceptanceCriteria = criteria;
    task.alignment = { itemId: 'registered', request: prompt, workspace, confirmed: true,
      workspaceRevision: board.workspaceRevision, version: 1, intent: spec.intent, digest: board.requirement.digest };
    runs.record(task, 'RequirementConfirmed', '使用离线预登记清单', { next: 'Planning' });
    const judge = !direct ? engine.getSlotModelAndProvider('torso', undefined, task) : undefined;
    const pool = engine.getConnectedModels().filter(m => m.modelId !== judge?.model.modelId && m.capabilities.toolCalls);
    const order = rankModelsForPrompt(pool, engine.db.getRawModelSkillScores(),
      inferTaskRequiredSkills(task.mode, prompt, 'right_arm'));
    const pick = (slot: 'right_arm' | 'left_arm', exclude?: string) => {
      const model = routed ? order.find(m => m.modelId !== exclude) : engine.getSlotModelAndProvider(slot, undefined, task).model;
      if (!model || !pool.some(m => m.id === model.id) || model.modelId === exclude)
        throw new Error('缺少预登记的独立模型');
      return { model, provider: engine.db.getProviders().find(p => p.id === model.providerId)! };
    };
    const first = pick('right_arm');
    const second = compete ? pick('left_arm', first.model.modelId) : first;
    const recall = track === 'F' ? engine.db.knowledge.recallEntries(workspace, task) : [];
    board.assignments = { right_arm: first.model.id, ...(compete && { left_arm: second.model.id }),
      ...(judge && { torso: judge.model.id }) };
    task.delivery = { candidates: [], maxWaves: 1, tier, mode: compete ? 'compete' : 'fast', strategy: 'parallel' };
    board.mode = task.delivery.mode;
    runs.record(task,'PlanGenerated', '固定实验配置 ' + track);
    const executing = () => {
      if (board.state !== 'Executing') runs.record(task, 'ExecutionStarted', '执行实验', { next: 'Executing' });
    };
    executing();
    const result = await tournament({
      recovery: new Recovery(task, runs),
      workspace, expectedRevision: board.workspaceRevision, criteria, delivery: task.delivery, signal,
      exhausted: () => run.budget.exhausted(),
      checkpoint: async () => { await run.checkpoint(); runs.assertSettled(board.runId); },
      selecting: () => runs.assertSettled(board.runId, true),
      mustStop: () => { runs.assertSettled(board.runId, true); return false; },
      concurrent: n => run.budget.split(n), progress: () => engine.persistAndPushTask(task),
      redact: err => engine.vault.redact(String(err)), replan: async () => { throw new Error('单轮实验'); },
      usage: id => candidateUsage(task, pool, id),
      async work(dir, side, _feedback, _document, _wave, candidateId) {
        const primary = side === 'main' ? first : second;
        const slot = side === 'main' ? 'right_arm' : 'left_arm';
        const context = projectPrompt(task, slot, primary.model, runs, run.rules ?? [], [], recall);
        const out = await engine.runAgentToolLoop({
          task, candidateId, slotId: slot, roleKey: slot, roleTitle: '执行', roleKind: 'executor', primary,
          workspacePath: dir, changes: new WorkspaceChanges(dir), candidate: { allowFetch: false },
          allowRoleSpawn: false, allowHostRepoEdits: false, maxSteps: 40, maxOutputTokens: 32768,
          explicitFallbackCommand: null, signal, touchedFiles: new Set(), operation: 'execute/1/' + side,
          systemPrompt: '用文件工具在隔离的仓库内实现任务。保留已有修改。不要访问外部资源。完成后简短说明。',
          initialUserPrompt: context.text, sources:context.sources,
        });
        if (out.anyBlocked || out.usedModel.id !== primary.model.id || !out.usedRealApi) throw new Error('执行受限或实际模型与登记不符');
        return { dir, authors: [out.usedModel.modelId], authorIds: [out.usedModel.id], toolRecords: out.toolCallRecords, costCny: out.costUnknown ? null : out.totalCostCny,
          durationMs: out.totalLatencyMs, tokens: out.totalTokens };
      },
      verifying(_files, candidateId) {
        executing();
        runs.record(task, 'ArtifactChanged', '固定实验产物', { next: 'Verifying', candidateId });
      },
      verify(pool, candidate, files) {
        return collectEvidence(pool, candidate.dir, undefined, files,
          objective ? publicTests : { noCommands: true, commands: [], browser: false, replay: false },
          { workspacePath: workspace, mode: task.mode, activeTier: tier, rules: run.rules ?? [],
            roleTitle: '验证', modelName: '本地', taskApprovedResources: new Set(), touchedFiles: new Set(),
            isolatedCommand: engine.isolatedCommand, requestPermission: async () => false,
            vault: engine.vault, allowHostRepoEdits: false, signal },
          path.join(engine.db.dataDir, 'evidence', randomUUID()), () => run.checkpoint());
      },
      reviewing(_evidence, candidateId) {
        if (judge) runs.record(task, 'VerificationFinished', '只向独立审查提供本次证据', { next: 'Reviewing', candidateId });
      },
      async review(_candidate, evidence, _errors, _old, candidateId) {
        if (!judge) return { passed: false, score: 0, checks: criteria, blockers: ['直接作答由外部评测器单独判分'] };
        const itemId = randomUUID();
        task.stream.push({ id: itemId, kind: 'agent', slotId: 'torso', seq: task.stream.length + 1,
          timestamp: new Date().toISOString(), roleTitle: '独立审查', modelName: judge.model.name });
        const projection = reviewProjection(evidence, criteria, contextWindow(judge.model));
        const { res } = await engine.completeForSlot(task, 'torso', judge, {
          itemId, signal, operation: 'blind/' + candidateId, requireResponse: true,
          systemPrompt: '独立核对清单和本版证据。逐项引用证据。只返回 JSON {"passed":true,"score":80,"blockers":[],"checks":[{"id":"C1","status":"passed","evidence":["E1"],"reason":"依据"}]}。',
          userPrompt: prompt + '\n' + JSON.stringify(criteria) + '\n' + projection.prompt,
          onDelta: () => {}, maxOutputTokens: 8192,
        }, false);
        if (res.error || !res.usedRealApi) throw new Error(res.error || '审查不可用');
        return { ...assess(criteria, res.text, projection.evidence), reviewer: judge.model.id };
      },
    });
    board.bestCandidateId = result?.report.id;
    if (result) {
      board.publishedRevision = workspaceRevision(workspace);
      runs.record(task, 'CandidateSelected', '提交独立判分', { candidateId: result.report.id });
    }
    runs.record(task, 'TaskPartial', '消融实验不发布产品通过结论', { next: 'PartiallyCompleted' });
    return task;
  } catch (error) {
    if (!isTerminal(board.state)) runs.record(task, 'TaskFailed', engine.vault.redact(String(error)), { next: 'Failed' });
    throw error;
  } finally {
    engine.activeRuns.delete(task.id);
    run.finish();
  }
}
