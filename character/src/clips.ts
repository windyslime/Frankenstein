// 角色生成器 · 命名动作片段（支持男版 / 女版比例自适应与高幅度动作）
//
// 每个片段都是「起势 → 主体 → 回落 → 稳定」的短片段：
//   · 女版监督（eyes）采用参考图「双手严肃交叉在脸/领前正视镜头」姿态；
//   · 并行执行（exec_parallel）为独立非镜像双臂并行操控姿态；
//   · 女版长发三段骨链随动作起势、过冲与回落自然飘扬。

import { CLIP_NAMES, ClipName } from './config';
import { SampledClip } from './glb';
import { Ease, V3, applyEase, norm } from './math';
import { BuiltPose, HandSpec, PoseSpec, buildPose, lerpSpec, tweak } from './poses';
import { Skeleton } from './skeleton';
import { MALE_PROFILE, VariantProfile } from './variants';

const FPS = 30;

const mirrorV = (v: V3): V3 => [-v[0], v[1], v[2]];
const mirrorHand = (h: HandSpec): HandSpec => ({ ...h, dir: mirrorV(h.dir), palm: mirrorV(h.palm) });
const mirrorLimb = (l: { target: V3; pole: V3 }): { target: V3; pole: V3 } => ({ target: mirrorV(l.target), pole: mirrorV(l.pole) });

const relaxedHand = (side: 'L' | 'R'): HandSpec => {
  const s = side === 'L' ? 1 : -1;
  return {
    dir: norm([s * 0.06, -1, 0.14]),
    palm: norm([-s, 0, 0.12]),
    curl: [14, 18, 22, 26, 30],
    spread: 2,
  };
};

const coatSwing = (fl: number, sl: number, bl: number, fr: number, sr: number, br: number): number[] => [
  fl, fl * 1.35, sl, sl * 1.35, bl, bl * 1.35, fr, fr * 1.35, sr, sr * 1.35, br, br * 1.35,
];

