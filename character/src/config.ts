// 角色生成器 · 可编辑设定
// 改这里的数字即可调整身形；改完后运行 `pnpm character:build` 重新导出 GLB。
// 坐标：Y 向上，角色面向 +Z，左侧为 +X，单位米。

import { V3, curve } from './math';

/** 解剖槽位（与 src/data/anatomicalSlots.ts 的顺序一致），用于品牌色分区。 */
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

export const PALETTE = {
  /** 炭黑主体。 */
  body: [0.094, 0.098, 0.11] as [number, number, number],
  /** 细灰边线。 */
  edge: [0.7, 0.72, 0.75] as [number, number, number],
  /** 外轮廓描边（外壳）。 */
  outline: [0.52, 0.54, 0.58] as [number, number, number],
  /** 品牌色默认占位（由应用动态覆盖）。 */
  accent: [0.7, 0.72, 0.75] as [number, number, number],
};

export const LINE = {
  /** 细线管半径（米）。 */
  radius: 0.0011,
  /** 显式边线离表面的浮起量，避免与主体深度冲突。 */
  lift: 0.0016,
  /** 描边外壳厚度（米）。 */
  hull: 0.0022,
  hullFine: 0.0015,
};

export const BODY = {
  chinY: 1.615,
  vertexY: 1.84,
  eyeY: 1.74,
  neckBaseY: 1.515,
  shoulderY: 1.46,
  shoulderX: 0.16,
  chestY: 1.31,
  waistY: 1.06,
  hipJointY: 0.93,
  hipX: 0.086,
  kneeY: 0.51,
  ankleY: 0.09,
  hemY: 0.43,
  upperArm: 0.285,
  foreArm: 0.255,
  palm: 0.1,
};

// ---------- 躯干（外套上身） ----------
// [y, 半宽, 前深, 后深, 超椭圆指数]
const TORSO_TABLE: Array<[number, number, number, number, number]> = [
  [0.88, 0.16, 0.11, 0.116, 2.3],
  [0.95, 0.16, 0.111, 0.117, 2.3],
  [1.02, 0.148, 0.102, 0.106, 2.3],
  [1.06, 0.14, 0.096, 0.098, 2.3],
  [1.14, 0.146, 0.102, 0.1, 2.35],
  [1.24, 0.163, 0.115, 0.109, 2.45],
  [1.32, 0.176, 0.121, 0.115, 2.5],
  [1.39, 0.183, 0.118, 0.117, 2.5],
  [1.43, 0.186, 0.106, 0.111, 2.4],
  [1.46, 0.182, 0.092, 0.101, 2.3],
  [1.485, 0.162, 0.078, 0.09, 2.25],
  [1.505, 0.12, 0.066, 0.078, 2.15],
  [1.522, 0.07, 0.055, 0.063, 2.0],
];
const torsoW = curve(TORSO_TABLE.map(([y, w]) => [y, w]));
const torsoF = curve(TORSO_TABLE.map(([y, , f]) => [y, f]));
const torsoB = curve(TORSO_TABLE.map(([y, , , b]) => [y, b]));
const torsoN = curve(TORSO_TABLE.map(([y, , , , n]) => [y, n]));
export const torsoProfile = (y: number) => ({
  w: torsoW(y),
  f: torsoF(y),
  b: torsoB(y),
  n: torsoN(y),
});

// ---------- 外套下摆 ----------
const SKIRT_TABLE: Array<[number, number, number, number]> = [
  [0.4, 0.205, 0.152, 0.165],
  [0.55, 0.199, 0.147, 0.158],
  [0.7, 0.19, 0.139, 0.149],
  [0.85, 0.178, 0.128, 0.137],
  [0.97, 0.163, 0.115, 0.121],
  [1.06, 0.143, 0.098, 0.1],
];
const skirtW = curve(SKIRT_TABLE.map(([y, w]) => [y, w]));
const skirtF = curve(SKIRT_TABLE.map(([y, , f]) => [y, f]));
const skirtB = curve(SKIRT_TABLE.map(([y, , , b]) => [y, b]));
export const skirtProfile = (y: number) => ({
  w: skirtW(y),
  f: skirtF(y),
  b: skirtB(y),
});

