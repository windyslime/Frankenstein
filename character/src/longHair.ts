// 角色生成器 · 女版飘逸长发
// 参考定稿剪影：中分蓬松发顶 + 沿双颊与肩部向外波浪飘扬的多层发束 + 细灰发丝高光线。
// 每缕发束均为闭合扁椭圆放样体，绑定到 head 与 hair_L/R/back 三段骨链，动作切换时自然扬起回落。

import { LINE, SLOT } from './config';
import { V3, add, addScaled, cross, lerp, norm, smoothstep, sub } from './math';
import { Part, Ring, Weights, loftPart, superRing, tubePart, wMix } from './mesh';
import { VariantProfile } from './variants';

export interface HairLockSpec {
  name: string;
  /** 绑定骨链前缀：'hair_L' | 'hair_R' | 'hair_back' */
  chain: 'hair_L' | 'hair_R' | 'hair_back';
  /** 沿发束的控制点（世界坐标，绑定姿态）。 */
  pts: V3[];
  /** 半宽（沿发片展开方向，米）。 */
  width: number;
  /** 半厚（垂直发片法线方向，米）。 */
  thick: number;
  /** 发束朝外侧的参考方向（用于稳定截面姿态）。 */
  outHint: V3;
  /** 是否在表面附着一条细灰发丝高光线。 */
  highlight?: boolean;
  /** 细线粗细倍率。 */
  lineWeight?: number;
}

/** Catmull-Rom 样条采样，让发束呈柔和的 S 形波浪弧线。 */
const catmullRom = (pts: V3[], t: number): V3 => {
  const n = pts.length - 1;
  const u = Math.max(0, Math.min(n - 1e-6, t * n));
  const i = Math.floor(u);
  const f = u - i;
  const p0 = pts[Math.max(0, i - 1)];
  const p1 = pts[i];
  const p2 = pts[Math.min(n, i + 1)];
  const p3 = pts[Math.min(n, i + 2)];
  const f2 = f * f;
  const f3 = f2 * f;
  const calc = (a: number, b: number, c: number, d: number): number =>
    0.5 *
    (2 * b +
      (-a + c) * f +
      (2 * a - 5 * b + 4 * c - d) * f2 +
      (-a + 3 * b - 3 * c + d) * f3);
  return [
    calc(p0[0], p1[0], p2[0], p3[0]),
    calc(p0[1], p1[1], p2[1], p3[1]),
    calc(p0[2], p1[2], p2[2], p3[2]),
  ];
};

const lockWeights = (chain: HairLockSpec['chain'], t: number): Weights => {
  const b1 = `${chain}_01`;
  const b2 = `${chain}_02`;
  const b3 = `${chain}_03`;
  const wHead = 1 - smoothstep(0.05, 0.24, t);
  const w1 = smoothstep(0.05, 0.24, t) * (1 - smoothstep(0.32, 0.56, t));
  const w2 = smoothstep(0.32, 0.56, t) * (1 - smoothstep(0.64, 0.86, t));
  const w3 = smoothstep(0.64, 0.86, t);
  return wMix(['head', wHead], [b1, w1], [b2, w2], [b3, w3]);
};

const buildLock = (spec: HairLockSpec): Part[] => {
  const N = 22;
  const rings: Ring[] = [];
  const hiPath: Array<{ p: V3; w: Weights }> = [];
  const centers: V3[] = [];
  for (let k = 0; k <= N; k++) centers.push(catmullRom(spec.pts, k / N));

  for (let k = 0; k <= N; k++) {
    const t = k / N;
    const c = centers[k];
    const prev = centers[Math.max(0, k - 1)];
    const next = centers[Math.min(N, k + 1)];
    const tang = norm(sub(next, prev));
    // 让发片扁面法线朝向 outHint（正面/外侧），宽度方向沿发片切向展开
    let widthDir = cross(tang, spec.outHint);
    if (Math.hypot(widthDir[0], widthDir[1], widthDir[2]) < 1e-4) {
      widthDir = cross(tang, [0, 0, 1]);
    }
    widthDir = norm(widthDir);
    const thickDir = norm(cross(widthDir, tang));

    // 根部丰盈、中段饱满、发尾收尖呈飘扬锐角
    const profileW =
      t < 0.15
        ? lerp(0.75, 1.0, t / 0.15)
        : t < 0.72
          ? lerp(1.0, 0.82, (t - 0.15) / 0.57)
          : lerp(0.82, 0.14, Math.pow((t - 0.72) / 0.28, 1.15));
    const profileT =
      t < 0.7
        ? lerp(0.95, 0.78, t / 0.7)
        : lerp(0.78, 0.22, Math.pow((t - 0.7) / 0.3, 1.1));

    const rw = spec.width * profileW;
    const rt = spec.thick * profileT;
    const w = lockWeights(spec.chain, t);
    rings.push(superRing(c, widthDir, thickDir, rw, rt, 12, w, 2.2));

    if (spec.highlight && k >= 1 && k <= N - 1) {
      const outN =
        spec.outHint[0] * thickDir[0] + spec.outHint[1] * thickDir[1] + spec.outHint[2] * thickDir[2] >= 0
          ? thickDir
          : ([-thickDir[0], -thickDir[1], -thickDir[2]] as V3);
      hiPath.push({ p: addScaled(c, outN, rt + LINE.lift * 1.1), w });
    }
  }

  const out: Part[] = [
    loftPart(spec.name, rings, {
      capStart: 'round',
      capEnd: 'round',
      capLenStart: spec.thick * 0.7,
      capLenEnd: spec.width * 0.35,
      capSteps: 3,
      hull: LINE.hullFine,
      slot: SLOT.head,
    }),
  ];

  if (spec.highlight && hiPath.length >= 4) {
    const lw = spec.lineWeight ?? 0.92;
    out.push(
      tubePart(`${spec.name}_hi`, hiPath, (t) => LINE.radius * lw * (1 - 0.72 * Math.pow(t, 2.2)), {
        slot: SLOT.head,
      }),
    );
  }
  return out;
};

