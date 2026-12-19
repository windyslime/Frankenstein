import {
  ACTION_SKILL_LABELS,
  ACTION_SKILL_SHORT_LABELS,
  ALL_ACTION_SKILLS,
  MODEL_CHARACTER_LABELS,
  resolveModelCharacter,
  type ModelCharacterId,
} from '../src/data/modelCharacters';
import type {
  ActionSkillId,
  ActionSkillScore,
  AnatomicalSlotId,
  ModelConfig,
  ModelSkillSummary,
  WorkMode,
} from '../src/types/domain';

export {
  ACTION_SKILL_LABELS,
  ACTION_SKILL_SHORT_LABELS,
  ALL_ACTION_SKILLS,
  MODEL_CHARACTER_LABELS,
  resolveModelCharacter,
  type ModelCharacterId,
};

export const PRIOR_WEIGHT_N0 = 3;
export const EMA_DECAY_GAMMA = 0.9;
export const OBJECTIVE_WEIGHT = 0.7;
export const LLM_REVIEW_WEIGHT = 0.3;

const FIM_ONLY_PATTERN = /codewise|completion|embed|rerank|whisper|asr|tts/i;
const SMALL_OR_LITE_PATTERN = /(?:^|[-_/:.])(?:3b|7b|8b|wb-lite|lite|mini|flash|nano|quick-answer|auto|default)(?:$|[-_/:.])/i;
const FLAGSHIP_PATTERN = /opus|pro|max|codex|reasoner|m4|glm-5\.[34]|kimi-k3|deepseek-v4|deepseek-r1|sonnet-4|gpt-5/i;

const CHARACTER_BASE_PRIORS: Record<ModelCharacterId, Partial<Record<ActionSkillId, number>>> = {
  claude: {
    task_decomposition: 78,
    greenfield_codegen: 76,
    surgical_edit: 79,
    visual_webgl_ui: 75,
    cli_test_verification: 73,
    blind_code_review: 79,
    visual_critique: 76,
    research_synthesis: 78,
  },
  gpt: {
    task_decomposition: 77,
    greenfield_codegen: 78,
    surgical_edit: 78,
    visual_webgl_ui: 75,
    cli_test_verification: 77,
    blind_code_review: 77,
    visual_critique: 76,
    research_synthesis: 76,
  },
  gemini: {
    task_decomposition: 76,
    greenfield_codegen: 75,
    surgical_edit: 74,
    visual_webgl_ui: 78,
    cli_test_verification: 74,
    blind_code_review: 75,
    visual_critique: 79,
    research_synthesis: 77,
  },
  minimax: {
    task_decomposition: 74,
    greenfield_codegen: 77,
    surgical_edit: 76,
    visual_webgl_ui: 77,
    cli_test_verification: 74,
    blind_code_review: 73,
    visual_critique: 75,
    research_synthesis: 74,
  },
  glm: {
    task_decomposition: 76,
    greenfield_codegen: 74,
    surgical_edit: 74,
    visual_webgl_ui: 75,
    cli_test_verification: 74,
    blind_code_review: 77,
    visual_critique: 77,
    research_synthesis: 75,
  },
  kimi: {
    task_decomposition: 76,
    greenfield_codegen: 75,
    surgical_edit: 75,
    visual_webgl_ui: 74,
    cli_test_verification: 75,
    blind_code_review: 77,
    visual_critique: 73,
    research_synthesis: 78,
  },
  deepseek: {
    task_decomposition: 76,
    greenfield_codegen: 75,
    surgical_edit: 76,
    visual_webgl_ui: 71,
    cli_test_verification: 75,
    blind_code_review: 78,
    visual_critique: 68,
    research_synthesis: 74,
  },
  qwen: {
    task_decomposition: 74,
    greenfield_codegen: 76,
    surgical_edit: 76,
    visual_webgl_ui: 74,
    cli_test_verification: 75,
    blind_code_review: 74,
    visual_critique: 73,
    research_synthesis: 74,
  },
  grok: {
    task_decomposition: 73,
    greenfield_codegen: 74,
    surgical_edit: 73,
    visual_webgl_ui: 72,
    cli_test_verification: 74,
    blind_code_review: 74,
    visual_critique: 73,
    research_synthesis: 75,
  },
  doubao: {
    task_decomposition: 72,
    greenfield_codegen: 72,
    surgical_edit: 72,
    visual_webgl_ui: 74,
    cli_test_verification: 72,
    blind_code_review: 71,
    visual_critique: 75,
    research_synthesis: 75,
  },
};