const buildPoseLibrary = (profile: VariantProfile) => {
  const B = profile.body;
  const isF = profile.id === 'female';
  const sx = B.shoulderX / 0.168;
  const armReach = B.upperArm + B.foreArm;
  const armRestX = B.shoulderX + (isF ? 0.032 : 0.034);
  const armRestY = B.shoulderY - armReach * 0.915;
  const ankleY = B.ankleY + 0.002;
  const footX = B.hipX + 0.008;

  /** 自然站姿（总览）。 */
  const STAND: PoseSpec = {
    hipsPos: [0, 0, 0],
    hips: [0, 0, 0],
    spine: [0, 0, 0],
    chest: [-1.5, 0, 0],
    neck: [0, 0, 0],
    head: [0, 0, 0],
    shoulderL: [0, 0, 0],
    shoulderR: [0, 0, 0],
    armL: { target: [armRestX, armRestY, 0.03], pole: [0.35, 0, -1] },
    armR: { target: [-armRestX, armRestY, 0.03], pole: [-0.35, 0, -1] },
    handL: relaxedHand('L'),
    handR: relaxedHand('R'),
    legL: { target: [footX, ankleY, -0.008], pole: [0.06, 0, 1] },
    legR: { target: [-footX, ankleY, -0.008], pole: [-0.06, 0, 1] },
    footL: norm([0.07, -0.42, 0.82]),
    footR: norm([-0.07, -0.42, 0.82]),
    coat: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    hairFront: 0,
    hairBack: 0,
    hairL: isF ? [6, 10, 14] : [0, 0, 0],
    hairR: isF ? [6, 10, 14] : [0, 0, 0],
    hairBackChain: isF ? [8, 12, 16] : [0, 0, 0],
  };

  /** 方案选择：大幅度侧身伸手引流。 */
  const SELECT: PoseSpec = {
    ...STAND,
    hipsPos: [0.022, -0.012, 0.01],
    hips: [0, -30, 0],
    spine: [0, -6, 0],
    chest: [-3, -10, 0],
    neck: [0, 12, 0],
    head: [-3, 26, 0],
    shoulderL: [0, 0, 7],
    armL: { target: [0.42 * sx, B.chestY - 0.08, 0.38], pole: [0.55, -0.55, -0.6] },
    handL: { dir: norm([0.38, -0.08, 0.92]), palm: norm([0, 1, 0.25]), curl: [6, 8, 10, 14, 18], spread: 12 },
    armR: { target: [-armRestX - 0.05, armRestY + 0.04, -0.08], pole: [-0.5, 0, -1] },
    legL: { target: [footX + 0.055, ankleY, 0.07], pole: [0.14, 0, 1] },
    legR: { target: [-footX - 0.02, ankleY, -0.045], pole: [-0.08, 0, 1] },
    coat: coatSwing(7, 9, 5, 2, 4, 2),
    hairL: isF ? [14, 20, 26] : [0, 0, 0],
    hairR: isF ? [8, 12, 16] : [0, 0, 0],
    hairBackChain: isF ? [14, 18, 22] : [0, 0, 0],
  };

  /** 主控：大幅度抬手触碰太阳穴 / 指冠决策。 */
  const MASTER: PoseSpec = {
    ...STAND,
    hipsPos: [0.01, -0.008, 0],
    hips: [0, -10, 0],
    spine: [-2, -4, 0],
    chest: [-5, -5, 0],
    neck: [2, -6, -3],
    head: [4, -12, -5],
    shoulderR: [0, 0, 9],
    armR: { target: [-0.19 * sx, B.eyeY - 0.02, 0.085], pole: [-0.88, -0.25, 0.42] },
    handR: { dir: norm([0.45, 0.85, -0.1]), palm: norm([1, -0.05, 0.06]), curl: [22, 14, 34, 42, 48], spread: 5 },
    armL: { target: [armRestX + 0.04, armRestY + 0.03, -0.04], pole: [0.45, 0, -1] },
    legL: { target: [footX + 0.02, ankleY, 0.015], pole: [0.1, 0, 1] },
    legR: { target: [-footX - 0.01, ankleY, -0.025], pole: [-0.05, 0, 1] },
    coat: coatSwing(3, 4, 2, 6, 8, 5),
    hairL: isF ? [10, 16, 22] : [0, 0, 0],
    hairR: isF ? [16, 24, 30] : [0, 0, 0],
    hairBackChain: isF ? [14, 20, 26] : [0, 0, 0],
  };

  /** 监督（eyes）：女版为参考图「双手严肃交叉在脸/领前正视凝视」；男版为冷峻侧颜一手背后。 */
  const SUPERVISE: PoseSpec = isF
    ? {
        ...STAND,
        hipsPos: [0, -0.006, 0.008],
        hips: [0, 0, 0],
        spine: [1, 0, 0],
        chest: [2, 0, 0],
        neck: [-2, 0, 0],
        head: [-2, 0, 0],
        shoulderL: [0, 0, 4],
        shoulderR: [0, 0, -4],
        // 双手严肃交叉叠于下颌与领口正前方（精确呼应 im_a6e8c1fdbbfccf77_99e9393b.jpg）
        armL: { target: [0.028, B.chinY - 0.08, 0.148], pole: [0.72, -0.58, 0.35] },
        armR: { target: [-0.028, B.chinY - 0.092, 0.162], pole: [-0.72, -0.58, 0.35] },
        handL: { dir: norm([-0.82, 0.38, 0.28]), palm: norm([0.1, -0.18, -0.96]), curl: [16, 12, 14, 18, 22], spread: 2 },
        handR: { dir: norm([0.82, 0.42, 0.24]), palm: norm([-0.1, -0.18, -0.96]), curl: [16, 12, 14, 18, 22], spread: 2 },
        legL: { target: [footX + 0.015, ankleY, 0.01], pole: [0.08, 0, 1] },
        legR: { target: [-footX - 0.015, ankleY, -0.01], pole: [-0.08, 0, 1] },
        coat: coatSwing(4, 5, 3, 4, 5, 3),
        hairL: [5, 9, 13],
        hairR: [5, 9, 13],
        hairBackChain: [8, 12, 16],
      }
    : {
        ...STAND,
        hipsPos: [-0.012, -0.006, -0.008],
        hips: [0, -26, 0],
        spine: [0, -5, 0],
        chest: [-3, -8, 0],
        neck: [1, -10, 0],
        head: [3, -24, -1],
        armR: { target: [-0.115 * sx, B.waistY - 0.07, -0.175], pole: [-0.6, -0.1, -0.8] },
        handR: { dir: norm([0.5, -0.6, -0.6]), palm: norm([0.6, 0, 0.8]), curl: [20, 24, 28, 32, 36], spread: 2 },
        armL: { target: [armRestX + 0.03, armRestY + 0.02, 0.04], pole: [0.4, 0, -1] },
        legL: { target: [footX + 0.025, ankleY, 0.035], pole: [0.1, 0, 1] },
        legR: { target: [-footX, ankleY, -0.025], pole: [-0.05, 0, 1] },
        coat: coatSwing(4, 5, 3, 2, 3, 2),
      };

  /** 追问（throat）：明显前倾仰首并大幅抬手发问。 */
  const QUESTION: PoseSpec = {
    ...STAND,
    hipsPos: [0, -0.02, 0.048],
    hips: [8, 4, 0],
    spine: [5, 3, 0],
    chest: [4, 4, 0],
    neck: [-5, 6, 0],
    head: [-10, 12, 4],
    shoulderR: [0, 0, 7],
    armR: { target: [-0.26 * sx, B.chestY - 0.04, 0.37], pole: [-0.52, -0.72, -0.25] },
    handR: { dir: norm([0.16, 0.62, 0.77]), palm: norm([0.32, 0.85, -0.42]), curl: [8, 5, 12, 20, 26], spread: 12 },
    armL: { target: [armRestX + 0.05, armRestY + 0.06, -0.05], pole: [0.45, 0, -1] },
    legL: { target: [footX + 0.01, ankleY, 0.02], pole: [0.06, 0, 1] },
    legR: { target: [-footX - 0.01, ankleY, 0.05], pole: [-0.06, 0, 1] },
    coat: coatSwing(3, 4, 6, 3, 4, 6),
    hairL: isF ? [12, 18, 24] : [0, 0, 0],
    hairR: isF ? [14, 22, 28] : [0, 0, 0],
    hairBackChain: isF ? [18, 24, 30] : [0, 0, 0],
  };

  /** 规划（chest）：双臂大开在胸前立体托核构图。 */
  const PLAN: PoseSpec = {
    ...STAND,
    hipsPos: [0, -0.01, 0.012],
    chest: [-2, 0, 0],
    neck: [4, 0, 0],
    head: [6, 0, 0],
    shoulderL: [0, 0, 6],
    shoulderR: [0, 0, -6],
    armL: { target: [0.2 * sx, B.chestY - 0.02, 0.33], pole: [0.72, -0.65, -0.1] },
    armR: { target: [-0.2 * sx, B.chestY + 0.01, 0.33], pole: [-0.72, -0.65, -0.1] },
    handL: { dir: norm([-0.4, 0.32, 0.86]), palm: norm([-0.82, 0.34, 0.28]), curl: [6, 8, 10, 14, 18], spread: 16 },
    handR: { dir: norm([0.4, 0.38, 0.84]), palm: norm([0.82, 0.34, 0.28]), curl: [6, 8, 10, 14, 18], spread: 16 },
    coat: coatSwing(6, 5, 2, 6, 5, 2),
    hairL: isF ? [12, 18, 24] : [0, 0, 0],
    hairR: isF ? [12, 18, 24] : [0, 0, 0],
    hairBackChain: isF ? [12, 16, 20] : [0, 0, 0],
  };

  /** 主执行（right_arm）：弓步大幅度向右前方挥臂推进。 */
  const EXEC_MAIN: PoseSpec = {
    ...STAND,
    hipsPos: [-0.026, -0.022, 0.035],
    hips: [4, 18, 0],
    spine: [2, 6, 0],
    chest: [-2, 10, 0],
    neck: [0, -8, 0],
    head: [-2, -16, 0],
    shoulderR: [0, 0, 12],
    armR: { target: [-(B.shoulderX + armReach * 0.92), B.shoulderY - 0.04, 0.24], pole: [-0.25, -0.88, -0.35] },
    handR: { dir: norm([-0.88, 0.06, 0.46]), palm: norm([0.1, -0.88, 0.45]), curl: [4, 3, 5, 8, 12], spread: 14 },
    armL: { target: [armRestX + 0.08, armRestY + 0.1, -0.14], pole: [0.55, -0.2, -0.85] },
    legL: { target: [footX + 0.04, ankleY, -0.09], pole: [0.08, 0, 1] },
    legR: { target: [-footX - 0.06, ankleY, 0.11], pole: [-0.14, 0, 1] },
    coat: coatSwing(4, 5, 3, 9, 13, 8),
    hairL: isF ? [18, 26, 34] : [0, 0, 0],
    hairR: isF ? [10, 16, 20] : [0, 0, 0],
    hairBackChain: isF ? [18, 26, 32] : [0, 0, 0],
  };

  /** 并行执行（left_arm）：独立非镜像双臂并行操控姿态（左臂高位斜展 + 右臂胸前反手协同）。 */
  const EXEC_PARALLEL: PoseSpec = {
    ...STAND,
    hipsPos: [0.022, -0.016, 0.018],
    hips: [2, -16, 0],
    spine: [0, -7, 0],
    chest: [-3, -10, 0],
    neck: [0, 8, 0],
    head: [-3, 16, 3],
    shoulderL: [0, 0, -14],
    shoulderR: [0, 0, -4],
    armL: { target: [B.shoulderX + armReach * 0.84, B.shoulderY + 0.14, 0.22], pole: [0.3, -0.85, -0.35] },
    handL: { dir: norm([0.82, 0.34, 0.46]), palm: norm([-0.15, -0.85, 0.5]), curl: [6, 4, 6, 10, 14], spread: 16 },
    armR: { target: [-0.12 * sx, B.chestY - 0.04, 0.28], pole: [-0.75, -0.55, 0.2] },
    handR: { dir: norm([0.48, 0.22, 0.85]), palm: norm([0.7, 0.55, -0.45]), curl: [10, 8, 12, 16, 20], spread: 10 },
    legL: { target: [footX + 0.06, ankleY, 0.08], pole: [0.14, 0, 1] },
    legR: { target: [-footX - 0.03, ankleY, -0.07], pole: [-0.08, 0, 1] },
    coat: coatSwing(10, 14, 9, 4, 6, 4),
    hairL: isF ? [12, 18, 24] : [0, 0, 0],
    hairR: isF ? [20, 28, 36] : [0, 0, 0],
    hairBackChain: isF ? [18, 25, 32] : [0, 0, 0],
  };

  /** 代码审查（torso）：偏斜重心大幅度抱臂审视。 */
  const REVIEW: PoseSpec = {
    ...STAND,
    hipsPos: [0.02, -0.012, -0.018],
    hips: [0, 12, -3],
    spine: [-2, -3, 2],
    chest: [-4, -4, 2],
    neck: [5, -4, -2],
    head: [7, -6, -3],
    shoulderL: [0, 0, 5],
    shoulderR: [0, 0, -5],
    armL: { target: [-0.095 * sx, B.chestY - 0.08, 0.235], pole: [0.75, -0.58, 0.15] },
    armR: { target: [0.095 * sx, B.chestY - 0.12, 0.2], pole: [-0.75, -0.58, 0.15] },
    handL: { dir: norm([-0.86, 0.18, 0.44]), palm: norm([-0.2, -0.9, 0.35]), curl: [26, 30, 34, 38, 42], spread: 3 },
    handR: { dir: norm([0.86, 0.24, 0.4]), palm: norm([0.2, -0.9, 0.35]), curl: [26, 30, 34, 38, 42], spread: 3 },
    legL: { target: [footX + 0.03, ankleY, 0.02], pole: [0.1, 0, 1] },
    legR: { target: [-footX - 0.015, ankleY, -0.04], pole: [-0.06, 0, 1] },
    coat: coatSwing(4, 3, 2, 5, 4, 2),
    hairL: isF ? [10, 16, 22] : [0, 0, 0],
    hairR: isF ? [14, 20, 26] : [0, 0, 0],
    hairBackChain: isF ? [10, 14, 18] : [0, 0, 0],
  };

  /** 测试（legs）：大幅度大跨步冲刺前移。 */
  const TEST: PoseSpec = {
    ...STAND,
    hipsPos: [0, -0.052, 0.14],
    hips: [12, 0, 0],
    spine: [5, 0, 0],
    chest: [4, 0, 0],
    neck: [-6, 0, 0],
    head: [-9, 0, 0],
    armL: { target: [armRestX + 0.05, armRestY + 0.12, 0.26], pole: [0.55, -0.2, -0.9] },
    armR: { target: [-armRestX - 0.05, armRestY + 0.08, -0.22], pole: [-0.55, -0.2, -0.9] },
    handL: { dir: norm([0.08, -0.82, 0.56]), palm: norm([-1, 0, 0.15]), curl: [18, 22, 26, 30, 34], spread: 4 },
    handR: { dir: norm([-0.08, -0.85, 0.45]), palm: norm([1, 0, 0.15]), curl: [18, 22, 26, 30, 34], spread: 4 },
    legL: { target: [footX + 0.02, ankleY, 0.37], pole: [0.08, 0, 1] },
    legR: { target: [-footX - 0.01, ankleY + 0.055, -0.27], pole: [-0.06, 0, 1] },
    footL: norm([0.06, -0.42, 0.82]),
    footR: norm([-0.04, -0.82, 0.56]),
    coat: coatSwing(11, 7, 5, 9, 7, 5),
    hairL: isF ? [18, 28, 36] : [0, 0, 0],
    hairR: isF ? [18, 28, 36] : [0, 0, 0],
    hairBackChain: isF ? [24, 34, 42] : [0, 0, 0],
  };

  return {
    STAND,
    SELECT,
    MASTER,
    SUPERVISE,
    QUESTION,
    PLAN,
    EXEC_MAIN,
    EXEC_PARALLEL,
    REVIEW,
    TEST,
  };
};

