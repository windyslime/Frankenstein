import { isBeta } from './beta';
import { AnatomicalSlotId, AnatomicalSlotMeta, ModelConfig, RigPreset, RigSlotAssignment } from '../types/domain';

export const ANATOMICAL_SLOTS: AnatomicalSlotMeta[] = [
  {
    id: 'head',
    anatomyLabel: '头部',
    roleTitle: '主控',
    shangyangRoleTitle: '主控',
    side: 'left',
    typicalInput: '任务目标、各分工的产出、代码审查意见与测试结果',
    typicalOutput: '分配角色与模型、协调分歧、汇总最终结论',
    defaultConcurrency: 1,
  },
  {
    id: 'eyes',
    anatomyLabel: '眼部',
    roleTitle: '监督',
    shangyangRoleTitle: '监督',
    side: 'right',
    typicalInput: '任务目标、实时执行记录与工具调用请求',
    typicalOutput: '提前发现跑偏、死循环或卡住的环节',
    defaultConcurrency: 2,
  },
  {
    id: 'throat',
    anatomyLabel: '口部',
    roleTitle: '追问',
    shangyangRoleTitle: '追问',
    side: 'left',
    typicalInput: '你发来的初始需求与项目里的现有文件',
    typicalOutput: '把模糊点一个个问清楚，整理成可核对的需求和验收标准',
    defaultConcurrency: 1,
  },
  {
    id: 'chest',
    anatomyLabel: '胸部',
    roleTitle: '规划',
    shangyangRoleTitle: '规划',
    side: 'right',
    typicalInput: '需求说明、项目目录和当前可用的工具',
    typicalOutput: '拆分任务步骤、给出可对比的方案和风险提示',
    defaultConcurrency: 2,
  },
  {
    id: 'right_arm',
    anatomyLabel: '右手',
    roleTitle: '主执行',
    shangyangRoleTitle: '写内容',
    side: 'left',
    typicalInput: '领到的子任务、独立工作区和相关代码上下文',
    typicalOutput: '代码改动、报告正文或整理好的数据文件',
    defaultConcurrency: 2,
  },
  {
    id: 'left_arm',
    anatomyLabel: '左手',
    roleTitle: '并行执行',
    shangyangRoleTitle: '操作电脑',
    side: 'right',
    typicalInput: '并行子任务、测试编写要求或需要操作的网页/桌面窗口',
    typicalOutput: '回归测试、并行分支改动，或浏览器与本机软件操作结果',
    defaultConcurrency: 2,
  },
  {
    id: 'torso',
    anatomyLabel: '躯干',
    roleTitle: '代码审查',
    shangyangRoleTitle: '核对事实',
    side: 'left',
    typicalInput: '验收要求和改动代码（默认盲审，不看前面模型的自述）',
    typicalOutput: '按严重程度列出的问题清单与复现条件',
    defaultConcurrency: 2,
  },
  {
    id: 'legs',
    anatomyLabel: '双腿',
    roleTitle: '跑测试',
    shangyangRoleTitle: '验结果',
    side: 'right',
    typicalInput: '验收要求、项目测试命令和隔离工作区改动',
    typicalOutput: '真实命令日志、退出码和测试通过情况',
    defaultConcurrency: 1,
  },
];

export const SLOT_ORDER_LEFT: AnatomicalSlotId[] = ['head', 'throat', 'right_arm', 'torso'];
export const SLOT_ORDER_RIGHT: AnatomicalSlotId[] = ['eyes', 'chest', 'left_arm', 'legs'];

export const ASSEMBLY_PRESET_ID = 'from-scratch';
export const CUSTOM_PRESET_ID = 'custom';

export const DIRECT_FLASH_ID = isBeta ? '' : 'deepseek:deepseek-flash';
const glm = isBeta ? '' : 'workbuddy-gateway:glm-5.4';
const mini = isBeta ? '' : 'workbuddy-gateway:minimax-m4';
const role = (modelId: string) => ({ modelId, backupModelId: null, locked: false });
export const DEFAULT_RIG: RigPreset = {
  id: 'frankenstein-direct',
  name: isBeta ? '' : '三模型协作 · 直连 DeepSeek',
  mode: 'frankenstein',
  assignments: {
    head: role(DIRECT_FLASH_ID), right_arm: role(DIRECT_FLASH_ID), legs: role(DIRECT_FLASH_ID),
    eyes: role(glm), chest: role(glm), torso: role(glm),
    throat: role(mini), left_arm: role(mini),
  },
};

export const FLASH_RIG: RigPreset = {
  id: 'frankenstein-flash',
  name: isBeta ? '' : '纯 DeepSeek Flash · 直连协作',
  mode: 'frankenstein',
  assignments: Object.fromEntries(ANATOMICAL_SLOTS.map(({ id }) =>
    [id, { ...role(DIRECT_FLASH_ID), locked: true }])) as RigPreset['assignments'],
};

export const FREE_RIG: RigPreset = {
  id: 'frankenstein-hy4',
  name: 'HY4 Flash · 仅免费通道',
  mode: 'frankenstein',
  assignments: Object.fromEntries(ANATOMICAL_SLOTS.map(({ id }) =>
    [id, { ...role(['workbuddy-gateway','hy4flash-free'].join(':')), locked: true }])) as RigPreset['assignments'],
};