function clampScore(value: number, min = 5, max = 100): number {
  return Math.max(min, Math.min(max, Number(value.toFixed(1))));
}

export function isActionSkillId(value: unknown): value is ActionSkillId {
  return typeof value === 'string' && (ALL_ACTION_SKILLS as string[]).includes(value);
}

export function normalizeActionSkills(raw: unknown): ActionSkillId[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<ActionSkillId>();
  const out: ActionSkillId[] = [];
  for (const item of raw) {
    if (isActionSkillId(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function getCharacterSkillPrior(model: ModelConfig, skill: ActionSkillId): number {
  if (FIM_ONLY_PATTERN.test(model.modelId)) return 25;

  const character = resolveModelCharacter(model);
  let prior = (character && CHARACTER_BASE_PRIORS[character]?.[skill]) ?? 70;

  if (FLAGSHIP_PATTERN.test(model.modelId) || FLAGSHIP_PATTERN.test(model.name)) {
    prior += 3;
  }
  if (SMALL_OR_LITE_PATTERN.test(model.modelId)) {
    prior -= skill === 'cli_test_verification' ? 4 : 10;
  }

  if (model.capabilities.reasoning) {
    if (skill === 'task_decomposition' || skill === 'blind_code_review' || skill === 'surgical_edit') {
      prior += 3;
    }
  } else if (skill === 'task_decomposition' || skill === 'blind_code_review') {
    prior -= 4;
  }

  if (!model.capabilities.toolCalls) {
    if (
      skill === 'greenfield_codegen' ||
      skill === 'surgical_edit' ||
      skill === 'visual_webgl_ui' ||
      skill === 'cli_test_verification'
    ) {
      prior = Math.min(prior, 35);
    }
  }

  if (skill === 'visual_critique') {
    if (model.capabilities.vision) {
      prior += 4;
    } else {
      prior = Math.min(prior, 30);
    }
  }

  if (model.effectiveContextTokens >= 128000) {
    prior += 1;
  } else if (model.effectiveContextTokens > 0 && model.effectiveContextTokens < 32000) {
    prior -= 4;
  }

  return clampScore(prior, 25, 84);
}

export function inferTaskRequiredSkills(
  mode: WorkMode,
  text: string,
  slotId: AnatomicalSlotId,
): ActionSkillId[] {
  if (slotId === 'head' || slotId === 'chest' || slotId === 'throat') {
    return ['task_decomposition'];
  }
  if (slotId === 'torso') {
    return ['blind_code_review'];
  }
  if (slotId === 'eyes') {
    return ['visual_critique'];
  }
  if (slotId === 'legs') {
    return ['cli_test_verification'];
  }

  if (mode === 'shangyang') {
    return ['research_synthesis'];
  }

  const skills: ActionSkillId[] = [];
  const lower = text.toLowerCase();
  const isVisual =
    /three\.?js|webgl|canvas|shader|着色器|3d|场景|动画|界面|页面|前端|样式|css|html|react|ui|svg|图表|海报/i.test(
      lower,
    );
  const isSurgical =
    /修复|修补|报错|崩溃|bug|fix|refactor|重构|优化|排查|修改|调整|兼容|regression|patch/i.test(
      lower,
    );
  const isGreenfield =
    /创建|新建|搭建|构建|制作|从零|实现一个|开发一个|build|create|scaffold|implement/i.test(
      lower,
    );

  if (isVisual) skills.push('visual_webgl_ui');
  if (isSurgical && !isGreenfield) {
    skills.push('surgical_edit');
  } else if (isGreenfield) {
    skills.push('greenfield_codegen');
  } else if (isSurgical) {
    skills.push('surgical_edit');
  }

  if (skills.length === 0) {
    skills.push('greenfield_codegen');
  }
  return skills.slice(0, 2);
}

export interface ExecutedToolTelemetry {
  name: string;
  context?: string;
  completedSeq?: number;
  path?: string;
  status: 'done' | 'error' | 'blocked';
}

export interface ExecutedSkillInferenceInput {
  mode: WorkMode;
  slotId: AnatomicalSlotId;
  roleKind: 'coordinator' | 'planner' | 'executor' | 'verifier' | 'reviewer' | 'supervisor';
  promptText: string;
  toolCalls: ExecutedToolTelemetry[];
  touchedFiles: string[];
  isRework?: boolean;
  hasDeliverable?: boolean;
  explicitSkills?: ActionSkillId[];
}

export function inferExecutedActionSkills(input: ExecutedSkillInferenceInput): ActionSkillId[] {
  const {
    mode,
    slotId,
    roleKind,
    promptText,
    toolCalls,
    touchedFiles,
    isRework,
    hasDeliverable,
    explicitSkills,
  } = input;

  if (roleKind === 'coordinator' || roleKind === 'planner') return ['task_decomposition'];
  if (roleKind === 'reviewer') return ['blind_code_review'];
  if (roleKind === 'supervisor') return ['visual_critique'];
  if (roleKind === 'verifier') return ['cli_test_verification'];

  const skills = new Set<ActionSkillId>(explicitSkills ?? []);
  const writeCount = toolCalls.filter((t) => t.name === 'write_file').length;
  const editCount = toolCalls.filter((t) => t.name === 'edit_file').length;
  const webInspectCount = toolCalls.filter((t) => t.name === 'inspect_webpage').length;
  const researchCount = toolCalls.filter(
    (t) => t.name === 'fetch_url' || t.name === 'write_deliverable',
  ).length;
  const visualFileTouched = touchedFiles.some((f) =>
    /\.(?:html|css|scss|tsx|jsx|svg|glsl|vert|frag)$/i.test(f),
  );

  if (mode === 'shangyang' || hasDeliverable || researchCount > 0) {
    skills.add('research_synthesis');
  }
  if (
    webInspectCount > 0 ||
    visualFileTouched ||
    /three\.?js|webgl|canvas|shader|3d|前端|页面/i.test(promptText)
  ) {
    skills.add('visual_webgl_ui');
  }
  if (isRework || editCount > writeCount) {
    skills.add('surgical_edit');
  } else if (writeCount > 0) {
    skills.add('greenfield_codegen');
  }

  if (skills.size === 0) {
    for (const inferred of inferTaskRequiredSkills(mode, promptText, slotId)) {
      skills.add(inferred);
    }
  }
  return [...skills].slice(0, 2);
}

export interface ObjectiveScoreInput {
  roleKind: 'coordinator' | 'planner' | 'executor' | 'verifier' | 'reviewer' | 'supervisor';
  usedRealApi: boolean;
  passedOverall: boolean;
  convergedWave: number | null; // 1 = first pass, 2..4 = rework pass, null = unresolved
  anyBlocked?: boolean;
  planningError?: boolean;
  toolCalls: ExecutedToolTelemetry[];
  reasoningOnlyNudges?: number;
  repeatErrorLoops?: number;
  // Reviewer / supervisor specific
  reviewerPassed?: boolean;
  reviewerFormatValid?: boolean;
  caughtBlockersLaterFixed?: boolean;
  legsFailed?: boolean;
  eyesFailed?: boolean;
  visualRubricScore?: number;
  // Verifier specific
  verifierRanCheck?: boolean;
  verifierConsistent?: boolean;
  // Efficiency
  tokens?: number;
  latencyMs?: number;
  costCny?: number | null;
}

// Totals describe a whole executor wave. Repeated prompt tokens are billed input,
// not generation throughput. Soft budgets keep long but productive waves eligible.
function executionPenalty(latencyMs: number, tokens: number, costCny: number): number {
  const over = (value: number, budget: number) => Math.log2(Math.max(1, value / budget));
  return Math.min(16, 8 * over(latencyMs, 360_000)) +
    Math.min(14, 6 * over(tokens, 500_000)) +
    Math.min(4, 2 * over(costCny, 1));
}

export function computeObjectiveActionScore(input: ObjectiveScoreInput): {
  score: number;
  toolSuccessRate: number;
  reason: string;
} {
  if (!input.usedRealApi) {
    return { score: 15, toolSuccessRate: 0, reason: '未成功获得模型响应' };
  }

  const totalTools = input.toolCalls.length;
  const doneTools = input.toolCalls.filter((t) => t.status === 'done').length;
  const toolSuccessRate = totalTools > 0 ? doneTools / totalTools : 1;

  const nudges = input.reasoningOnlyNudges ?? 0;
  const repeatLoops = input.repeatErrorLoops ?? 0;
  const toolReliability = Math.max(
    0,
    Math.min(100, 100 * toolSuccessRate - 15 * nudges - 20 * repeatLoops),
  );

  let outcomeQuality = 65;
  let reason = '完成本轮动作';

  if (input.roleKind === 'executor') {
    if (input.anyBlocked) {
      outcomeQuality = 30;
      reason = '执行触发权限拦截未完成';
    } else if (input.passedOverall && input.convergedWave === 1) {
      outcomeQuality = 100;
      reason = '第 1 波一次通过验证与审查';
    } else if (input.passedOverall && input.convergedWave === 2) {
      outcomeQuality = 72;
      reason = '第 2 波返工后收敛通过';
    } else if (input.passedOverall && input.convergedWave && input.convergedWave >= 3) {
      outcomeQuality = 48;
      reason = `第 ${input.convergedWave} 波返工后通过`;
    } else {
      outcomeQuality = 15;
      reason = '多轮返工后仍有阻塞项未通过';
    }
    if (
      !input.anyBlocked &&
      typeof input.visualRubricScore === 'number' &&
      Number.isFinite(input.visualRubricScore) &&
      input.visualRubricScore > 0
    ) {
      const rubric = Math.round(input.visualRubricScore);
      if (input.passedOverall) {
        outcomeQuality = Math.max(outcomeQuality, Math.min(98, rubric));
        reason = `第 ${input.convergedWave ?? 1} 波收敛通过（视觉评分 ${rubric}/100）`;
      } else if (rubric >= 70) {
        outcomeQuality = Math.round(Math.max(45, Math.min(86, rubric - 6)));
        reason = `多波精修达到视觉评分 ${rubric}/100`;
      }
    }
  } else if (input.roleKind === 'reviewer' || input.roleKind === 'supervisor') {
    const formatValid = input.reviewerFormatValid !== false;
    const falsePass =
      input.reviewerPassed === true &&
      (Boolean(input.legsFailed) ||
        (input.roleKind === 'reviewer' && Boolean(input.eyesFailed)));
    if (falsePass) {
      outcomeQuality = Math.max(10, (formatValid ? 85 : 60) - 45);
      reason = '审查判通过但客观验证或视觉监督失败（漏检扣分）';
    } else if (input.caughtBlockersLaterFixed) {
      outcomeQuality = formatValid ? 100 : 80;
      reason = '精准发现阻塞缺陷并推动返工转绿';
    } else {
      outcomeQuality = formatValid ? 85 : 62;
      reason = formatValid ? '独立审查结论与客观证据一致' : '审查输出缺少标准结构化结论';
    }
  } else if (input.roleKind === 'verifier') {
    if (input.verifierRanCheck && input.verifierConsistent !== false) {
      outcomeQuality = 90;
      reason = '执行真实校验命令并给出客观结论';
    } else if (input.verifierRanCheck) {
      outcomeQuality = 60;
      reason = '执行校验但结论一致性不足';
    } else {
      outcomeQuality = 35;
      reason = '未调用真实工具完成校验';
    }
  } else {
    // coordinator / planner
    const planBase = input.planningError ? 10 : 50;
    const convergeBonus = input.passedOverall
      ? input.convergedWave === 1
        ? 50
        : 30
      : 0;
    outcomeQuality = planBase + convergeBonus;
    reason = input.planningError
      ? '计划结构解析失败'
      : input.passedOverall
        ? `规划清晰且全队于第 ${input.convergedWave ?? 1} 波通过`
        : '已完成规划但下游未能全部通过验收';
  }

  // Efficiency component (20%): latency + token throughput + cost
  const latencyMs = Math.max(1, input.latencyMs ?? 3000);
  const tokens = Math.max(0, input.tokens ?? 0);
  const tokPerSec = tokens > 0 ? tokens / (latencyMs / 1000) : 25;
  let speedScore = 70;
  if (tokPerSec >= 45 || latencyMs <= 2500) speedScore = 92;
  else if (tokPerSec >= 20 || latencyMs <= 8000) speedScore = 78;
  else if (latencyMs >= 45000) speedScore = 45;

  let costScore = 80;
  if (typeof input.costCny === 'number') {
    if (input.costCny <= 0.05) costScore = 95;
    else if (input.costCny <= 0.3) costScore = 82;
    else if (input.costCny <= 1.0) costScore = 68;
    else costScore = 50;
  }
  if (input.roleKind === 'executor') {
    const penalty = executionPenalty(latencyMs, tokens, input.costCny ?? 0);
    speedScore = Math.max(0, 92 - 3 * penalty);
    if (penalty > 0) reason += `（耗时 ${Math.round(latencyMs / 1000)}s，${tokens} token）`;
  }
  const efficiency = 0.6 * speedScore + 0.4 * costScore;

  const rawScore = 0.55 * outcomeQuality + 0.25 * toolReliability + 0.2 * efficiency;
  return {
    score: clampScore(rawScore, 5, 100),
    toolSuccessRate: Number(toolSuccessRate.toFixed(3)),
    reason,
  };
}

export interface FuseSkillScoreParams {
  existing?: ActionSkillScore;
  prior: number;
  objectiveScore: number;
  llmReviewScore: number | null;
  toolSuccessRate: number;
  latencyMs: number;
  tokens?: number;
  costCny: number;
  reason: string;
  timestamp: string;
  skillId: ActionSkillId;
}

export function fuseAndSmoothSkillScore(params: FuseSkillScoreParams): {
  finalTurnScore: number;
  next: ActionSkillScore;
} {
  const {
    existing,
    prior,
    objectiveScore,
    llmReviewScore,
    toolSuccessRate,
    latencyMs,
    costCny,
    reason,
    timestamp,
    skillId,
  } = params;

  const clampedObj = clampScore(objectiveScore, 5, 100);
  const clampedLlm =
    typeof llmReviewScore === 'number' && Number.isFinite(llmReviewScore)
      ? clampScore(llmReviewScore, 0, 100)
      : null;

  const finalTurnScore = clampScore(
    clampedLlm !== null
      ? OBJECTIVE_WEIGHT * clampedObj + LLM_REVIEW_WEIGHT * clampedLlm
      : clampedObj,
    5,
    100,
  );

  const prevWeight = existing?.effectiveWeight ?? 0;
  const prevObsSum = existing
    ? existing.score * (PRIOR_WEIGHT_N0 + prevWeight) - PRIOR_WEIGHT_N0 * prior
    : 0;

  const nextWeight = Number((prevWeight * EMA_DECAY_GAMMA + 1).toFixed(6));
  const nextObsSum = prevObsSum * EMA_DECAY_GAMMA + finalTurnScore;
  const nextScore = clampScore(
    (PRIOR_WEIGHT_N0 * prior + nextObsSum) / (PRIOR_WEIGHT_N0 + nextWeight),
    5,
    100,
  );

  const prevSamples = existing?.sampleCount ?? 0;
  const alpha = prevSamples === 0 ? 1 : 0.35;
  const avgToolSuccess = Number(
    (
      (existing?.avgToolSuccess ?? toolSuccessRate) * (1 - alpha) +
      toolSuccessRate * alpha
    ).toFixed(3),
  );
  const avgLatencyMs = Math.round(
    (existing?.avgLatencyMs ?? latencyMs) * (1 - alpha) + latencyMs * alpha,
  );
  const avgCostCny = Number(
    ((existing?.avgCostCny ?? costCny) * (1 - alpha) + costCny * alpha).toFixed(6),
  );

  return {
    finalTurnScore,
    next: {
      skillId,
      score: nextScore,
      sampleCount: prevSamples + 1,
      effectiveWeight: nextWeight,
      avgToolSuccess,
      avgLatencyMs,
      avgTokens: params.tokens === undefined ? existing?.avgTokens : Math.round(
        (existing?.avgTokens ?? params.tokens) * (1 - alpha) + params.tokens * alpha,
      ),
      avgCostCny,
      lastObjectiveScore: clampedObj,
      lastLlmReviewScore: clampedLlm,
      lastReason: reason,
      updatedAt: timestamp,
    },
  };
}

export interface RankModelsParams {
  pool: ModelConfig[];
  rawScores: Record<string, Partial<Record<ActionSkillId, ActionSkillScore>>>;
  requiredSkills: ActionSkillId[];
  slotId?: AnatomicalSlotId;
  primaryExecutorModel?: ModelConfig | null;
  enableExploration?: boolean;
  excludeModelIds?: Set<string>;
}

export interface RankedModelCandidate {
  model: ModelConfig;
  matchScore: number;
  characterId: ModelCharacterId | null;
  matchedSkills: ActionSkillId[];
  executionPenalty: number;
  reason: string;
}

export function rankModelsForSlotOrSkills(params: RankModelsParams): RankedModelCandidate[] {
  const {
    pool,
    rawScores,
    requiredSkills,
    slotId,
    primaryExecutorModel,
    enableExploration = false,
    excludeModelIds,
  } = params;

  const skills = requiredSkills.length > 0 ? requiredSkills : (['greenfield_codegen'] as ActionSkillId[]);
  const primaryChar = resolveModelCharacter(primaryExecutorModel);
  const filteredPool = pool.filter(
    (m) => !FIM_ONLY_PATTERN.test(m.modelId) && !(excludeModelIds && excludeModelIds.has(m.id)),
  );
  const distinctChars = new Set(
    filteredPool.map((m) => resolveModelCharacter(m)).filter((c): c is ModelCharacterId => c !== null),
  );

  const ranked = filteredPool.map((model): RankedModelCandidate => {
    const modelScores = rawScores[model.id] ?? {};
    const characterId = resolveModelCharacter(model);
    let skillSum = 0;
    let minSamples = Number.POSITIVE_INFINITY;
    const skillNotes: string[] = [];

    for (const skill of skills) {
      const recorded = modelScores[skill];
      const val = recorded ? recorded.score : getCharacterSkillPrior(model, skill);
      const n = recorded?.sampleCount ?? 0;
      skillSum += val;
      if (n < minSamples) minSamples = n;
      skillNotes.push(`${ACTION_SKILL_SHORT_LABELS[skill]} ${Math.round(val)}分${n > 0 ? `(${n}次)` : ''}`);
    }
    if (!Number.isFinite(minSamples)) minSamples = 0;

    let score = skillSum / skills.length;
    const notes = [...skillNotes];

    const executor = slotId === 'right_arm' || slotId === 'left_arm' ||
      (!slotId && skills.some(s => ['greenfield_codegen', 'surgical_edit', 'visual_webgl_ui'].includes(s)));
    const measurements = skills.map(s => modelScores[s]).filter((s): s is ActionSkillScore => Boolean(s?.sampleCount));
    const penalty = executor && measurements.length
      ? measurements.reduce((sum, s) => sum + executionPenalty(s.avgLatencyMs, s.avgTokens ?? 0, s.avgCostCny), 0) / measurements.length
      : 0;
    if (penalty > 0) {
      score -= penalty;
      notes.unshift(`耗时与用量扣 ${penalty.toFixed(1)} 分`);
    }

    if ((slotId === 'eyes' || skills.includes('visual_critique')) && !model.capabilities.vision) {
      score -= 60;
      notes.push('缺少视觉能力');
    }
    if (
      (slotId === 'right_arm' ||
        slotId === 'left_arm' ||
        slotId === 'legs' ||
        skills.includes('greenfield_codegen') ||
        skills.includes('surgical_edit') ||
        skills.includes('cli_test_verification')) &&
      !model.capabilities.toolCalls
    ) {
      score -= 50;
      notes.push('缺少工具调用能力');
    }

    // Cross-character anti-echo-chamber diversity penalty for blind review & visual supervision
    if ((slotId === 'torso' || slotId === 'eyes') && primaryExecutorModel && filteredPool.length > 1) {
      if (model.id === primaryExecutorModel.id) {
        score -= 22;
      } else if (primaryChar && characterId && characterId === primaryChar && distinctChars.size > 1) {
        score -= 18;
      } else if (primaryChar && characterId && characterId !== primaryChar) {
        notes.push('异构交叉视角');
      }
    }

    // Controlled UCB exploration bonus on secondary slots
    if (enableExploration) {
      const ucb = 6 / Math.sqrt(minSamples + 1);
      score += ucb;
      if (minSamples === 0) notes.push('新模型探索加权');
    }

    return {
      model,
      matchScore: clampScore(score, 0, 100),
      characterId,
      matchedSkills: skills,
      executionPenalty: penalty,
      reason: notes.slice(0, 3).join(' · '),
    };
  });

  return ranked.sort((a, b) => b.matchScore - a.matchScore);
}

export function buildModelSkillSummaries(
  models: ModelConfig[],
  rawScores: Record<string, Partial<Record<ActionSkillId, ActionSkillScore>>>,
): ModelSkillSummary[] {
  return models.map((model) => {
    const stored = rawScores[model.id] ?? {};
    const skills: Partial<Record<ActionSkillId, ActionSkillScore>> = {};
    let totalSamples = 0;
    let measuredWeightedScore = 0;
    let measuredToolSum = 0;
    let measuredSkillCount = 0;
    let priorSum = 0;

    for (const skillId of ALL_ACTION_SKILLS) {
      const existing = stored[skillId];
      if (existing && existing.sampleCount > 0) {
        skills[skillId] = existing;
        totalSamples += existing.sampleCount;
        measuredWeightedScore += existing.score * existing.sampleCount;
        measuredToolSum += existing.avgToolSuccess * existing.sampleCount;
        measuredSkillCount += 1;
      } else {
        const prior = getCharacterSkillPrior(model, skillId);
        priorSum += prior;
        skills[skillId] = {
          skillId,
          score: prior,
          sampleCount: 0,
          effectiveWeight: 0,
          avgToolSuccess: 1,
          avgLatencyMs: model.benchLatencyMs || 0,
          avgCostCny: 0,
          updatedAt: '',
        };
      }
    }

    const overallScore =
      totalSamples > 0
        ? clampScore(measuredWeightedScore / totalSamples, 5, 100)
        : clampScore(priorSum / ALL_ACTION_SKILLS.length, 5, 100);
    const avgToolSuccess =
      totalSamples > 0 ? Number((measuredToolSum / totalSamples).toFixed(3)) : 1;

    const topSkills = ALL_ACTION_SKILLS.map((skillId) => {
      const entry = skills[skillId]!;
      return {
        skillId,
        label: ACTION_SKILL_SHORT_LABELS[skillId],
        score: entry.score,
        sampleCount: entry.sampleCount,
      };
    })
      .sort((a, b) => {
        if (measuredSkillCount > 0 && (a.sampleCount > 0) !== (b.sampleCount > 0)) {
          return a.sampleCount > 0 ? -1 : 1;
        }
        return b.score - a.score;
      })
      .slice(0, 2);

    return {
      modelId: model.id,
      modelName: model.name,
      providerName: model.providerName,
      characterId: resolveModelCharacter(model),
      overallScore,
      totalSamples,
      avgToolSuccess,
      skills,
      topSkills,
    };
  });
}

export interface CoordinatorMetaEvaluation {
  roleKey: string;
  score: number;
  lesson: string;
}

export function parseCoordinatorMetaReview(rawText: string): CoordinatorMetaEvaluation[] | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const tryExtract = (candidate: string): CoordinatorMetaEvaluation[] | null => {
    try {
      const parsed = JSON.parse(candidate) as { evaluations?: unknown };
      if (!parsed || !Array.isArray(parsed.evaluations)) return null;
      const results: CoordinatorMetaEvaluation[] = [];
      for (const entry of parsed.evaluations) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as { roleKey?: unknown; score?: unknown; lesson?: unknown };
        const roleKey = typeof rec.roleKey === 'string' ? rec.roleKey.trim() : '';
        const score = typeof rec.score === 'number' && Number.isFinite(rec.score) ? rec.score : NaN;
        if (!roleKey || Number.isNaN(score)) continue;
        results.push({
          roleKey,
          score: clampScore(score, 0, 100),
          lesson: typeof rec.lesson === 'string' ? rec.lesson.trim().slice(0, 240) : '',
        });
      }
      return results.length > 0 ? results : null;
    } catch {
      return null;
    }
  };

  const direct = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const directParsed = tryExtract(direct);
  if (directParsed) return directParsed;

  const fenced = trimmed.match(/```(?:json)?\s*(\{[\s\S]*?"evaluations"[\s\S]*?\})\s*```/i);
  if (fenced?.[1]) {
    const fencedParsed = tryExtract(fenced[1]);
    if (fencedParsed) return fencedParsed;
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryExtract(trimmed.slice(firstBrace, lastBrace + 1));
  }
  return null;
}