// ---------------------------------------------------------------- 关键帧

interface Key {
  t: number;
  spec: PoseSpec;
  ease: Ease;
}

const tweakHand = (h: HandSpec, drop: number): HandSpec => ({
  ...h,
  dir: norm([h.dir[0], h.dir[1] + drop / 100, h.dir[2]]),
  palm: norm([h.palm[0], h.palm[1] + drop / 200, h.palm[2]]),
  curl: h.curl.map((c) => c + 6) as HandSpec['curl'],
});

const actionKeys = (
  stand: PoseSpec,
  target: PoseSpec,
  isFemale: boolean,
  opt: { duration: number; lead?: number; overshoot?: number; settle?: number } = { duration: 1.3 },
): Key[] => {
  const D = opt.duration;
  const lead = opt.lead ?? 0.24;
  const over = opt.overshoot ?? 0.07;
  const settle = opt.settle ?? 0.34;
  const body = 0.42;

  const antic: PoseSpec = tweak(lerpSpec(stand, target, 0.12), {
    hipsPos: [target.hipsPos[0] * 0.3, target.hipsPos[1] - 0.008, target.hipsPos[2] * 0.3],
    chest: [target.chest[0] + 1.8, target.chest[1] * 0.4, target.chest[2]],
  });

  const mid = tweak(lerpSpec(stand, target, 0.62), {
    hipsPos: [target.hipsPos[0], target.hipsPos[1], target.hipsPos[2]],
    hips: target.hips,
    spine: target.spine,
    chest: target.chest,
    neck: target.neck,
    head: target.head,
  });

  const hit = lerpSpec(stand, target, 1 + over);

  const fall: PoseSpec = tweak(target, {
    handL: tweakHand(target.handL, -9),
    handR: tweakHand(target.handR, -9),
    coat: target.coat.map((v, i) => v * (i % 2 === 1 ? 1.55 : 1.28)),
    hairFront: 3.5,
    hairBack: -3.5,
    hairL: isFemale && target.hairL ? [target.hairL[0] * 1.25, target.hairL[1] * 1.35, target.hairL[2] * 1.45] : target.hairL,
    hairR: isFemale && target.hairR ? [target.hairR[0] * 1.25, target.hairR[1] * 1.35, target.hairR[2] * 1.45] : target.hairR,
    hairBackChain:
      isFemale && target.hairBackChain
        ? [target.hairBackChain[0] * 1.25, target.hairBackChain[1] * 1.35, target.hairBackChain[2] * 1.45]
        : target.hairBackChain,
  });

  return [
    { t: 0, spec: antic, ease: 'linear' },
    { t: lead, spec: mid, ease: 'out' },
    { t: lead + body * D, spec: hit, ease: 'inOut' },
    { t: lead + body * D + settle * D, spec: fall, ease: 'outSoft' },
    { t: D, spec: target, ease: 'inOut' },
  ];
};