export const RIG_PRESETS: RigPreset[] = isBeta ? [] : [
  {
    id: 'frankenstein-octacore',
    name: '弗兰肯斯坦 · 多模型组合',
    mode: 'frankenstein',
    assignments: {
      head: { modelId: 'claude-opus-4-6', backupModelId: 'gpt-5-2-codex', locked: true },
      eyes: { modelId: 'deepseek-chat', backupModelId: 'minimax-m4', locked: false },
      throat: { modelId: 'minimax-m4', backupModelId: 'glm-5', locked: false },
      chest: { modelId: 'glm-5', backupModelId: 'deepseek-reasoner', locked: false },
      right_arm: { modelId: 'gpt-5-2-codex', backupModelId: 'qwen3-max-coder', locked: false },
      left_arm: { modelId: 'qwen3-max-coder', backupModelId: 'codex-local-cli', locked: false },
      torso: { modelId: 'deepseek-reasoner', backupModelId: 'claude-opus-4-6', locked: true },
      legs: { modelId: 'codex-local-cli', backupModelId: 'gpt-5-2-codex', locked: true },
    },
  },
  {
    id: 'dual-planner-ablation',
    name: '双方案交叉审查',
    mode: 'frankenstein',
    assignments: {
      head: { modelId: 'gpt-5-2-codex', backupModelId: 'claude-opus-4-6', locked: true },
      eyes: { modelId: 'deepseek-chat', backupModelId: null, locked: false },
      throat: { modelId: 'glm-5', backupModelId: null, locked: false },
      chest: { modelId: 'deepseek-reasoner', backupModelId: 'glm-5', locked: false },
      right_arm: { modelId: 'claude-opus-4-6', backupModelId: 'gpt-5-2-codex', locked: false },
      left_arm: { modelId: 'gpt-5-2-codex', backupModelId: 'qwen3-max-coder', locked: false },
      torso: { modelId: 'qwen3-max-coder', backupModelId: 'deepseek-reasoner', locked: true },
      legs: { modelId: 'codex-local-cli', backupModelId: null, locked: true },
    },
  },
  {
    id: 'shangyang-desk-research',
    name: '商鞅 · 调研与桌面操作',
    mode: 'shangyang',
    assignments: {
      head: { modelId: 'minimax-m4', backupModelId: 'claude-opus-4-6', locked: true },
      eyes: { modelId: 'deepseek-chat', backupModelId: null, locked: false },
      throat: { modelId: 'glm-5', backupModelId: 'minimax-m4', locked: false },
      chest: { modelId: 'deepseek-reasoner', backupModelId: 'glm-5', locked: false },
      right_arm: { modelId: 'claude-opus-4-6', backupModelId: 'minimax-m4', locked: false },
      left_arm: { modelId: 'gpt-5-2-codex', backupModelId: 'codex-local-cli', locked: false },
      torso: { modelId: 'qwen3-max-coder', backupModelId: 'deepseek-reasoner', locked: false },
      legs: { modelId: 'deepseek-chat', backupModelId: 'codex-local-cli', locked: false },
    },
  },
];

export function buildAssignmentsFromPreset(preset: RigPreset): Record<AnatomicalSlotId, RigSlotAssignment> {
  const result = {} as Record<AnatomicalSlotId, RigSlotAssignment>;
  for (const slot of ANATOMICAL_SLOTS) {
    const cfg = preset.assignments[slot.id];
    result[slot.id] = {
      slotId: slot.id,
      modelId: cfg.modelId,
      backupModelId: cfg.backupModelId,
      locked: cfg.locked,
      runtimeStatus: slot.id === 'head' || slot.id === 'right_arm' ? 'standby' : 'idle',
      liveTokPerSec: 0,
      liveLatencyMs: 0,
      usedContextTokens: 0,
    };
  }
  return result;
}

export function createEmptyRig(): Record<AnatomicalSlotId, RigSlotAssignment> {
  const slots = {} as Record<AnatomicalSlotId, RigSlotAssignment>;
  for (const { id } of ANATOMICAL_SLOTS) {
    slots[id] = {
      slotId: id,
      modelId: null,
      backupModelId: null,
      locked: false,
      runtimeStatus: 'idle',
      liveTokPerSec: 0,
      liveLatencyMs: 0,
      usedContextTokens: 0,
    };
  }
  return slots;
}

// A preset is selectable only if every primary assignment resolves to
// the user's catalog. Never install a placeholder or choose an unrelated model.
export function availablePresets(models: ModelConfig[]): RigPreset[] {
  if (isBeta) return [];
  const normalize = (value: string) => value.toLowerCase().replaceAll('.', '-');
  const resolve = (id: string | null) => {
    if (!id) return null;
    if (id.includes(":")) return models.find(m => m.id === id && m.providerId + ":" + m.modelId === id)?.id ?? null;
    const target = normalize(id);
    return (
      models.find((m) => m.id === id) ??
      models.find((m) => normalize(m.modelId) === target) ??
      models.find((m) => {
        const bare = m.modelId.split('/').at(-1);
        return bare ? normalize(bare) === target : false;
      })
    )?.id ?? null;
  };
  return [FREE_RIG, DEFAULT_RIG, FLASH_RIG, ...RIG_PRESETS].flatMap(preset => {
    const assignments = { ...preset.assignments };
    for (const { id } of ANATOMICAL_SLOTS) {
      const slot = assignments[id];
      const modelId = resolve(slot.modelId);
      if (!modelId) return [];
      assignments[id] = { ...slot, modelId, backupModelId: resolve(slot.backupModelId) };
    }
    return [{ ...preset, assignments }];
  });
}
