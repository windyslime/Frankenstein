import type { ActionSkillId, ModelConfig } from '../types/domain';

export type ModelCharacterId =
  | 'deepseek'
  | 'claude'
  | 'gpt'
  | 'gemini'
  | 'glm'
  | 'grok'
  | 'qwen'
  | 'kimi'
  | 'minimax'
  | 'doubao';

export const MODEL_CHARACTER_LABELS: Record<ModelCharacterId, string> = {
  deepseek: 'DeepSeek',
  claude: 'Claude',
  gpt: 'GPT',
  gemini: 'Gemini',
  glm: 'GLM',
  grok: 'Grok',
  qwen: 'Qwen',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  doubao: '豆包',
};

export const ALL_ACTION_SKILLS: ActionSkillId[] = [
  'task_decomposition',
  'greenfield_codegen',
  'surgical_edit',
  'visual_webgl_ui',
  'cli_test_verification',
  'blind_code_review',
  'visual_critique',
  'research_synthesis',
];

export const ACTION_SKILL_LABELS: Record<ActionSkillId, string> = {
  task_decomposition: '拆解与架构规划',
  greenfield_codegen: '从零构建代码',
  surgical_edit: '精准修改与返工',
  visual_webgl_ui: '前端与 3D 视觉',
  cli_test_verification: '命令行与测试校验',
  blind_code_review: '独立代码盲审',
  visual_critique: '多模态视觉挑刺',
  research_synthesis: '调研检索与写作',
};

export const ACTION_SKILL_SHORT_LABELS: Record<ActionSkillId, string> = {
  task_decomposition: '拆解规划',
  greenfield_codegen: '新建代码',
  surgical_edit: '精准改码',
  visual_webgl_ui: '前端/3D',
  cli_test_verification: '测试校验',
  blind_code_review: '代码盲审',
  visual_critique: '视觉挑刺',
  research_synthesis: '调研写作',
};

const NAME_PATTERNS: readonly [ModelCharacterId, RegExp][] = [
  ['deepseek', /deep[\s_-]*seek|深度求索/i],
  ['claude', /claude|克劳德/i],
  ['gpt', /(?:^|[^a-z])(?:gpt|chatgpt|codex|openai)(?=$|[^a-z])|(?:^|[\s/:])o[134](?:$|[\s.-])/i],
  ['gemini', /gemini|双子座/i],
  ['glm', /(?:chat[\s_-]*)?glm|智谱|zhipu/i],
  ['grok', /grok/i],
  ['qwen', /qwen|qwq|qvq|tongyi|通义|千问/i],
  ['kimi', /kimi|moonshot|月之暗面/i],
  ['minimax', /mini[\s_-]*max|abab|海螺/i],
  ['doubao', /dou[\s_-]*bao|豆包/i],
];

export function catalogCharacter(value: string): ModelCharacterId | null {
  // Ignore an aggregator/provider prefix such as openai/claude-opus-4.
  const modelName = value.split('/').at(-1) ?? value;
  return NAME_PATTERNS.find(([, pattern]) => pattern.test(modelName))?.[0] ?? null;
}

export function resolveModelCharacter(
  model: Pick<ModelConfig, 'name' | 'modelId'> | null | undefined,
): ModelCharacterId | null {
  if (!model) return null;
  return catalogCharacter(model.name) ?? catalogCharacter(model.modelId);
}