// ---------- 头部侧脸 ----------
// 中线正面轮廓（不含鼻、唇的基底），z 为离头轴的距离。
const FACE_BASE: Array<[number, number]> = [
  [1.615, 0.07],
  [1.627, 0.086],
  [1.643, 0.084],
  [1.66, 0.09],
  [1.683, 0.092],
  [1.708, 0.092],
  [1.73, 0.094],
  [1.752, 0.099],
  [1.776, 0.1],
  [1.805, 0.092],
  [1.825, 0.07],
  [1.837, 0.038],
  [1.84, 0.0],
];
const HEAD_BACK: Array<[number, number]> = [
  [1.615, -0.036],
  [1.64, -0.058],
  [1.67, -0.076],
  [1.71, -0.094],
  [1.75, -0.102],
  [1.79, -0.096],
  [1.815, -0.074],
  [1.833, -0.04],
  [1.84, 0.0],
];
const HEAD_WIDTH: Array<[number, number]> = [
  [1.615, 0.046],
  [1.632, 0.056],
  [1.655, 0.064],
  [1.685, 0.07],
  [1.72, 0.074],
  [1.76, 0.077],
  [1.795, 0.073],
  [1.82, 0.056],
  [1.835, 0.03],
  [1.84, 0.0],
];
export const headProfile = (() => {
  const f = curve(FACE_BASE);
  const b = curve(HEAD_BACK);
  const w = curve(HEAD_WIDTH);
  return (y: number) => ({ f: f(y), b: b(y), w: w(y) });
})();

/** 五官隆起：返回在中线（x=0）处叠加到正面轮廓上的 z 增量。 */
const NOSE_TIP: Array<[number, number]> = [
  [1.664, 0.0],
  [1.676, 0.02],
  [1.69, 0.034],
  [1.703, 0.037],
  [1.72, 0.024],
  [1.738, 0.011],
  [1.756, 0.0],
];
const LIPS: Array<[number, number]> = [
  [1.638, 0.0],
  [1.648, 0.006],
  [1.656, 0.002],
  [1.664, 0.0085],
  [1.674, 0.003],
  [1.684, 0.0],
];
const CHIN: Array<[number, number]> = [
  [1.612, 0.0],
  [1.622, 0.0075],
  [1.634, 0.004],
  [1.644, 0.0],
];
const BROW: Array<[number, number]> = [
  [1.735, 0.0],
  [1.748, 0.0045],
  [1.762, 0.002],
  [1.775, 0.0],
];
const noseC = curve(NOSE_TIP);
const lipsC = curve(LIPS);
const chinC = curve(CHIN);
const browC = curve(BROW);
export const faceBump = (y: number) => ({
  nose: noseC(y),
  lips: lipsC(y),
  chin: chinC(y),
  brow: browC(y),
});

// ---------- 头发 ----------
// 外轮廓：正面（额前翘起）、背面、半宽。
const HAIR_FRONT: Array<[number, number]> = [
  [1.79, 0.094],
  [1.802, 0.103],
  [1.818, 0.113],
  [1.845, 0.122],
  [1.87, 0.108],
  [1.888, 0.074],
  [1.9, 0.037],
  [1.907, 0.0],
];
const HAIR_BACK: Array<[number, number]> = [
  [1.652, -0.08],
  [1.668, -0.094],
  [1.7, -0.106],
  [1.74, -0.117],
  [1.78, -0.121],
  [1.815, -0.113],
  [1.85, -0.092],
  [1.88, -0.06],
  [1.9, -0.024],
  [1.907, 0.0],
];
const HAIR_WIDTH: Array<[number, number]> = [
  [1.652, 0.052],
  [1.672, 0.066],
  [1.7, 0.078],
  [1.74, 0.084],
  [1.78, 0.087],
  [1.815, 0.086],
  [1.85, 0.079],
  [1.88, 0.061],
  [1.9, 0.03],
  [1.907, 0.0],
];
export const hairProfile = (() => {
  const f = curve(HAIR_FRONT);
  const b = curve(HAIR_BACK);
  const w = curve(HAIR_WIDTH);
  return (y: number) => ({ f: f(y), b: b(y), w: w(y) });
})();
/** 发际线：给定高度 y，头发环绕头部的起始角（弧度，从正面中线起算）。 */
const HAIRLINE: Array<[number, number]> = [
  [1.652, 152],
  [1.668, 140],
  [1.69, 124],
  [1.712, 112],
  [1.735, 100],
  [1.755, 78],
  [1.775, 52],
  [1.79, 26],
  [1.8, 0],
];
const hairlineC = curve(HAIRLINE);
export const hairlineDeg = (y: number): number => (y >= 1.8 ? 0 : hairlineC(y));

