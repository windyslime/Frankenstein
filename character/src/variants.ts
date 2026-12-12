// 角色生成器 · 角色变体设定（男版 / 女版）
// 两个角色共用同一套三渲二剪影语言（炭黑无五官主体 + 细灰轮廓线 + 局部品牌色），
// 各自拥有独立的头身比、肩腰臀曲线、翻领衣摆、发式与动画幅度。

import { COAT_CHAIN_Y, COAT_PANELS, FingerSpec, PHALANX } from './config';
import { V3, curve } from './math';

export type CharacterVariant = 'male' | 'female';

export interface BodyMetrics {
  chinY: number;
  vertexY: number;
  eyeY: number;
  neckBaseY: number;
  shoulderY: number;
  shoulderX: number;
  chestY: number;
  waistY: number;
  hipJointY: number;
  hipX: number;
  kneeY: number;
  ankleY: number;
  hemY: number;
  upperArm: number;
  foreArm: number;
  palm: number;
}

export interface VariantProfile {
  id: CharacterVariant;
  characterName: string;
  label: string;
  body: BodyMetrics;
  faceless: boolean;
  longHair: boolean;
  lapelStyle: 'classic' | 'wide-framed';
  bootHeelHeight: number;
  hairTopY: number;
  torsoProfile: (y: number) => { w: number; f: number; b: number; n: number };
  skirtProfile: (y: number) => { w: number; f: number; b: number };
  headProfile: (y: number) => { f: number; b: number; w: number };
  faceBump: (y: number) => { nose: number; lips: number; chin: number; brow: number };
  hairProfile: (y: number) => { f: number; b: number; w: number };
  hairlineDeg: (y: number) => number;
  armRadius: (t: number) => number;
  legRadius: (y: number) => number;
  fingers: FingerSpec[];
  coatChainY: [number, number];
  coatPanels: typeof COAT_PANELS;
  phalanx: number[];
}

const norm3 = (v: V3): V3 => {
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
};
const dirXZ = (deg: number, drop = 0): V3 =>
  norm3([Math.cos((deg * Math.PI) / 180), drop, Math.sin((deg * Math.PI) / 180)]);

