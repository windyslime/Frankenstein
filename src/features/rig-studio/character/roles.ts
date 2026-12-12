// 分工 → 动作 / 镜头 / 品牌色落点。
// 新增分工时只需在这里加一行：复用同一套角色、动作片段与镜头。

import type { ShotName } from './cameraRig';

export const SLOT = {
  head: 0,
  eyes: 1,
  throat: 2,
  chest: 3,
  right_arm: 4,
  left_arm: 5,
  torso: 6,
  legs: 7,
} as const;

export type SlotId = keyof typeof SLOT;

export interface RoleAction {
  /** GLB 内的动画片段名。 */
  clip: string;
  shot: ShotName;
  /** 品牌色落在哪个部位的边缘。 */
  slot: SlotId;
  /** 品牌色焦点锚点（anchor_*）。 */
  focus: string | null;
  label: string;
}

export const ROLE_ACTIONS = {
  overview: { clip: 'overview', shot: 'full', slot: 'torso', focus: null, label: '总览' },
  select: { clip: 'select', shot: 'fullSide', slot: 'right_arm', focus: 'anchor_hand_R', label: '方案选择' },
  master: { clip: 'master', shot: 'headShoulder', slot: 'head', focus: 'anchor_temple', label: '主控' },
  supervise: { clip: 'supervise', shot: 'profile', slot: 'eyes', focus: 'anchor_eye', label: '监督' },
  question: { clip: 'question', shot: 'upper', slot: 'throat', focus: 'anchor_throat', label: '追问' },
  plan: { clip: 'plan', shot: 'chest', slot: 'chest', focus: 'anchor_chest', label: '规划' },
  exec_main: { clip: 'exec_main', shot: 'fullSide', slot: 'right_arm', focus: 'anchor_hand_R', label: '主执行' },
  exec_parallel: { clip: 'exec_parallel', shot: 'fullSide', slot: 'left_arm', focus: 'anchor_hand_L', label: '并行执行' },
  review: { clip: 'review', shot: 'upper', slot: 'torso', focus: 'anchor_sternum', label: '代码审查' },
  test: { clip: 'test', shot: 'legs', slot: 'legs', focus: 'anchor_knee', label: '测试' },
} satisfies Record<string, RoleAction>;

export type RoleName = keyof typeof ROLE_ACTIONS;