const sampleKeys = (keys: Key[], time: number): PoseSpec => {
  if (time <= keys[0].t) return keys[0].spec;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (time <= b.t) {
      const span = b.t - a.t;
      const raw = span > 0 ? (time - a.t) / span : 1;
      return lerpSpec(a.spec, b.spec, applyEase(b.ease, raw));
    }
  }
  return keys[keys.length - 1].spec;
};

interface ClipDef {
  name: ClipName;
  label: string;
  loop: boolean;
  duration: number;
  keys: Key[];
}

const IDLE_DURATION = 4;

const bake = (sk: Skeleton, name: string, loop: boolean, duration: number, specAt: (t: number) => PoseSpec): SampledClip => {
  const frames = Math.max(2, Math.round(duration * FPS) + 1);
  const times: number[] = [];
  const rotations: number[] = [];
  const hips: number[] = [];
  for (let f = 0; f < frames; f++) {
    const t = (f / (frames - 1)) * duration;
    const pose: BuiltPose = buildPose(sk, specAt(t));
    times.push(t);
    for (let b = 0; b < sk.bones.length; b++) {
      const q = pose.rotations[b];
      rotations.push(q[0], q[1], q[2], q[3]);
    }
    hips.push(pose.hips[0], pose.hips[1], pose.hips[2]);
  }
  return { name, duration, loop, times, rotations, hips };
};