// ============================================================ 男版（高挑利落风衣剪影）
const buildMaleProfile = (): VariantProfile => {
  const body: BodyMetrics = {
    chinY: 1.615,
    vertexY: 1.84,
    eyeY: 1.74,
    neckBaseY: 1.515,
    shoulderY: 1.46,
    shoulderX: 0.168,
    chestY: 1.31,
    waistY: 1.06,
    hipJointY: 0.93,
    hipX: 0.088,
    kneeY: 0.51,
    ankleY: 0.09,
    hemY: 0.43,
    upperArm: 0.288,
    foreArm: 0.258,
    palm: 0.1,
  };

  const torsoTable: Array<[number, number, number, number, number]> = [
    [0.88, 0.162, 0.11, 0.116, 2.3],
    [0.95, 0.16, 0.111, 0.117, 2.3],
    [1.02, 0.148, 0.102, 0.106, 2.3],
    [1.06, 0.142, 0.097, 0.098, 2.3],
    [1.14, 0.15, 0.104, 0.101, 2.35],
    [1.24, 0.17, 0.117, 0.11, 2.45],
    [1.32, 0.184, 0.123, 0.116, 2.5],
    [1.39, 0.192, 0.119, 0.118, 2.5],
    [1.43, 0.194, 0.107, 0.112, 2.4],
    [1.46, 0.188, 0.093, 0.102, 2.3],
    [1.485, 0.166, 0.078, 0.09, 2.25],
    [1.505, 0.122, 0.066, 0.078, 2.15],
    [1.522, 0.071, 0.055, 0.063, 2.0],
  ];
  const torsoW = curve(torsoTable.map(([y, w]) => [y, w]));
  const torsoF = curve(torsoTable.map(([y, , f]) => [y, f]));
  const torsoB = curve(torsoTable.map(([y, , , b]) => [y, b]));
  const torsoN = curve(torsoTable.map(([y, , , , n]) => [y, n]));

  const skirtTable: Array<[number, number, number, number]> = [
    [0.4, 0.212, 0.155, 0.168],
    [0.55, 0.204, 0.149, 0.16],
    [0.7, 0.193, 0.14, 0.15],
    [0.85, 0.18, 0.129, 0.138],
    [0.97, 0.164, 0.115, 0.121],
    [1.06, 0.145, 0.099, 0.101],
  ];
  const skirtW = curve(skirtTable.map(([y, w]) => [y, w]));
  const skirtF = curve(skirtTable.map(([y, , f]) => [y, f]));
  const skirtB = curve(skirtTable.map(([y, , , b]) => [y, b]));

  const faceBase: Array<[number, number]> = [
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
  const headBack: Array<[number, number]> = [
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
  const headWidth: Array<[number, number]> = [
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
  const hf = curve(faceBase);
  const hb = curve(headBack);
  const hw = curve(headWidth);

  const noseC = curve([
    [1.664, 0.0],
    [1.676, 0.019],
    [1.69, 0.032],
    [1.703, 0.035],
    [1.72, 0.023],
    [1.738, 0.01],
    [1.756, 0.0],
  ]);
  const lipsC = curve([
    [1.638, 0.0],
    [1.648, 0.005],
    [1.656, 0.002],
    [1.664, 0.007],
    [1.674, 0.002],
    [1.684, 0.0],
  ]);
  const chinC = curve([
    [1.612, 0.0],
    [1.622, 0.0075],
    [1.634, 0.004],
    [1.644, 0.0],
  ]);
  const browC = curve([
    [1.735, 0.0],
    [1.748, 0.0045],
    [1.762, 0.002],
    [1.775, 0.0],
  ]);

  const hairF = curve([
    [1.79, 0.094],
    [1.802, 0.104],
    [1.818, 0.116],
    [1.845, 0.125],
    [1.872, 0.11],
    [1.89, 0.076],
    [1.903, 0.038],
    [1.91, 0.0],
  ]);
  const hairB = curve([
    [1.652, -0.08],
    [1.668, -0.095],
    [1.7, -0.108],
    [1.74, -0.119],
    [1.78, -0.123],
    [1.815, -0.115],
    [1.85, -0.094],
    [1.88, -0.062],
    [1.902, -0.025],
    [1.91, 0.0],
  ]);
  const hairW = curve([
    [1.652, 0.052],
    [1.672, 0.066],
    [1.7, 0.079],
    [1.74, 0.085],
    [1.78, 0.088],
    [1.815, 0.087],
    [1.85, 0.08],
    [1.88, 0.062],
    [1.902, 0.031],
    [1.91, 0.0],
  ]);
  const hairlineC = curve([
    [1.652, 152],
    [1.668, 140],
    [1.69, 124],
    [1.712, 112],
    [1.735, 100],
    [1.755, 78],
    [1.775, 52],
    [1.79, 26],
    [1.8, 0],
  ]);

  const armRadius = curve([
    [0.0, 0.059],
    [0.5, 0.056],
    [0.53, 0.054],
    [0.8, 0.05],
    [1.0, 0.047],
  ]);
  const legRadius = curve([
    [0.09, 0.046],
    [0.3, 0.054],
    [0.51, 0.063],
    [0.7, 0.075],
    [0.93, 0.087],
  ]);

  const fingers: FingerSpec[] = [
    { name: 'thumb', base: [0.024, -0.008, 0.036], dir: norm3([0.72, -0.16, 0.67]), length: 0.108, radius: 0.0108 },
    { name: 'index', base: [0.1, -0.002, 0.031], dir: dirXZ(6), length: 0.092, radius: 0.0089 },
    { name: 'middle', base: [0.102, -0.001, 0.01], dir: dirXZ(1), length: 0.1, radius: 0.0091 },
    { name: 'ring', base: [0.099, -0.002, -0.011], dir: dirXZ(-5), length: 0.092, radius: 0.0087 },
    { name: 'pinky', base: [0.093, -0.004, -0.031], dir: dirXZ(-12), length: 0.074, radius: 0.0078 },
  ];

  return {
    id: 'male',
    characterName: 'frankenstein-role-figure-male',
    label: '男版 · 无五官风衣剪影',
    body,
    faceless: true,
    longHair: false,
    lapelStyle: 'classic',
    bootHeelHeight: 0.028,
    hairTopY: 1.91,
    torsoProfile: (y) => ({ w: torsoW(y), f: torsoF(y), b: torsoB(y), n: torsoN(y) }),
    skirtProfile: (y) => ({ w: skirtW(y), f: skirtF(y), b: skirtB(y) }),
    headProfile: (y) => ({ f: hf(y), b: hb(y), w: hw(y) }),
    faceBump: (y) => ({ nose: noseC(y), lips: lipsC(y), chin: chinC(y), brow: browC(y) }),
    hairProfile: (y) => ({ f: hairF(y), b: hairB(y), w: hairW(y) }),
    hairlineDeg: (y) => (y >= 1.8 ? 0 : hairlineC(y)),
    armRadius,
    legRadius,
    fingers,
    coatChainY: [COAT_CHAIN_Y[0], COAT_CHAIN_Y[1]],
    coatPanels: COAT_PANELS,
    phalanx: PHALANX,
  };
};

// ============================================================ 女版（中分飘逸长发 · 收腰宽翻领风衣剪影）
const buildFemaleProfile = (): VariantProfile => {
  const body: BodyMetrics = {
    chinY: 1.545,
    vertexY: 1.755,
    eyeY: 1.662,
    neckBaseY: 1.445,
    shoulderY: 1.4,
    shoulderX: 0.142,
    chestY: 1.255,
    waistY: 1.045,
    hipJointY: 0.91,
    hipX: 0.084,
    kneeY: 0.5,
    ankleY: 0.105,
    hemY: 0.41,
    upperArm: 0.268,
    foreArm: 0.242,
    palm: 0.092,
  };

  // 女性收腰沙漏廓形 + 柔和胸线 + 利落窄肩
  const torsoTable: Array<[number, number, number, number, number]> = [
    [0.86, 0.164, 0.106, 0.122, 2.2],
    [0.93, 0.156, 0.102, 0.116, 2.2],
    [1.0, 0.132, 0.09, 0.098, 2.15],
    [1.045, 0.118, 0.084, 0.089, 2.15],
    [1.12, 0.128, 0.095, 0.092, 2.2],
    [1.21, 0.147, 0.118, 0.101, 2.25],
    [1.27, 0.156, 0.122, 0.105, 2.3],
    [1.335, 0.16, 0.109, 0.106, 2.35],
    [1.38, 0.162, 0.095, 0.1, 2.3],
    [1.41, 0.156, 0.083, 0.091, 2.25],
    [1.43, 0.135, 0.07, 0.08, 2.15],
    [1.448, 0.098, 0.059, 0.068, 2.1],
    [1.462, 0.058, 0.049, 0.055, 2.0],
  ];
  const torsoW = curve(torsoTable.map(([y, w]) => [y, w]));
  const torsoF = curve(torsoTable.map(([y, , f]) => [y, f]));
  const torsoB = curve(torsoTable.map(([y, , , b]) => [y, b]));
  const torsoN = curve(torsoTable.map(([y, , , , n]) => [y, n]));

  // 女版风衣下摆：更舒展的 A 字摆幅，动作时飘逸感更强
  const skirtTable: Array<[number, number, number, number]> = [
    [0.39, 0.232, 0.165, 0.182],
    [0.54, 0.214, 0.152, 0.168],
    [0.69, 0.194, 0.138, 0.152],
    [0.84, 0.172, 0.12, 0.134],
    [0.96, 0.146, 0.101, 0.112],
    [1.045, 0.121, 0.086, 0.091],
  ];
  const skirtW = curve(skirtTable.map(([y, w]) => [y, w]));
  const skirtF = curve(skirtTable.map(([y, , f]) => [y, f]));
  const skirtB = curve(skirtTable.map(([y, , , b]) => [y, b]));

  // 纤细鹅蛋脸廓形
  const faceBase: Array<[number, number]> = [
    [1.545, 0.062],
    [1.557, 0.077],
    [1.572, 0.078],
    [1.59, 0.083],
    [1.612, 0.085],
    [1.635, 0.086],
    [1.656, 0.088],
    [1.676, 0.092],
    [1.7, 0.093],
    [1.724, 0.084],
    [1.741, 0.064],
    [1.752, 0.034],
    [1.755, 0.0],
  ];
  const headBack: Array<[number, number]> = [
    [1.545, -0.032],
    [1.568, -0.052],
    [1.598, -0.07],
    [1.635, -0.088],
    [1.672, -0.096],
    [1.71, -0.09],
    [1.734, -0.068],
    [1.748, -0.036],
    [1.755, 0.0],
  ];
  const headWidth: Array<[number, number]> = [
    [1.545, 0.038],
    [1.562, 0.049],
    [1.585, 0.057],
    [1.612, 0.063],
    [1.646, 0.067],
    [1.682, 0.07],
    [1.714, 0.066],
    [1.736, 0.05],
    [1.75, 0.027],
    [1.755, 0.0],
  ];
  const hf = curve(faceBase);
  const hb = curve(headBack);
  const hw = curve(headWidth);

  const noseC = curve([
    [1.592, 0.0],
    [1.604, 0.015],
    [1.617, 0.025],
    [1.629, 0.027],
    [1.644, 0.017],
    [1.66, 0.008],
    [1.676, 0.0],
  ]);
  const lipsC = curve([
    [1.566, 0.0],
    [1.576, 0.005],
    [1.584, 0.002],
    [1.592, 0.0065],
    [1.601, 0.002],
    [1.61, 0.0],
  ]);
  const chinC = curve([
    [1.542, 0.0],
    [1.552, 0.006],
    [1.563, 0.003],
    [1.572, 0.0],
  ]);
  const browC = curve([
    [1.658, 0.0],
    [1.67, 0.003],
    [1.682, 0.0015],
    [1.694, 0.0],
  ]);

  // 蓬松中分顶发帽（长发束由 longHair.ts 接续垂落与飘起）
  const hairF = curve([
    [1.7, 0.095],
    [1.718, 0.105],
    [1.74, 0.112],
    [1.768, 0.112],
    [1.792, 0.094],
    [1.81, 0.062],
    [1.822, 0.028],
    [1.828, 0.0],
  ]);
  const hairB = curve([
    [1.57, -0.092],
    [1.595, -0.108],
    [1.63, -0.12],
    [1.67, -0.128],
    [1.71, -0.128],
    [1.748, -0.118],
    [1.78, -0.095],
    [1.805, -0.062],
    [1.822, -0.024],
    [1.828, 0.0],
  ]);
  const hairW = curve([
    [1.57, 0.072],
    [1.595, 0.084],
    [1.63, 0.094],
    [1.67, 0.101],
    [1.71, 0.103],
    [1.748, 0.098],
    [1.78, 0.084],
    [1.805, 0.06],
    [1.822, 0.028],
    [1.828, 0.0],
  ]);
  const hairlineC = curve([
    [1.57, 138],
    [1.595, 126],
    [1.625, 114],
    [1.655, 100],
    [1.68, 82],
    [1.7, 56],
    [1.718, 28],
    [1.73, 0],
  ]);

  const armRadius = curve([
    [0.0, 0.048],
    [0.5, 0.044],
    [0.53, 0.042],
    [0.8, 0.039],
    [1.0, 0.036],
  ]);
  const legRadius = curve([
    [0.105, 0.037],
    [0.3, 0.045],
    [0.5, 0.053],
    [0.7, 0.066],
    [0.91, 0.08],
  ]);

  // 修长纤细的女性手指（与参考图双手交叉细节吻合）
  const fingers: FingerSpec[] = [
    { name: 'thumb', base: [0.022, -0.007, 0.032], dir: norm3([0.72, -0.15, 0.67]), length: 0.1, radius: 0.0086 },
    { name: 'index', base: [0.092, -0.002, 0.027], dir: dirXZ(6), length: 0.088, radius: 0.0071 },
    { name: 'middle', base: [0.094, -0.001, 0.009], dir: dirXZ(1), length: 0.096, radius: 0.0073 },
    { name: 'ring', base: [0.091, -0.002, -0.009], dir: dirXZ(-5), length: 0.088, radius: 0.0069 },
    { name: 'pinky', base: [0.086, -0.003, -0.027], dir: dirXZ(-12), length: 0.071, radius: 0.0062 },
  ];

  return {
    id: 'female',
    characterName: 'frankenstein-role-figure-female',
    label: '女版 · 飘逸长发剪影',
    body,
    faceless: true,
    longHair: true,
    lapelStyle: 'wide-framed',
    bootHeelHeight: 0.052,
    hairTopY: 1.828,
    torsoProfile: (y) => ({ w: torsoW(y), f: torsoF(y), b: torsoB(y), n: torsoN(y) }),
    skirtProfile: (y) => ({ w: skirtW(y), f: skirtF(y), b: skirtB(y) }),
    headProfile: (y) => ({ f: hf(y), b: hb(y), w: hw(y) }),
    faceBump: (y) => ({ nose: noseC(y), lips: lipsC(y), chin: chinC(y), brow: browC(y) }),
    hairProfile: (y) => ({ f: hairF(y), b: hairB(y), w: hairW(y) }),
    hairlineDeg: (y) => (y >= 1.73 ? 0 : hairlineC(y)),
    armRadius,
    legRadius,
    fingers,
    coatChainY: [0.93, 0.67],
    coatPanels: COAT_PANELS,
    phalanx: PHALANX,
  };
};

export const MALE_PROFILE: VariantProfile = buildMaleProfile();
export const FEMALE_PROFILE: VariantProfile = buildFemaleProfile();

export const getVariantProfile = (variant: CharacterVariant): VariantProfile =>
  variant === 'female' ? FEMALE_PROFILE : MALE_PROFILE;
