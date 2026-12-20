import { ANATOMICAL_SLOTS } from '../../src/data/anatomicalSlots';
// Frozen v1 heuristics for historical replay only. The live workflow has a
// versioned contract and must never import these request-text classifiers.
import type { TaskRecord, ModelConfig, WorkMode, AnatomicalSlotId, ActionSkillId } from '../../src/types/domain';
import { clarificationBoundary } from '../../server/routing';

export const ASSIGNMENT_TOPIC =
  /分工|换(?:个)?模型|分配.{0,12}模型|(?:选择|挑选|切换|调整|换成|改用|交给).{0,16}模型|哪些模型|\b(?:reassign|switch models?|(?:change|update|adjust).{0,20}(?:assignments|roles)|(?:select|choose|assign).{0,20}models?)\b/i;

export const FIM_ONLY_PATTERN = /codewise|completion|embed|rerank|whisper|asr|tts/i;
export const MAX_DYNAMIC_ROLES_PER_TURN = 4;

// A follow-up without a provider restriction inherits the most recent
// explicit one. Multiple distinct restrictions in one turn are ambiguous.
export function extractProviderConstraint(userText: string): string | null {
  for (const turn of userText.split(clarificationBoundary).reverse()) {
    const names = new Set<string>();
    for (const rule of [
      /(?:只|仅)(?:能|可|准)?(?:选择|选用|使用|用|挑|选)\s*([a-z0-9_.-]{1,64})\s*(?:目录|服务商|网关|(?:下|里|的)(?:的)?模型|provider)/gi,
      /(?:只|仅)(?:能|可|准)?(?:选择|选用|使用|用|挑|选)\s*([\p{Script=Han}a-z0-9_.-]{1,64}?)\s*(?:的)?(?:服务商|网关)/giu,
      /(?:只|仅)(?:能|可|准)?(?:选择|选用|使用|用|挑|选)\s*(?:服务商|网关)\s*[:：]?\s*([a-z0-9_.-]{1,64})/gi,
      /\b(?:only\s+(?:use|select|choose)|(?:use|select|choose)\s+only)\s+(?:the\s+)?(?!the\b|provider\b|gateway\b)([a-z0-9_.-]{1,64})\b(?=\s+(?:provider|gateway|models?)\b|\s*(?:$|[.。!！,，;；\n]))/gi,
      /\b(?:only\s+(?:use|select|choose)|(?:use|select|choose)\s+only)\s+(?:the\s+)?(?:provider|gateway)\s+([a-z0-9_.-]{1,64})\b/gi,
    ]) for (const match of turn.matchAll(rule)) names.add(match[1].toLowerCase());
    if (names.size > 1) throw new Error('同次说明指定了多个唯一服务商，请明确使用哪一家。未发送需求');
    if (names.size) return [...names][0];
  }
  return null;
}

export function filterModelsByProviderConstraint(
  models: ModelConfig[],
  providerConstraint: string | null,
): ModelConfig[] {
  if (!providerConstraint) return models;
  const ids = models.filter(m => m.providerId.toLowerCase() === providerConstraint);
  if (ids.length) return ids;
  const exact = models.filter(m => m.providerName.toLowerCase() === providerConstraint);
  const matched = exact.length ? exact : models.filter(m => m.providerId.toLowerCase().includes(providerConstraint)
    || m.providerName.toLowerCase().includes(providerConstraint));
  if (new Set(matched.map(m => m.providerId)).size > 1)
    throw new Error('服务商名称匹配多个不同连接，请指定完整名称。未发送需求');
  // A unique substring is still a different provider. Ambiguity diagnostics
  // above can help the user, but only an exact id or name can authorize data.
  return exact;
}