export interface ClipMeta {
  name: ClipName;
  label: string;
  duration: number;
  loop: boolean;
  fps: number;
  frames: number;
  bones: number;
}

export const sampleClips = (
  sk: Skeleton,
  profile: VariantProfile = MALE_PROFILE,
): { clips: SampledClip[]; meta: ClipMeta[] } => {
  const P = buildPoseLibrary(profile);
  const isF = profile.id === 'female';
  const def = (
    name: ClipName,
    label: string,
    duration: number,
    target: PoseSpec,
    opt: Parameters<typeof actionKeys>[3],
  ): ClipDef => ({
    name,
    label,
    loop: false,
    duration,
    keys: actionKeys(P.STAND, target, isF, { duration, ...opt }),
  });

  const clipDefs: ClipDef[] = [
    def('overview', '总览 · 自然站姿', 0.9, P.STAND, { duration: 0.9, lead: 0.18, overshoot: 0.02, settle: 0.3 }),
    def('select', '方案选择 · 大幅侧身引流', 1.3, P.SELECT, { duration: 1.3 }),
    def('master', '主控 · 触碰太阳穴决策', 1.5, P.MASTER, { duration: 1.5, lead: 0.3 }),
    def('supervise', isF ? '监督 · 双手交叉凝视' : '监督 · 冷峻侧脸', 1.2, P.SUPERVISE, { duration: 1.2, lead: 0.22 }),
    def('question', '追问 · 前倾抬手发问', 1.3, P.QUESTION, { duration: 1.3 }),
    def('plan', '规划 · 双臂大开托核', 1.3, P.PLAN, { duration: 1.3 }),
    def('exec_main', '主执行 · 弓步大挥臂', 1.2, P.EXEC_MAIN, { duration: 1.2 }),
    def('exec_parallel', '并行执行 · 独立双臂操控', 1.2, P.EXEC_PARALLEL, { duration: 1.2 }),
    def('review', '代码审查 · 偏斜抱臂', 1.4, P.REVIEW, { duration: 1.4 }),
    def('test', '测试 · 跨步冲刺', 1.4, P.TEST, { duration: 1.4, overshoot: 0.09 }),
  ];

  const idleSpec = (time: number): PoseSpec => {
    const w = (Math.PI * 2 * time) / IDLE_DURATION;
    const breath = Math.sin(w * 2);
    const sway = Math.sin(w);
    const wind = Math.sin(w + 0.8);
    return tweak(P.STAND, {
      hipsPos: [sway * 0.005, breath * 0.0022, sway * 0.002],
      hips: [0, sway * 0.5, -sway * 0.5],
      spine: [-breath * 0.35, 0, sway * 0.35],
      chest: [-1.5 - breath * 1.1, 0, 0],
      neck: [breath * 0.4, 0, 0],
      head: [breath * 0.5, -sway * 0.6, 0],
      shoulderL: [0, 0, breath * 0.9],
      shoulderR: [0, 0, -breath * 0.9],
      armL: {
        target: [P.STAND.armL.target[0] + sway * 0.002, P.STAND.armL.target[1] + breath * 0.002, P.STAND.armL.target[2]],
        pole: P.STAND.armL.pole,
      },
      armR: {
        target: [P.STAND.armR.target[0] + sway * 0.002, P.STAND.armR.target[1] + breath * 0.002, P.STAND.armR.target[2]],
        pole: P.STAND.armR.pole,
      },
      coat: P.STAND.coat.map((_, i) => (i % 2 === 1 ? 0.8 + breath * 0.5 : 0.5 + breath * 0.3)),
      hairFront: breath * 0.8,
      hairBack: -breath * 0.6,
      hairL: isF ? [6 + wind * 3, 10 + breath * 4, 14 + wind * 5] : [0, 0, 0],
      hairR: isF ? [6 - wind * 2.5, 10 + breath * 4, 14 - wind * 4.5] : [0, 0, 0],
      hairBackChain: isF ? [8 + breath * 3, 12 + wind * 4, 16 + breath * 5] : [0, 0, 0],
    });
  };

  const clips: SampledClip[] = [];
  const meta: ClipMeta[] = [];
  for (const name of CLIP_NAMES) {
    if (name === 'idle') {
      const c = bake(sk, 'idle', true, IDLE_DURATION, idleSpec);
      clips.push(c);
      meta.push({
        name: 'idle',
        label: '待机 · 呼吸与飘发',
        duration: c.duration,
        loop: true,
        fps: FPS,
        frames: c.times.length,
        bones: sk.bones.length,
      });
      continue;
    }
    const d = clipDefs.find((c) => c.name === name);
    if (!d) continue;
    const c = bake(sk, d.name, d.loop, d.duration, (t) => sampleKeys(d.keys, t));
    clips.push(c);
    meta.push({
      name: d.name,
      label: d.label,
      duration: d.duration,
      loop: d.loop,
      fps: FPS,
      frames: c.times.length,
      bones: sk.bones.length,
    });
  }
  return { clips, meta };
};

export const STABLE_POSES: Record<Exclude<ClipName, 'idle'>, PoseSpec> = (() => {
  const P = buildPoseLibrary(MALE_PROFILE);
  return {
    overview: P.STAND,
    select: P.SELECT,
    master: P.MASTER,
    supervise: P.SUPERVISE,
    question: P.QUESTION,
    plan: P.PLAN,
    exec_main: P.EXEC_MAIN,
    exec_parallel: P.EXEC_PARALLEL,
    review: P.REVIEW,
    test: P.TEST,
  };
})();

export { mirrorHand, mirrorLimb };