const mirrorLock = (spec: HairLockSpec): HairLockSpec => ({
  ...spec,
  name: spec.name.replace(/_L$/, '_R'),
  chain: spec.chain === 'hair_L' ? 'hair_R' : spec.chain === 'hair_R' ? 'hair_L' : 'hair_back',
  pts: spec.pts.map(([x, y, z]) => [-x, y, z] as V3),
  outHint: [-spec.outHint[0], spec.outHint[1], spec.outHint[2]],
});

/** 生成女版全套长发发束与中分波浪高光线。 */
export const buildFemaleLongHair = (profile: VariantProfile): Part[] => {
  void profile;
  const parts: Part[] = [];

  // 左侧（+X）6 缕分层波浪长发：从贴脸中分刘海 → 垂肩主波浪 → 外扬空中飘发
  const leftLocks: HairLockSpec[] = [
    // 1. 贴脸中分前刘海大波浪（衬托无五官纯黑鹅蛋脸）
    {
      name: 'hair_front_wave_L',
      chain: 'hair_L',
      pts: [
        [0.016, 1.792, 0.056],
        [0.068, 1.742, 0.068],
        [0.088, 1.662, 0.052],
        [0.106, 1.565, 0.036],
        [0.148, 1.468, 0.025],
        [0.205, 1.388, 0.018],
        [0.238, 1.345, 0.032],
      ],
      width: 0.038,
      thick: 0.019,
      outHint: [0.45, 0.1, 0.88],
      highlight: true,
      lineWeight: 1.05,
    },
    // 2. 侧颊主发束（丰厚 S 形垂落至胸肩外侧）
    {
      name: 'hair_side_main_L',
      chain: 'hair_L',
      pts: [
        [0.032, 1.805, 0.022],
        [0.095, 1.735, 0.028],
        [0.125, 1.64, 0.012],
        [0.155, 1.535, -0.008],
        [0.195, 1.43, -0.018],
        [0.232, 1.325, -0.01],
        [0.215, 1.235, 0.006],
      ],
      width: 0.05,
      thick: 0.024,
      outHint: [0.7, 0.05, 0.7],
      highlight: true,
      lineWeight: 1.0,
    },
    // 3. 空中外扬飘逸发束（标志性的水平微翘大波浪）
    {
      name: 'hair_billow_mid_L',
      chain: 'hair_L',
      pts: [
        [0.048, 1.79, -0.02],
        [0.11, 1.71, -0.022],
        [0.165, 1.615, -0.03],
        [0.232, 1.532, -0.034],
        [0.288, 1.482, -0.022],
        [0.328, 1.505, -0.005],
      ],
      width: 0.042,
      thick: 0.018,
      outHint: [0.65, 0.25, 0.7],
      highlight: true,
      lineWeight: 0.9,
    },
    // 4. 下层外扩飞舞发梢（肩线下方二次波浪翘起）
    {
      name: 'hair_billow_low_L',
      chain: 'hair_L',
      pts: [
        [0.052, 1.745, -0.058],
        [0.118, 1.645, -0.064],
        [0.172, 1.53, -0.068],
        [0.228, 1.415, -0.062],
        [0.285, 1.345, -0.045],
        [0.312, 1.375, -0.025],
      ],
      width: 0.044,
      thick: 0.02,
      outHint: [0.75, 0.1, 0.6],
      highlight: true,
      lineWeight: 0.85,
    },
    // 5. 细碎高扬飞丝（顶部外侧轻盈凌空发梢）
    {
      name: 'hair_wisp_top_L',
      chain: 'hair_L',
      pts: [
        [0.035, 1.798, 0.0],
        [0.105, 1.732, 0.004],
        [0.178, 1.668, 0.002],
        [0.248, 1.635, 0.008],
        [0.295, 1.66, 0.016],
      ],
      width: 0.018,
      thick: 0.009,
      outHint: [0.4, 0.4, 0.8],
      highlight: true,
      lineWeight: 0.72,
    },
    // 6. 垂背侧发瀑（衔接侧发与后背长发，保证侧视角饱满无断层）
    {
      name: 'hair_shoulder_back_L',
      chain: 'hair_L',
      pts: [
        [0.045, 1.775, -0.078],
        [0.1, 1.665, -0.098],
        [0.135, 1.54, -0.108],
        [0.165, 1.41, -0.115],
        [0.198, 1.29, -0.11],
        [0.222, 1.195, -0.095],
      ],
      width: 0.052,
      thick: 0.025,
      outHint: [0.65, 0.0, -0.75],
      highlight: true,
      lineWeight: 0.85,
    },
  ];

  // 后背 3 缕主长发瀑（垂落至肩胛以下并微向后扬起）
  const backLocks: HairLockSpec[] = [
    {
      name: 'hair_back_center',
      chain: 'hair_back',
      pts: [
        [0.0, 1.79, -0.095],
        [0.0, 1.67, -0.128],
        [0.006, 1.53, -0.138],
        [-0.008, 1.39, -0.145],
        [0.005, 1.26, -0.155],
        [0.0, 1.165, -0.175],
      ],
      width: 0.072,
      thick: 0.028,
      outHint: [0, 0.05, -1],
      highlight: true,
      lineWeight: 0.9,
    },
    {
      name: 'hair_back_L',
      chain: 'hair_back',
      pts: [
        [0.042, 1.78, -0.092],
        [0.075, 1.66, -0.122],
        [0.098, 1.525, -0.132],
        [0.118, 1.395, -0.14],
        [0.142, 1.275, -0.145],
        [0.165, 1.185, -0.152],
      ],
      width: 0.06,
      thick: 0.026,
      outHint: [0.35, 0.05, -0.94],
      highlight: true,
      lineWeight: 0.85,
    },
    {
      name: 'hair_back_R',
      chain: 'hair_back',
      pts: [
        [-0.042, 1.78, -0.092],
        [-0.075, 1.66, -0.122],
        [-0.098, 1.525, -0.132],
        [-0.118, 1.395, -0.14],
        [-0.142, 1.275, -0.145],
        [-0.165, 1.185, -0.152],
      ],
      width: 0.06,
      thick: 0.026,
      outHint: [-0.35, 0.05, -0.94],
      highlight: true,
      lineWeight: 0.85,
    },
  ];

  // 右侧与左侧做轻微非对称微调（发梢高度略错开，避免机械镜像感）
  const rightLocks = leftLocks.map((lock, i) => {
    const m = mirrorLock(lock);
    const dy = i % 2 === 0 ? 0.012 : -0.014;
    const dz = i % 2 === 0 ? 0.008 : -0.006;
    m.pts = m.pts.map(([x, y, z], idx) =>
      idx < 2 ? [x, y, z] : [x, y + dy * (idx / m.pts.length), z + dz * (idx / m.pts.length)],
    );
    return m;
  });

  for (const spec of [...leftLocks, ...rightLocks, ...backLocks]) {
    parts.push(...buildLock(spec));
  }

  // 中分发顶弧形光泽线（呼应参考图头顶精致银白分缝光泽）
  for (const s of [1, -1]) {
    for (const [zOff, wScale] of [
      [0.048, 1.0],
      [0.02, 0.85],
      [-0.015, 0.8],
    ]) {
      const path: Array<{ p: V3; w: Weights }> = [];
      for (let k = 0; k <= 14; k++) {
        const t = k / 14;
        const x = s * lerp(0.008, 0.098, Math.pow(t, 0.85));
        const y = lerp(1.816, 1.712, Math.pow(t, 1.45)) + 0.012 * Math.sin(Math.PI * t);
        const z = zOff + 0.016 * Math.sin(Math.PI * t) - 0.018 * t;
        path.push({ p: [x, y, z], w: wMix(['head', 1 - 0.3 * t], [`hair_${s > 0 ? 'L' : 'R'}_01`, 0.3 * t]) });
      }
      parts.push(
        tubePart(`hair_part_sheen_${s > 0 ? 'L' : 'R'}`, path, (t) => LINE.radius * wScale * (1 - 0.65 * Math.pow(t, 2)), {
          slot: SLOT.head,
        }),
      );
    }
  }

  return parts;
};
