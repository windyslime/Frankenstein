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
import type { ModelCharacterId } from '../../data/modelCharacters';
export {
  MODEL_CHARACTER_LABELS,
  resolveModelCharacter,
  type ModelCharacterId,
} from '../../data/modelCharacters';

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
} as const satisfies Record<ModelCharacterId, { url: string; poster: string }>;
