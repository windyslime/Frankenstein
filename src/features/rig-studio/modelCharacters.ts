import deepseek from '../../../模型/01_DeepSeek_V7/model.glb?url';
import claude from '../../../模型/02_Claude_V3/model.glb?url';
import gpt from '../../../模型/03_GPT_V2/model.glb?url';
import gemini from '../../../模型/04_Gemini_V2/model.glb?url';
import glm from '../../../模型/05_GLM_V1/model.glb?url';
import grok from '../../../模型/06_Grok_V1/model.glb?url';
import qwen from '../../../模型/07_Qwen_V1/model.glb?url';
import kimi from '../../../模型/08_Kimi_V1/model.glb?url';
import minimax from '../../../模型/09_MiniMax_V2/model.glb?url';
import doubao from '../../../模型/10_豆包_V2/model.glb?url';
import deepseekPoster from '../../assets/model-characters/deepseek.webp';
import claudePoster from '../../assets/model-characters/claude.webp';
import gptPoster from '../../assets/model-characters/gpt.webp';
import geminiPoster from '../../assets/model-characters/gemini.webp';
import glmPoster from '../../assets/model-characters/glm.webp';
import grokPoster from '../../assets/model-characters/grok.webp';
import qwenPoster from '../../assets/model-characters/qwen.webp';
import kimiPoster from '../../assets/model-characters/kimi.webp';
import minimaxPoster from '../../assets/model-characters/minimax.webp';
import doubaoPoster from '../../assets/model-characters/doubao.webp';
import type { ModelConfig } from '../../types/domain';

export const MODEL_CHARACTERS = {
  deepseek: { url: deepseek, poster: deepseekPoster },
  claude: { url: claude, poster: claudePoster },
  gpt: { url: gpt, poster: gptPoster },
  gemini: { url: gemini, poster: geminiPoster },
  glm: { url: glm, poster: glmPoster },
  grok: { url: grok, poster: grokPoster },
  qwen: { url: qwen, poster: qwenPoster },
  kimi: { url: kimi, poster: kimiPoster },
  minimax: { url: minimax, poster: minimaxPoster },
  doubao: { url: doubao, poster: doubaoPoster },
} as const;

export type ModelCharacterId = keyof typeof MODEL_CHARACTERS;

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

function matchName(value: string): ModelCharacterId | null {
  // Ignore an aggregator/provider prefix such as openai/claude-opus-4.
  const modelName = value.split('/').at(-1) ?? value;
  return NAME_PATTERNS.find(([, pattern]) => pattern.test(modelName))?.[0] ?? null;
}

export function resolveModelCharacter(
  model: Pick<ModelConfig, 'name' | 'modelId'> | null | undefined,
): ModelCharacterId | null {
  if (!model) return null;
  return matchName(model.name) ?? matchName(model.modelId);
}