export function extractExcludedExecutorPattern(userText: string): RegExp | null {
  const families = new Set<string>();
  const re =
    /(?:别用|不要用|不用|禁用|排除|避开|勿用)\s*(deepseek|minimax-m2\.7|qwen|doubao|grok|kimi|glm)(?:\s*(?:当|做|作为)?\s*(?:主执行|执行|模型))?/gi;
  for (const m of userText.matchAll(re)) {
    if (m[1]) families.add(m[1].toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  }
  const enRe = /\b(?:do\s+not\s+use|don't\s+use|no|avoid|exclude)\s+(deepseek|minimax-m2\.7|qwen|doubao|grok|kimi|glm)\b/gi;
  for (const m of userText.matchAll(enRe)) {
    if (m[1]) families.add(m[1].toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  }
  if (families.size === 0) return null;
  return new RegExp([...families].join('|'), 'i');
}

export function filterExecutorPool(
  models: ModelConfig[],
  excludedPattern: RegExp | null,
): ModelConfig[] {
  if (!excludedPattern) return models;
  const filtered = models.filter(
    (m) => !excludedPattern.test(m.id) && !excludedPattern.test(m.modelId) && !excludedPattern.test(m.name),
  );
  return filtered.length > 0 ? filtered : models;
}

export function getFoundationalSpec(task: TaskRecord): string {
  const userMessages = task.stream
    .filter((item) => item.seq >= (task.projectStartSeq ?? 0) && item.kind === 'user' && item.content?.trim())
    .map((item) => item.content!.trim());
  if (userMessages.length === 0) return '';

  const substantive =
    userMessages.find((m) => m.length >= 120) ??
    userMessages.find((m) => m.length >= 40 && !ASSIGNMENT_TOPIC.test(m)) ??
    userMessages[0];

  return substantive;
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

export function explicitlyAssigned(text: string, slotId: AnatomicalSlotId, model: ModelConfig): boolean {
  const slot = ANATOMICAL_SLOTS.find(s => s.id === slotId)!;
  const roles = [slot.id, slot.roleTitle, slot.shangyangRoleTitle, slot.anatomyLabel];
  const names = [model.id, model.name, model.modelId].map(name => name.toLowerCase());
  return text.toLowerCase().split(/[，,。；;\n]/).some(clause =>
    roles.some(role => role && clause.includes(role)) &&
    names.some(name => name && clause.includes(name)) &&
    /指定|锁定|固定|担任|负责|选|用|换|切|给|设为|[:：=]|assign|use|switch|pin/.test(clause) &&
    !/不要|别|不(?:再|用|选|换|得|要)|禁用|排除|避免|禁止|never|avoid|don't|do not/.test(clause),
  );
}

export function resolveModelFromPool(
  ref: string | undefined,
  pool: ModelConfig[],
): ModelConfig | null {
  if (!ref?.trim()) return null;
  const clean = ref.trim();
  const lower = clean.toLowerCase();
  return (
    pool.find((m) => m.id === clean) ??
    pool.find((m) => m.id.toLowerCase() === lower) ??
    pool.find((m) => m.modelId.toLowerCase() === lower) ??
    pool.find((m) => m.name.toLowerCase() === lower) ??
    pool.find((m) => m.id.toLowerCase().endsWith(`:${lower}`)) ??
    null
  );
}

const SHELL_COMMAND_START =
  /^(?:pnpm|npm|npx|yarn|bun|node|tsx|ts-node|tsc|vitest|jest|pytest|python3?|cargo|go|make|cmake|git|gh|echo|ls|pwd|cat|head|tail|grep|rg|find|curl|wget|sh|bash|zsh|rm|mkdir|cp|mv|touch|chmod|docker)\b/i;

export function extractExplicitUserCommand(
  userText: string,
  modelNames?: ReadonlySet<string>,
): string | null {
  const withoutCodeBlocks = userText.replace(/```[\s\S]*?```/g, ' ');

  for (const match of withoutCodeBlocks.matchAll(/`([^`\n]{2,160})`/g)) {
    const value = match[1].trim();
    if (!value) continue;
    if (modelNames?.has(value.toLowerCase())) continue;
    if (SHELL_COMMAND_START.test(value)) return value;
  }

  const naturalRun = withoutCodeBlocks.match(
    /(?:运行|执行|run)\s+((?:pnpm|npm|npx|node|tsx|tsc|vitest|pytest|python3?|cargo|go|git|echo|curl|rm)\b[^\n;，。]+)/i,
  );
  if (naturalRun?.[1]) {
    return naturalRun[1].trim();
  }

  const patterns: RegExp[] = [
    /\b(pnpm\s+(?:test|build|add\s+\S+|install\b[^\n;，。]*))/i,
    /\b(npm\s+(?:test|run\s+\S+|install\s+\S+))/i,
    /\b(git\s+(?:status(?:\s+-sb)?|diff(?:\s+--stat)?|log\s+-n\s*\d+[^\n;，。]*|push[^\n;，。]*|branch[^\n;，。]*))/i,
    /\b(tsc\s+--noEmit)/i,
    /\b(curl\s+[^\s，。]+)/i,
    /\b(echo\s+[^\n;，。]+)/i,
    /\b(rm\s+-rf\s+[^\s，。]+)/i,
  ];
  for (const re of patterns) {
    const m = withoutCodeBlocks.match(re);
    if (m?.[1]) return m[1].trim();
  }
  return null;
}
