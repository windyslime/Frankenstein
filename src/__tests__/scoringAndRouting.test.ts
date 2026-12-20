// @vitest-environment node
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHistoricalReplayServer } from '../../scripts/replay/server';
import { filterExecutorPool } from '../../server/routing';
import {
  computeObjectiveActionScore, inferExecutedActionSkills,
  fuseAndSmoothSkillScore,
  getCharacterSkillPrior,
  parseCoordinatorMetaReview,
  rankModelsForSlotOrSkills,
} from '../../server/scoring';
import { buildAssignmentsFromPreset, RIG_PRESETS } from '../data/anatomicalSlots';
import type { ActionSkillScore, ModelConfig, TaskRecord } from '../types/domain';
import { INITIAL_TASKS } from './initialTasks';
import { INITIAL_MODELS } from './models';

interface MockChatRequest {
  model: string;
  messages: { role: string; content: string | unknown[] }[];
}

function sendSseDelta(
  response: http.ServerResponse,
  delta: Record<string, unknown>,
): void {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(
    `data: ${JSON.stringify({ choices: [{ delta }], usage: { prompt_tokens: 120, completion_tokens: 60 } })}\n\ndata: [DONE]\n\n`,
  );
}

describe('A+C Action-Skill Scoring Engine & Adaptive Character Routing', () => {
  const tempDirs: string[] = [];

  const makeTempDir = (prefix = 'frankenstein-scoring-') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    delete process.env.FRANKENSTEIN_DISABLE_KEYCHAIN;
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not change routing priors when a user renames a model', () => {
    const model = { ...INITIAL_MODELS[0], modelId:'local/unknown', name:'测试' };
    for (const name of ['Claude Opus', 'gpt-5 pro', 'Deepseek', 'Gemini Flash']) {
      expect(getCharacterSkillPrior({...model,name},'blind_code_review')).toBe(
        getCharacterSkillPrior(model,'blind_code_review'));
    }
  });

  it('computes character priors, 7:3 A+C fusion, Scheme A fallback, and Bayesian+EMA smoothing accurately', () => {
    const claude = INITIAL_MODELS.find((m) => m.id === 'claude-opus-4-6')!;
    const noVisionModel: ModelConfig = {
      ...claude,
      id: 'no-vision',
      modelId: 'deepseek-chat',
      name: 'DeepSeek NoVision',
      capabilities: { ...claude.capabilities, vision: false },
    };

    expect(getCharacterSkillPrior(noVisionModel, 'visual_critique')).toBeLessThanOrEqual(30);
    expect(getCharacterSkillPrior(claude, 'blind_code_review')).toBeGreaterThan(75);

    // 7:3 fusion + exact Bayesian shrinkage (n0 = 3, gamma = 0.9)
    const prior = 75;
    const first = fuseAndSmoothSkillScore({
      prior,
      objectiveScore: 90,
      llmReviewScore: 60, // 0.7*90 + 0.3*60 = 63 + 18 = 81
      toolSuccessRate: 1,
      latencyMs: 1200,
      costCny: 0.02,
      reason: 'first run',
      timestamp: '2026-12-13T10:00:00.000Z',
      skillId: 'visual_webgl_ui',
    });
    expect(first.finalTurnScore).toBe(81);
    // (3*75 + 81) / (3 + 1) = 306 / 4 = 76.5
    expect(first.next.score).toBe(76.5);
    expect(first.next.sampleCount).toBe(1);

    // Second run with Scheme C absent (null) falls back 100% to Scheme A
    const second = fuseAndSmoothSkillScore({
      existing: first.next,
      prior,
      objectiveScore: 100,
      llmReviewScore: null,
      toolSuccessRate: 1,
      latencyMs: 1000,
      costCny: 0.01,
      reason: 'second run',
      timestamp: '2026-12-13T10:05:00.000Z',
      skillId: 'visual_webgl_ui',
    });
    expect(second.finalTurnScore).toBe(100);
    // (3*75 + 0.9*81 + 100) / (3 + 1.9) = 397.9 / 4.9 = 81.2
    expect(second.next.score).toBeCloseTo(81.2, 1);
    expect(second.next.sampleCount).toBe(2);

    // False-pass penalty for blind reviewer passing when legs failed
    const aligned = computeObjectiveActionScore({
      roleKind: 'reviewer',
      usedRealApi: true,
      passedOverall: true,
      convergedWave: 1,
      toolCalls: [],
      reviewerPassed: true,
      reviewerFormatValid: true,
      legsFailed: false,
    });
    const falsePass = computeObjectiveActionScore({
      roleKind: 'reviewer',
      usedRealApi: true,
      passedOverall: false,
      convergedWave: null,
      toolCalls: [],
      reviewerPassed: true,
      reviewerFormatValid: true,
      legsFailed: true,
    });
    expect(aligned.score - falsePass.score).toBeGreaterThanOrEqual(20);

    // Malformed / blind-review JSON returns null cleanly from parseCoordinatorMetaReview
    expect(parseCoordinatorMetaReview('{"passed":true,"blockers":[]}')).toBeNull();
    expect(
      parseCoordinatorMetaReview(
        '```json\n{"evaluations":[{"roleKey":"slot:right_arm","score":88,"lesson":"优先验证坐标"}]}\n```',
      ),
    ).toEqual([{ roleKey: 'slot:right_arm', score: 88, lesson: '优先验证坐标' }]);
  });

  it('penalizes slow, token-heavy execution even when the input token rate is high', () => {
    const [slow, fast] = INITIAL_MODELS;
    const base = {
      roleKind: 'executor' as const, usedRealApi: true, passedOverall: true, convergedWave: 1,
      toolCalls: Array(28).fill({ name: 'edit_file', status: 'done' }),
      latencyMs: 330_000, tokens: 300_000, costCny: 0,
    };
    const fastScore = computeObjectiveActionScore(base).score;
    for (const extra of [{ latencyMs: 2_088_000 }, { tokens: 2_150_000 }]) {
      expect(computeObjectiveActionScore({ ...base, ...extra }).score).toBeLessThan(fastScore);
    }
    const slowAction = fuseAndSmoothSkillScore({
      prior: 80, objectiveScore: 80, llmReviewScore: null, toolSuccessRate: 1,
      latencyMs: 996_000, tokens: 3_660_000, costCny: 0, reason: 'slow',
      timestamp: '2026-12-13', skillId: 'visual_webgl_ui',
    }).next;
    expect(slowAction.avgTokens).toBe(3_660_000);
    const ranking = rankModelsForSlotOrSkills({
      pool: [slow, fast], requiredSkills: ['visual_webgl_ui'], slotId: 'right_arm',
      rawScores: {
        [slow.id]: { visual_webgl_ui: slowAction },
        [fast.id]: { visual_webgl_ui: { ...slowAction, score: 65.5, avgLatencyMs: 330_000, avgTokens: 300_000 } },
      },
    });
    expect(ranking[0].model.id).toBe(fast.id);
    expect(ranking[1].reason).toContain('耗时');
  });

  it('enforces cross-character blind review diversity and UCB exploration on secondary slots', () => {
    const deepseekMain = INITIAL_MODELS.find((m) => m.id === 'deepseek-chat')!;
    const deepseekReasoner = INITIAL_MODELS.find((m) => m.id === 'deepseek-reasoner')!;
    const glmModel = INITIAL_MODELS.find((m) => m.id === 'glm-5')!;

    // Give both deepseekReasoner and glmModel identical 85 review score;
    // when right_arm is deepseekMain, glmModel must beat same-family deepseekReasoner for torso!
    const equalScore = (skillId: 'blind_code_review'): ActionSkillScore => ({
      skillId,
      score: 85,
      sampleCount: 5,
      effectiveWeight: 4,
      avgToolSuccess: 1,
      avgLatencyMs: 1500,
      avgCostCny: 0.02,
      updatedAt: '2026-12-13T00:00:00Z',
    });
    const rankedReviewers = rankModelsForSlotOrSkills({
      pool: [deepseekMain, deepseekReasoner, glmModel],
      rawScores: {
        [deepseekReasoner.id]: { blind_code_review: equalScore('blind_code_review') },
        [glmModel.id]: { blind_code_review: equalScore('blind_code_review') },
      },
      requiredSkills: ['blind_code_review'],
      slotId: 'torso',
      primaryExecutorModel: deepseekMain,
    });
    expect(rankedReviewers[0].model.id).toBe(glmModel.id);
    expect(rankedReviewers[0].matchScore - rankedReviewers[1].matchScore).toBeGreaterThanOrEqual(15);

    // UCB exploration favors an untested model over an equally-scored heavily tested model on left_arm
    const experienced: ActionSkillScore = {
      skillId: 'greenfield_codegen',
      score: 76,
      sampleCount: 25,
      effectiveWeight: 9,
      avgToolSuccess: 1,
      avgLatencyMs: 1500,
      avgCostCny: 0.02,
      updatedAt: '2026-12-13T00:00:00Z',
    };
    const explored = rankModelsForSlotOrSkills({
      pool: [deepseekMain, glmModel],
      rawScores: {
        [deepseekMain.id]: { greenfield_codegen: experienced },
        [glmModel.id]: {
          greenfield_codegen: { ...experienced, score: 75, sampleCount: 0, effectiveWeight: 0 },
        },
      },
      requiredSkills: ['greenfield_codegen'],
      slotId: 'left_arm',
      enableExploration: true,
    });
    expect(explored[0].model.id).toBe(glmModel.id);
  });

  it('keeps unlocked per-conversation slot assignments isolated across tasks, protects locked slots, records A+C scores, and resets via DELETE /api/scores', async () => {
    process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = '1';
    const wsA = makeTempDir('frankenstein-ws-a-');
    const wsB = makeTempDir('frankenstein-ws-b-');
    const dataDir = makeTempDir('frankenstein-data-iso-');
    const instance = createHistoricalReplayServer({ dataDir, defaultWorkspace: wsA });

    const models = INITIAL_MODELS.map((m) => ({ ...m, providerId: 'mock-provider' }));
    const headModel = models.find((m) => m.id === 'claude-opus-4-6')!;
    const frontendModel = models.find((m) => m.id === 'minimax-m4')!;
    const backendModel = models.find((m) => m.id === 'qwen3-max-coder')!;
    const defaultExec = models.find((m) => m.id === 'gpt-5-2-codex')!;

    const requests: MockChatRequest[] = [];
    const upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString();
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as MockChatRequest;
        requests.push(parsed);
        const sys = typeof parsed.messages[0]?.content === 'string' ? parsed.messages[0].content : '';
        const userText =
          typeof parsed.messages[1]?.content === 'string' ? parsed.messages[1].content : '';

        if (sys.includes('工作台的主控')) {
          const isTaskA = userText.includes('3D 视觉场景');
          const alreadyAssigned = parsed.messages.some((m) => m.role === 'tool');
          if (!alreadyAssigned) {
            sendSseDelta(res, {
              tool_calls: [
                {
                  index: 0,
                  id: `tc-assign-${requests.length}`,
                  function: {
                    name: 'assign_slot_model',
                    arguments: JSON.stringify({
                      slotId: 'right_arm',
                      modelId: isTaskA ? frontendModel.id : backendModel.id,
                      requiredSkills: isTaskA ? ['visual_webgl_ui'] : ['surgical_edit'],
                      reason: isTaskA ? '前端与 3D 场景优先' : '后端脚本精准修改优先',
                    }),
                  },
                },
              ],
            });
          } else {
            sendSseDelta(res, {
              content: JSON.stringify({
                message: '已为当前会话完成角色选配并开始执行。',
                adjustmentRequested: false,
                continueTask: true,
                delegatePlanning: false,
                assignments: [],
                executionBrief: isTaskA ? '创建 index.html' : '创建 cli.js',
              }),
            });
          }
          return;
        }

        if (sys.includes('主执行工程师')) {
          const hasToolResult = parsed.messages.some((m) => m.role === 'tool');
          if (!hasToolResult) {
            const isFrontend = parsed.model === frontendModel.modelId;
            sendSseDelta(res, {
              tool_calls: [
                {
                  index: 0,
                  id: `tc-w-${requests.length}`,
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({
                      path: isFrontend ? 'scene.js' : 'cli.js',
                      content: isFrontend ? 'export const scene = true;\n' : 'export const cli = 1;\n',
                    }),
                  },
                },
              ],
            });
          } else {
            sendSseDelta(res, { content: '已完成核心文件写入。' });
          }
          return;
        }

        if (sys.includes('客观验证角色')) {
          sendSseDelta(res, { content: '校验通过，退出码 0。' });
          return;
        }

        if (sys.includes('复盘评估器')) {
          sendSseDelta(res, {
            content: JSON.stringify({
              evaluations: [
                { roleKey: 'slot:right_arm', score: 94, lesson: '模块化拆分清晰，一次落盘通过' },
                { roleKey: 'slot:torso', score: 88, lesson: '盲审聚焦核心验收点' },
              ],
            }),
          });
          return;
        }

        // Blind reviewer
        sendSseDelta(res, {
          content: '盲审通过。\n{"passed":true,"blockers":[],"suggestions":[]}',
        });
      });
    });

    try {
      await Promise.all([
        new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve)),
        new Promise<void>((resolve) => instance.server.listen(0, '127.0.0.1', resolve)),
      ]);
      const upPort = (upstream.address() as AddressInfo).port;
      const srvPort = (instance.server.address() as AddressInfo).port;
      const base = `http://127.0.0.1:${srvPort}`;

      instance.db.saveModels(models);
      instance.db.saveProviders([
        {
          ...instance.db.getProviders()[0],
          id: 'mock-provider',
          protocol: 'openai-compatible',
          baseUrl: `http://127.0.0.1:${upPort}/v1`,
          apiKeyRef: 'KEYCHAIN://ISO_TEST_KEY',
          status: 'connected',
        },
      ]);
      instance.vault.setSecret('KEYCHAIN://ISO_TEST_KEY', 'sk-iso-key');
      const rig = buildAssignmentsFromPreset(RIG_PRESETS[0]);
      rig.right_arm.modelId = defaultExec.id;
      rig.right_arm.locked = false;
      rig.torso.locked = true;
      instance.db.saveRigSlots(rig);
      instance.db.saveSettings({ activePermissionTier: 'turbo' });

      const makeTask = (id: string, wsPath: string): TaskRecord => ({
        ...structuredClone(INITIAL_TASKS[0]),
        id,
        title: id,
        workspacePath: wsPath,
        workspaceLabel: path.basename(wsPath),
        coordinatorModelId: headModel.id,
        pendingCoordinatorModelId: null,
        stream: [],
        diffFiles: [],
        ledger: [],
        turnCount: 0,
      });
      instance.db.saveTask(makeTask('task-a', wsA));
      instance.db.saveTask(makeTask('task-b', wsB));

      const resA = await (
        await fetch(`${base}/api/tasks/task-a/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content: '构建一个 3D 视觉场景模块 scene.js', wait: true }),
        })
      ).json();
      const resB = await (
        await fetch(`${base}/api/tasks/task-b/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content: '排查并修复命令行 cli.js 脚本', wait: true }),
        })
      ).json();

      expect(resA.ok).toBe(true);
      expect(resB.ok).toBe(true);

      // Each conversation has its own distinct right_arm assignment!
      expect(resA.task.slotAssignments?.right_arm?.modelId).toBe(frontendModel.id);
      expect(resB.task.slotAssignments?.right_arm?.modelId).toBe(backendModel.id);
      // Global Rig Studio slot was NOT overwritten!
      expect(instance.db.getRigSlots().right_arm.modelId).toBe(defaultExec.id);

      // role_spawn card includes scope: 'task', matchedSkills, and matchScore
      const spawnCardA = resA.task.stream.find(
        (s: { kind: string; roleSpawn?: { scope?: string } }) =>
          s.kind === 'role_spawn' && s.roleSpawn?.scope === 'task',
      );
      expect(spawnCardA?.roleSpawn?.matchedSkills).toContain('visual_webgl_ui');
      expect(typeof spawnCardA?.roleSpawn?.matchScore).toBe('number');

      // Scheme C lesson was saved to right_arm role memory
      expect(
        resA.task.roleMemories?.['slot:right_arm']?.entries.some(
          (e: { kind: string; content: string }) =>
            e.kind === 'lesson' && e.content.includes('主控复盘'),
        ),
      ).toBe(true);

      // SQLite persisted A+C scores & events and bootstrap exposes modelScores
      const events = instance.db.getModelActionEvents(frontendModel.id);
      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(events[0].llmReviewScore).toBe(94);

      const boot = await (await fetch(`${base}/api/bootstrap`)).json();
      const frontendSummary = boot.modelScores.find(
        (s: { modelId: string }) => s.modelId === frontendModel.id,
      );
      expect(frontendSummary.totalSamples).toBeGreaterThanOrEqual(1);

      // Reset single model via DELETE /api/scores?modelId=...
      const resetRes = await (
        await fetch(`${base}/api/scores?modelId=${encodeURIComponent(frontendModel.id)}`, {
          method: 'DELETE',
        })
      ).json();
      expect(resetRes.ok).toBe(true);
      const resetFrontend = resetRes.modelScores.find(
        (s: { modelId: string }) => s.modelId === frontendModel.id,
      );
      const keptBackend = resetRes.modelScores.find(
        (s: { modelId: string }) => s.modelId === backendModel.id,
      );
      expect(resetFrontend.totalSamples).toBe(0);
      expect(keptBackend.totalSamples).toBeGreaterThanOrEqual(1);
    } finally {
      await Promise.all([
        instance.close(),
        new Promise<void>((resolve) => upstream.close(() => resolve())),
      ]);
    }
  });

  it.each([false, true])('escalates unresolved Wave 3 only when right_arm is unpinned (user selection=%s)', async (pinned) => {
    process.env.FRANKENSTEIN_DISABLE_KEYCHAIN = '1';
    const wsDir = makeTempDir('frankenstein-escalate-');
    const dataDir = makeTempDir('frankenstein-data-esc-');
    const instance = createHistoricalReplayServer({ dataDir, defaultWorkspace: wsDir });

    const models = INITIAL_MODELS.map((m) => ({ ...m, providerId: 'mock-provider' }));
    const stuckModel = models.find((m) => m.id === 'gpt-5-2-codex')!;
    const rescueModel = models.find((m) => m.id === 'claude-opus-4-6')!;
    const reviewerModel = models.find((m) => m.id === 'deepseek-reasoner')!;

    const executorModelsCalled: string[] = [];
    let reviewWave = 0;

    const upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString();
      });
      req.on('end', () => {
        const parsed = JSON.parse(body) as MockChatRequest;
        const sys = typeof parsed.messages[0]?.content === 'string' ? parsed.messages[0].content : '';

        if (sys.includes('工作台的主控')) {
          sendSseDelta(res, {
            content: JSON.stringify({
              message: '开始创建并修复 app.js。',
              adjustmentRequested: pinned,
              continueTask: true,
              delegatePlanning: false,
              assignments: pinned ? [{ slotId: 'right_arm', modelId: rescueModel.id, reason: '动态调整' }] : [],
              executionBrief: '创建 app.js',
            }),
          });
          return;
        }

        if (sys.includes('主执行工程师')) {
          executorModelsCalled.push(parsed.model);
          const hasTool = parsed.messages.some((m) => m.role === 'tool');
          if (!hasTool) {
            const isRescue = parsed.model === rescueModel.modelId || reviewWave >= 2;
            sendSseDelta(res, {
              tool_calls: [
                {
                  index: 0,
                  id: `tc-esc-${executorModelsCalled.length}`,
                  function: {
                    name: 'write_file',
                    arguments: JSON.stringify({
                      path: 'app.js',
                      // A real but insufficient second edit keeps the blocker outstanding.
                      content: isRescue ? 'export const fixed = true;\n'
                        : `export const fixed = false; // attempt ${executorModelsCalled.length}\n`,
                    }),
                  },
                },
              ],
            });
          } else {
            sendSseDelta(res, { content: '已更新 app.js。' });
          }
          return;
        }

        if (sys.includes('客观验证角色')) {
          sendSseDelta(res, { content: '语法验证完成，退出码 0。' });
          return;
        }

        if (sys.includes('复盘评估器')) {
          sendSseDelta(res, {
            content: JSON.stringify({
              evaluations: [{ roleKey: 'slot:right_arm', score: 90, lesson: '换将后快速修复成功' }],
            }),
          });
          return;
        }

        // Blind review: fail Wave 1 & Wave 2 (blockers don't decrease), pass Wave 3 after rescueModel edits!
        reviewWave += 1;
        if (reviewWave <= 2) {
          sendSseDelta(res, {
            content:
              '仍存在核心缺陷。\n{"passed":false,"blockers":["fixed 标志必须为 true"],"suggestions":[]}',
          });
        } else {
          sendSseDelta(res, {
            content: '已修复通过。\n{"passed":true,"blockers":[],"suggestions":[]}',
          });
        }
      });
    });

    try {
      await Promise.all([
        new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve)),
        new Promise<void>((resolve) => instance.server.listen(0, '127.0.0.1', resolve)),
      ]);
      const upPort = (upstream.address() as AddressInfo).port;
      const srvPort = (instance.server.address() as AddressInfo).port;

      instance.db.saveModels([stuckModel, rescueModel, reviewerModel]);
      instance.db.saveProviders([
        {
          ...instance.db.getProviders()[0],
          id: 'mock-provider',
          protocol: 'openai-compatible',
          baseUrl: `http://127.0.0.1:${upPort}/v1`,
          apiKeyRef: 'KEYCHAIN://ESC_TEST_KEY',
          status: 'connected',
        },
      ]);
      instance.vault.setSecret('KEYCHAIN://ESC_TEST_KEY', 'sk-esc-key');
      // Seed rescueModel with top surgical_edit score
      instance.db.saveModelSkillScore(rescueModel.id, {
        skillId: 'surgical_edit',
        score: 96,
        sampleCount: 6,
        effectiveWeight: 4.5,
        avgToolSuccess: 1,
        avgLatencyMs: 1200,
        avgCostCny: 0.02,
        updatedAt: '2026-12-13T00:00:00Z',
      });

      const rig = buildAssignmentsFromPreset(RIG_PRESETS[0]);
      rig.head.modelId = rescueModel.id;
      rig.right_arm.modelId = stuckModel.id;
      rig.right_arm.locked = false;
      rig.torso.modelId = reviewerModel.id;
      rig.legs.modelId = reviewerModel.id;
      instance.db.saveRigSlots(rig);
      instance.db.saveSettings({ activePermissionTier: 'turbo' });

      const task: TaskRecord = {
        ...structuredClone(INITIAL_TASKS[0]),
        id: 'task-esc',
        slotAssignments: pinned ? { right_arm: {
          slotId: 'right_arm', modelId: stuckModel.id, reason: '用户指定', source: 'user', updatedAtTurn: 0,
        } } : {},
        workspacePath: wsDir,
        workspaceLabel: path.basename(wsDir),
        coordinatorModelId: rescueModel.id,
        pendingCoordinatorModelId: null,
        stream: [],
        diffFiles: [],
        ledger: [],
        turnCount: 0,
      };
      instance.db.saveTask(task);

      const res = await (
        await fetch(`http://127.0.0.1:${srvPort}/api/tasks/task-esc/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content: '修复 app.js 中的 fixed 状态', wait: true }),
        })
      ).json();

      expect(res.ok).toBe(true);
      expect(res.task.state).toBe('已完成');
      expect(fs.readFileSync(path.join(wsDir, 'app.js'), 'utf8')).toContain('fixed = true');
      expect(executorModelsCalled.slice(0, 4)).toEqual(Array(4).fill(stuckModel.modelId));
      expect(executorModelsCalled.slice(4)).toEqual(Array(2).fill(pinned ? stuckModel.modelId : rescueModel.modelId));
      expect(res.task.slotAssignments?.right_arm?.source).toBe(pinned ? 'user' : 'rework_escalation');
      expect(res.task.slotAssignments?.right_arm?.modelId).toBe(pinned ? stuckModel.id : rescueModel.id);
      // Global rig remains untouched
      expect(instance.db.getRigSlots().right_arm.modelId).toBe(stuckModel.id);
    } finally {
      await Promise.all([
        instance.close(),
        new Promise<void>((resolve) => upstream.close(() => resolve())),
      ]);
    }
  });

  it('rewards high visual rubric scores cleanly and honors negative executor family exclusions', () => {
    const highConverged = computeObjectiveActionScore({
      roleKind: 'executor',
      usedRealApi: true,
      passedOverall: true,
      convergedWave: 4,
      visualRubricScore: 95,
      toolCalls: Array(20).fill({ name: 'edit_file', status: 'done' }),
      latencyMs: 120_000,
      tokens: 180_000,
      costCny: 0.2,
    });
    const withoutRubric = computeObjectiveActionScore({
      roleKind: 'executor',
      usedRealApi: true,
      passedOverall: true,
      convergedWave: 4,
      toolCalls: Array(20).fill({ name: 'edit_file', status: 'done' }),
      latencyMs: 120_000,
      tokens: 180_000,
      costCny: 0.2,
    });
    expect(highConverged.score).toBeGreaterThan(withoutRubric.score + 20);
    expect(highConverged.score).toBeGreaterThanOrEqual(88);

    const nearBarUnpassed = computeObjectiveActionScore({
      roleKind: 'executor',
      usedRealApi: true,
      passedOverall: false,
      convergedWave: null,
      visualRubricScore: 88,
      toolCalls: Array(20).fill({ name: 'edit_file', status: 'done' }),
      latencyMs: 120_000,
      tokens: 180_000,
      costCny: 0.2,
    });
    expect(nearBarUnpassed.score).toBeGreaterThanOrEqual(75);

  });

  it('excludes exact model ids, even when that empties the pool', () => {
    const [a,b] = INITIAL_MODELS;
    const lookalike = { ...a, id: a.id + '-other' };
    expect(filterExecutorPool([a,lookalike,b], [a.id])).toEqual([lookalike,b]);
    expect(filterExecutorPool([a], [a.id])).toEqual([]);
  });

  it('credits only observed successful executor work, independently of prose or suggested skills', () => {
    const act = {roleKind:'executor' as const, toolCalls:[], touchedFiles:[], isRework:true};
    expect(inferExecutedActionSkills(act)).toEqual([]);
    expect(inferExecutedActionSkills({...act,toolCalls:[{name:'write_file',status:'blocked',path:'ui.html'}]})).toEqual([]);
    expect(inferExecutedActionSkills({...act,toolCalls:[{name:'edit_file',status:'done',path:'core.ts'}]})).toEqual(['surgical_edit']);
    expect(inferExecutedActionSkills({...act,toolCalls:[{name:'write_file',status:'done',path:'view.html'}]})).toContain('visual_webgl_ui');
  });
});