// ---------- 手臂 ----------
// [沿臂距离比例, 半径]
const ARM_RADIUS: Array<[number, number]> = [
  [0.0, 0.058],
  [0.5, 0.055],
  [0.53, 0.053],
  [0.8, 0.05],
  [1.0, 0.047],
];
export const armRadius = curve(ARM_RADIUS);

// ---------- 腿 ----------
// [y, 半径]
const LEG_RADIUS: Array<[number, number]> = [
  [0.09, 0.046],
  [0.3, 0.054],
  [0.51, 0.062],
  [0.7, 0.074],
  [0.93, 0.086],
];
export const legRadius = curve(LEG_RADIUS);

// ---------- 手 ----------
export interface FingerSpec {
  name: string;
  /** 相对手腕的指根位置。 */
  base: V3;
  /** 手指方向（单位向量，T 姿态下左手）。 */
  dir: V3;
  length: number;
  radius: number;
}

const norm3 = (v: V3): V3 => {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
};
const dirXZ = (deg: number, drop = 0): V3 => norm3([Math.cos((deg * Math.PI) / 180), drop, Math.sin((deg * Math.PI) / 180)]);

export const FINGERS: FingerSpec[] = [
  { name: 'thumb', base: [0.024, -0.008, 0.036], dir: norm3([0.72, -0.16, 0.67]), length: 0.108, radius: 0.0108 },
  { name: 'index', base: [0.1, -0.002, 0.031], dir: dirXZ(6), length: 0.092, radius: 0.0089 },
  { name: 'middle', base: [0.102, -0.001, 0.01], dir: dirXZ(1), length: 0.1, radius: 0.0091 },
  { name: 'ring', base: [0.099, -0.002, -0.011], dir: dirXZ(-5), length: 0.092, radius: 0.0087 },
  { name: 'pinky', base: [0.093, -0.004, -0.031], dir: dirXZ(-12), length: 0.074, radius: 0.0078 },
];
/** 每节指骨占手指长度的比例。 */
export const PHALANX = [0.45, 0.3, 0.25];

// ---------- 外套下摆骨链 ----------
export interface CoatPanel {
  name: string;
  /** 面板中心角（度，0 为正前方，90 为左侧）。 */
  angle: number;
  side: 'L' | 'R';
}
export const COAT_PANELS: CoatPanel[] = [
  { name: 'FL', angle: 30, side: 'L' },
  { name: 'SL', angle: 90, side: 'L' },
  { name: 'BL', angle: 150, side: 'L' },
  { name: 'FR', angle: -30, side: 'R' },
  { name: 'SR', angle: -90, side: 'R' },
  { name: 'BR', angle: -150, side: 'R' },
];
/** 骨链两段的起始高度。 */
export const COAT_CHAIN_Y = [0.95, 0.69];

/** 动画片段名（GLB 内的动画名）。 */
export const CLIP_NAMES = [
  'idle',
  'overview',
  'select',
  'master',
  'supervise',
  'question',
  'plan',
  'exec_main',
  'exec_parallel',
  'review',
  'test',
] as const;
export type ClipName = (typeof CLIP_NAMES)[number];
