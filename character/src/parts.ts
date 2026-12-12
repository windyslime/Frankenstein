// 角色生成器 · 部件
// 每个部件都是闭合实体（描边外壳在轮廓处露出细灰线），另加显式细线交代发丝、衣褶、翻领边缘与下颌轮廓。
// 支持男版（短发利落风衣）与女版（中分飘逸长发、收腰宽翻领风衣、高跟短靴）。

import { FingerSpec, LINE, SLOT } from './config';
import { buildFemaleLongHair } from './longHair';
import { DEG, V3, add, addScaled, cross, lerp, norm, smoothstep } from './math';
import {
  Part,
  Ring,
  Weights,
  gridPart,
  loftPart,
  mirrorPart,
  ring,
  shellPart,
  superRing,
  tubePart,
  w1,
  wMix,
} from './mesh';
import { createShapes, lifted, surfaceNormal, thetaAtX } from './shapes';
import { MALE_PROFILE, VariantProfile } from './variants';
import { createWeights } from './weights';

const X: V3 = [1, 0, 0];
const Y: V3 = [0, 1, 0];
const Z: V3 = [0, 0, 1];

const sideSign = (side: 'L' | 'R'): number => (side === 'L' ? 1 : -1);
const mirrorV = (v: V3, side: 'L' | 'R'): V3 => (side === 'L' ? v : [-v[0], v[1], v[2]]);

/** 正面加密的角度分布：让侧脸轮廓有足够采样。 */
const warpAngle = (u: number): number => u - (0.55 * Math.sin(2 * u)) / 2;

export const buildParts = (profile: VariantProfile = MALE_PROFILE): Part[] => {
  const B = profile.body;
  const shapes = createShapes(profile);
  const weights = createWeights(profile);
  const { torsoPoint, skirtPoint, headPoint, hairPoint, torsoFrontZ } = shapes;
  const { torsoW, skirtW, coatW, sleeveW, legW, bootShaftW, footW, neckW, hairW, fingerW, palmW } = weights;

  const armTotal = B.upperArm + B.foreArm;
  const ELBOW_T = B.upperArm / armTotal;
  const wristOf = (side: 'L' | 'R'): V3 => [sideSign(side) * (B.shoulderX + armTotal), B.shoulderY, -0.008];

  // ============================================================ 头与颈
  const headPart = (): Part => {
    const SEG = 72;
    const N = 66;
    const rings: Ring[] = [];
    const y0 = B.chinY;
    const y1 = B.vertexY - 0.003;
    for (let k = 0; k <= N; k++) {
      const y = lerp(y0, y1, k / N);
      rings.push(ring([0, 0, 0], SEG, (u) => headPoint(y, warpAngle(u)), w1('head')));
    }
    return loftPart('head', rings, {
      capStart: 'flat',
      capEnd: 'round',
      capLenEnd: 0.003,
      hull: LINE.hull,
      slot: SLOT.head,
    });
  };

  const earPart = (side: 'L' | 'R'): Part => {
    const s = sideSign(side);
    const earScale = profile.id === 'female' ? 0.88 : 1.0;
    const c: V3 = [s * (profile.id === 'female' ? 0.065 : 0.0705), B.eyeY - 0.028, -0.014];
    const up = norm([s * 0.05, 1, -0.2]);
    const out = norm([s * 1, -0.06, 0.12]);
    const back = norm(cross(up, out));
    const rings: Ring[] = [];
    for (const t of [-0.92, -0.65, -0.3, 0.05, 0.4, 0.72, 0.93]) {
      const k = Math.sqrt(Math.max(0.04, 1 - t * t));
      rings.push(
        superRing(
          addScaled(c, up, t * 0.021 * earScale),
          out,
          back,
          0.008 * earScale,
          0.011 * earScale * (0.5 + 0.5 * k),
          12,
          w1('head'),
          2.2,
        ),
      );
    }
    return loftPart(`ear_${side}`, rings, {
      capStart: 'round',
      capEnd: 'round',
      capLenStart: 0.006 * earScale,
      capLenEnd: 0.006 * earScale,
      capSteps: 3,
      hull: LINE.hullFine,
      slot: SLOT.head,
    });
  };

  const neckPart = (): Part => {
    const rings: Ring[] = [];
    const rBase = profile.id === 'female' ? 0.039 : 0.046;
    const rDepth = profile.id === 'female' ? 0.043 : 0.051;
    for (let k = 0; k <= 10; k++) {
      const t = k / 10;
      const y = lerp(B.neckBaseY - 0.03, B.chinY + 0.035, t);
      rings.push(superRing([0, y, -0.008 + 0.014 * t], X, Z, rBase - 0.002 * t, rDepth, 22, neckW, 2));
    }
    return loftPart('neck', rings, { capStart: 'flat', capEnd: 'flat', hull: LINE.hull, slot: SLOT.throat });
  };

  // ============================================================ 头发
  const hairCapPart = (): Part => {
    const rows = 46;
    const yBottom = profile.longHair ? 1.57 : 1.652;
    const yTop = profile.hairTopY - 0.0005;
    return gridPart(
      'hair',
      64,
      rows,
      (u, v) => {
        if (v === 0) {
          const th = lerp(152 * DEG, 208 * DEG, u);
          return { p: [0.04 * Math.sin(th), yBottom - 0.014, 0.002 + 0.043 * Math.cos(th)] as V3, w: w1('head') };
        }
        const y = lerp(yBottom, yTop, Math.pow((v - 1 / rows) / (1 - 1 / rows), 0.92));
        const start = profile.hairlineDeg(y) * DEG;
        const th = lerp(start, Math.PI * 2 - start, u);
        const p = hairPoint(y, th);
        return { p, w: hairW(p) };
      },
      { hull: LINE.hull, slot: SLOT.head, inside: [0, B.eyeY + 0.01, 0] },
    );
  };

  const strandOverTop = (th0: number, th1: number, yStart: number, yPeak: number, yEnd: number, weight = 1): Part => {
    const pts: Array<{ p: V3; w: Weights }> = [];
    const n = 30;
    for (let k = 0; k <= n; k++) {
      const s = k / n;
      const th = lerp(th0, th1, smoothstep(0.08, 0.95, s)) * DEG;
      const y =
        s < 0.4
          ? lerp(yStart, yPeak, 1 - Math.pow(1 - s / 0.4, 2))
          : lerp(yPeak, yEnd, Math.pow((s - 0.4) / 0.6, 1.6));
      const p = lifted(hairPoint, y, th, LINE.lift);
      pts.push({ p, w: hairW(p) });
    }
    return tubePart('hair_strand', pts, (t) => LINE.radius * weight * (1 - 0.8 * Math.pow(t, 2.6)), { slot: SLOT.head });
  };

  const strandSide = (side: 'L' | 'R', th0: number, y0: number, th1: number, y1: number): Part => {
    const s = sideSign(side);
    const pts: Array<{ p: V3; w: Weights }> = [];
    const n = 20;
    for (let k = 0; k <= n; k++) {
      const t = k / n;
      const th = s * lerp(th0, th1, smoothstep(0, 1, t)) * DEG;
      const y = lerp(y0, y1, Math.pow(t, 1.3));
      const p = lifted(hairPoint, y, th, LINE.lift);
      pts.push({ p, w: hairW(p) });
    }
    return tubePart(`hair_side_${side}`, pts, (t) => LINE.radius * 0.9 * (1 - 0.8 * Math.pow(t, 2.2)), { slot: SLOT.head });
  };

  const maleHairLines = (): Part[] => [
    strandOverTop(0, 176, 1.797, 1.902, 1.8, 1.0),
    strandOverTop(13, 168, 1.798, 1.9, 1.82, 0.85),
    strandOverTop(-14, -170, 1.798, 1.901, 1.81, 0.85),
    strandOverTop(29, 158, 1.8, 1.893, 1.84, 0.85),
    strandOverTop(-31, -160, 1.8, 1.895, 1.83, 0.85),
    strandOverTop(46, 146, 1.802, 1.881, 1.86, 0.8),
    strandOverTop(-48, -148, 1.802, 1.883, 1.85, 0.8),
    strandSide('L', 78, 1.762, 150, 1.7),
    strandSide('R', 78, 1.762, 150, 1.7),
    strandSide('L', 96, 1.74, 158, 1.676),
    strandSide('R', 96, 1.74, 158, 1.676),
  ];

  // ============================================================ 面部轮廓线（无五官纯剪影仅保留下颌边线）
  const faceLine = (name: string, slot: number, pts: Array<[number, number]>, weight = 1): Part => {
    const path = pts.map(([y, th]) => {
      const p = lifted(headPoint, y, th * DEG, LINE.lift);
      return { p, w: w1('head') };
    });
    return tubePart(name, path, LINE.radius * weight, { slot });
  };

  const faceLines = (): Part[] => {
    const parts: Part[] = [];
    for (const s of [1, -1]) {
      const jaw: Array<[number, number]> = [];
      for (let k = 0; k <= 14; k++) {
        const t = k / 14;
        jaw.push([lerp(B.chinY + 0.009, B.chinY + 0.068, Math.pow(t, 1.2)), s * lerp(22, 86, t)]);
      }
      parts.push(faceLine('jaw', SLOT.head, jaw, 0.92));
    }
    return parts;
  };

  // ============================================================ 躯干与外套
  const torsoTopY = profile.id === 'female' ? 1.462 : 1.522;
  const torsoBottomY = profile.id === 'female' ? 0.86 : 0.88;

  const torsoPart = (): Part => {
    const rings: Ring[] = [];
    const N = 34;
    for (let k = 0; k <= N; k++) {
      const y = lerp(torsoBottomY, torsoTopY, k / N);
      rings.push(ring([0, 0, 0], 48, (th) => torsoPoint(y, th), torsoW));
    }
    return loftPart('torso', rings, {
      capStart: 'flat',
      capEnd: 'flat',
      hull: LINE.hull,
      slot: SLOT.torso,
    });
  };

  const torsoSlot = (p: V3): number => (p[1] > B.waistY + 0.13 && p[2] > -0.03 ? SLOT.chest : SLOT.torso);

  const skirtPart = (): Part => {
    const rings: Ring[] = [];
    const N = 22;
    for (let k = 0; k <= N; k++) {
      const y = lerp(B.hemY, B.waistY, k / N);
      rings.push(ring([0, 0, 0], 60, (th) => skirtPoint(y, th), skirtW));
    }
    return loftPart('skirt', rings, { capStart: 'none', capEnd: 'none', hull: LINE.hull, slot: SLOT.torso });
  };

  const beltPart = (): Part => {
    const wy = B.waistY;
    const prof: Array<[number, number]> = [
      [-0.004, wy - 0.018],
      [0.0045, wy - 0.016],
      [0.0068, wy - 0.011],
      [0.0068, wy + 0.019],
      [0.0045, wy + 0.024],
      [-0.004, wy + 0.026],
    ];
    const rings = prof.map(([off, y]) =>
      ring([0, 0, 0], 48, (th) => addScaled(torsoPoint(y, th), surfaceNormal(torsoPoint, y, th), off), torsoW),
    );
    rings.push(rings[0]);
    return loftPart('belt', rings, { capStart: 'none', capEnd: 'none', hull: LINE.hullFine, slot: SLOT.torso });
  };

  const bucklePart = (): Part => {
    const by = B.waistY + 0.004;
    const zc = torsoFrontZ(0, by) + 0.0095;
    const rings: Ring[] = [];
    for (const x of [-0.016, -0.011, 0.011, 0.016]) {
      const k = Math.abs(x) > 0.014 ? 0.85 : 1;
      rings.push(superRing([x, by, zc], Y, Z, 0.0155 * k, 0.0045 * k, 10, torsoW, 4));
    }
    return loftPart('buckle', rings, { capStart: 'flat', capEnd: 'flat', material: 'accent', slot: SLOT.torso });
  };

  const buttonPart = (x: number, y: number): Part => {
    const th = thetaAtX(torsoPoint, y, x);
    const base = torsoPoint(y, th);
    const n = surfaceNormal(torsoPoint, y, th);
    const rings: Ring[] = [];
    for (const [d, r] of [
      [0.0005, 0.008],
      [0.004, 0.008],
      [0.0052, 0.005],
    ]) {
      const c = addScaled(base, n, d);
      const t = norm(cross(n, Y));
      const b = cross(n, t);
      rings.push(superRing(c, t, b, r, r, 10, torsoW, 2));
    }
    return loftPart('button', rings, {
      capStart: 'flat',
      capEnd: 'flat',
      material: 'accent',
      slot: y > B.waistY + 0.13 ? SLOT.chest : SLOT.torso,
    });
  };

  const collarPart = (): Part => {
    const psiMax = 152 * DEG;
    const isWide = profile.lapelStyle === 'wide-framed';
    const baseY = B.neckBaseY - 0.025;
    const topY = isWide ? B.neckBaseY + 0.08 : B.neckBaseY + 0.061;
    const rScale = profile.id === 'female' ? 0.9 : 1.0;
    return shellPart(
      'collar',
      44,
      7,
      (u, v) => {
        const psi = lerp(-psiMax, psiMax, u);
        const th = Math.PI - psi;
        const front = Math.abs(psi) / psiMax;
        const yb = baseY + 0.012 * front;
        const yt = topY - (isWide ? 0.036 : 0.048) * Math.pow(front, 1.4);
        const y = lerp(yb, yt, v);
        const rb = (0.07 + 0.012 * front) * rScale;
        const rt = (0.068 + (isWide ? 0.046 : 0.03) * Math.pow(front, 1.9)) * rScale;
        const r = lerp(rb, rt, Math.pow(v, 0.8));
        const p: V3 = [r * Math.sin(th) * 0.96, y, r * Math.cos(th) * 1.06 - 0.004];
        return { p, w: wMix(['chest', 1 - 0.5 * v], ['neck', 0.5 * v]) };
      },
      0.007,
      { hull: LINE.hull, slot: SLOT.throat, inside: [0, B.neckBaseY + 0.03, 0] },
    );
  };

  const lapelTopY = B.neckBaseY - 0.015;
  const lapelBotY = B.waistY + 0.14;

  const lapelPoint = (side: 'L' | 'R', u: number, v: number): V3 => {
    const s = sideSign(side);
    const isWide = profile.lapelStyle === 'wide-framed';
    const y = lerp(lapelTopY, lapelBotY, v);
    const xi = lerp(isWide ? 0.042 : 0.05, -0.014, v);
    const notch =
      (isWide ? 0.024 : 0.016) * Math.exp(-Math.pow((v - 0.22) / 0.07, 2)) -
      (isWide ? 0.016 : 0.012) * Math.exp(-Math.pow((v - 0.11) / 0.05, 2));
    const xo = lerp(isWide ? 0.116 : 0.104, -0.014, Math.pow(v, 0.82)) + notch;
    const x = s * lerp(xi, xo, u);
    const lift = side === 'L' ? lerp(0.004, 0.009, u) : lerp(0.002, 0.006, u);
    return [x, y, torsoFrontZ(x, y) + lift];
  };

  const lapelPart = (side: 'L' | 'R'): Part =>
    shellPart(
      `lapel_${side}`,
      8,
      16,
      (u, v) => {
        const p = lapelPoint(side, u, v);
        return { p, w: torsoW(p) };
      },
      0.0045,
      { hull: LINE.hullFine, slot: SLOT.chest, inside: [0, B.chestY + 0.05, 0] },
    );

  const coatLine = (name: string, pts: Array<[number, number]>, weight = 1, slot = SLOT.torso): Part => {
    const path = pts.map(([y, x]) => {
      const fn = y >= B.waistY ? torsoPoint : skirtPoint;
      const th = thetaAtX(fn, y, x);
      const p = lifted(fn, y, th, LINE.lift);
      return { p, w: coatW(p) };
    });
    return tubePart(name, path, LINE.radius * weight, { slot });
  };

  const coatLines = (): Part[] => {
    const parts: Part[] = [];
    // 门襟
    const placket: Array<[number, number]> = [];
    for (let k = 0; k <= 26; k++) {
      const t = k / 26;
      placket.push([lerp(lapelBotY, B.hemY + 0.004, t), lerp(-0.014, -0.034, t)]);
    }
    parts.push(coatLine('placket', placket, 1.05));

    // 下摆开衩
    const slitA: Array<[number, number]> = [];
    const slitB: Array<[number, number]> = [];
    for (let k = 0; k <= 8; k++) {
      const t = k / 8;
      const y = lerp(B.hemY + 0.2, B.hemY + 0.004, t);
      slitA.push([y, lerp(0.03, 0.008, t)]);
      slitB.push([y, lerp(0.03, 0.056, t)]);
    }
    parts.push(coatLine('slit_a', slitA, 0.95));
    parts.push(coatLine('slit_b', slitB, 0.95));

    // 下摆线
    const hem: Array<{ p: V3; w: Weights }> = [];
    const HN = 72;
    for (let k = 0; k <= HN; k++) {
      const th = (k / HN) * Math.PI * 2;
      const p = lifted(skirtPoint, B.hemY + 0.004, th, LINE.lift);
      hem.push({ p, w: skirtW(p) });
    }
    parts.push(tubePart('hem', hem, LINE.radius, { slot: SLOT.torso }));

    // 衣褶
    const folds: Array<[number, number, number, number]> = [
      [64, B.hipJointY, B.hemY + 0.07, 8],
      [-66, B.hipJointY, B.hemY + 0.07, -8],
      [118, B.hipJointY + 0.02, B.hemY + 0.04, 6],
      [-120, B.hipJointY + 0.02, B.hemY + 0.04, -6],
      [18, B.hipJointY - 0.08, B.hemY + 0.04, 5],
      [-24, B.hipJointY - 0.11, B.hemY + 0.04, -4],
      [152, B.hipJointY - 0.03, B.hemY + 0.07, -4],
      [-152, B.hipJointY - 0.03, B.hemY + 0.07, 4],
    ];
    folds.forEach(([th0, y0, y1, drift], idx) => {
      const path: Array<{ p: V3; w: Weights }> = [];
      for (let k = 0; k <= 16; k++) {
        const t = k / 16;
        const y = lerp(y0, y1, t);
        const th = (th0 + drift * t * t) * DEG;
        const p = lifted(skirtPoint, y, th, LINE.lift);
        path.push({ p, w: skirtW(p) });
      }
      parts.push(tubePart(`fold_${idx}`, path, LINE.radius * 0.9, { slot: SLOT.torso }));
    });

    // 袋盖
    for (const s of [1, -1]) {
      const path: Array<{ p: V3; w: Weights }> = [];
      for (let k = 0; k <= 10; k++) {
        const t = k / 10;
        const th = s * lerp(52, 86, t) * DEG;
        const p = lifted(skirtPoint, B.hipJointY + 0.055 - 0.014 * t, th, LINE.lift);
        path.push({ p, w: skirtW(p) });
      }
      parts.push(tubePart('pocket', path, LINE.radius, { slot: SLOT.torso }));
    }

    // 翻领缺口线 + 女版宽翻领清晰外描边（还原参考图醒目白边翻领）
    for (const side of ['L', 'R'] as const) {
      const notchPath: Array<{ p: V3; w: Weights }> = [];
      for (let k = 0; k <= 6; k++) {
        const p = addScaled(lapelPoint(side, k / 6, 0.14), Z, LINE.lift);
        notchPath.push({ p, w: torsoW(p) });
      }
      parts.push(tubePart(`lapel_notch_${side}`, notchPath, LINE.radius * 0.95, { slot: SLOT.chest }));

      if (profile.lapelStyle === 'wide-framed') {
        const outerEdge: Array<{ p: V3; w: Weights }> = [];
        for (let k = 0; k <= 18; k++) {
          const p = addScaled(lapelPoint(side, 1, k / 18), Z, LINE.lift * 1.15);
          outerEdge.push({ p, w: torsoW(p) });
        }
        parts.push(tubePart(`lapel_outer_${side}`, outerEdge, LINE.radius * 1.12, { slot: SLOT.chest }));
      }
    }

    // 后中缝
    const backSeam: Array<{ p: V3; w: Weights }> = [];
    for (let k = 0; k <= 30; k++) {
      const y = lerp(torsoTopY - 0.03, B.hemY + 0.004, k / 30);
      const fn = y >= B.waistY ? torsoPoint : skirtPoint;
      const p = lifted(fn, y, Math.PI, LINE.lift);
      backSeam.push({ p, w: coatW(p) });
    }
    parts.push(tubePart('back_seam', backSeam, LINE.radius * 0.95, { slot: SLOT.torso }));

    // 肩线
    const shScale = B.shoulderX / 0.16;
    for (const s of [1, -1]) {
      parts.push(
        coatLine(
          `shoulder_${s > 0 ? 'L' : 'R'}`,
          [
            [B.shoulderY + 0.03, s * 0.072 * shScale],
            [B.shoulderY + 0.024, s * 0.102 * shScale],
            [B.shoulderY + 0.016, s * 0.132 * shScale],
            [B.shoulderY + 0.007, s * 0.158 * shScale],
          ],
          0.95,
        ),
      );
    }
    return parts;
  };

  // ============================================================ 手臂
  const sleevePart = (side: 'L' | 'R'): Part => {
    const s = sideSign(side);
    const rings: Ring[] = [];
    const N = 26;
    for (let k = 0; k <= N; k++) {
      const t = k / N;
      const r = profile.armRadius(t);
      rings.push(
        superRing([s * (B.shoulderX + t * armTotal), B.shoulderY, -0.008], [0, 0, s], Y, r, r * 1.04, 22, sleeveW(side), 2.1),
      );
    }
    return loftPart(`sleeve_${side}`, rings, {
      capStart: 'round',
      capLenStart: profile.armRadius(0) * 0.95,
      capEnd: 'flat',
      hull: LINE.hull,
      slot: side === 'L' ? SLOT.left_arm : SLOT.right_arm,
    });
  };

  const cuffPart = (side: 'L' | 'R'): Part => {
    const s = sideSign(side);
    const x0 = B.shoulderX + armTotal - 0.056;
    const x1 = B.shoulderX + armTotal - 0.004;
    const prof: Array<[number, number]> = [
      [-0.003, x0],
      [0.004, x0 + 0.002],
      [0.0056, x0 + 0.006],
      [0.0056, x1 - 0.004],
      [0.004, x1],
      [-0.003, x1 + 0.002],
    ];
    const rings = prof.map(([off, x]) => {
      const r = profile.armRadius((x - B.shoulderX) / armTotal) + off;
      return superRing([s * x, B.shoulderY, -0.008], [0, 0, s], Y, r, r * 1.04, 22, w1(`forearm_${side}`), 2.1);
    });
    rings.push(rings[0]);
    return loftPart(`cuff_${side}`, rings, {
      capStart: 'none',
      capEnd: 'none',
      hull: LINE.hullFine,
      slot: side === 'L' ? SLOT.left_arm : SLOT.right_arm,
    });
  };

  const sleeveLines = (side: 'L' | 'R'): Part[] => {
    const s = sideSign(side);
    const parts: Part[] = [];
    const specs: Array<[number, number, number, number]> = [
      [ELBOW_T - 0.035, -70, 55, 0.012],
      [ELBOW_T + 0.04, -55, 40, -0.01],
      [ELBOW_T - 0.13, -40, 30, 0.008],
    ];
    specs.forEach(([t, a0, a1, slant], idx) => {
      const r = profile.armRadius(t) + LINE.lift;
      const path: Array<{ p: V3; w: Weights }> = [];
      for (let k = 0; k <= 10; k++) {
        const u = k / 10;
        const a = lerp(a0, a1, u) * DEG;
        const tt = t + slant * Math.sin(Math.PI * u);
        const p: V3 = [
          s * (B.shoulderX + tt * armTotal),
          B.shoulderY + r * 1.04 * Math.sin(a),
          -0.008 + r * Math.cos(a),
        ];
        path.push({ p, w: sleeveW(side)(p) });
      }
      parts.push(
        tubePart(`elbow_fold_${side}_${idx}`, path, LINE.radius * 0.9, {
          slot: side === 'L' ? SLOT.left_arm : SLOT.right_arm,
        }),
      );
    });
    return parts;
  };

  // ============================================================ 手
  const palmPart = (side: 'L' | 'R'): Part => {
    const s = sideSign(side);
    const W = wristOf(side);
    const k = B.palm / 0.1;
    const slim = profile.id === 'female' ? 0.85 : 1.0;
    const table: Array<[number, number, number, number]> = [
      [-0.014 * k, 0.027 * slim, 0.021 * slim, 0.0],
      [0.02 * k, 0.034 * slim, 0.019 * slim, 0.002],
      [0.055 * k, 0.042 * slim, 0.0165 * slim, 0.002],
      [0.085 * k, 0.0445 * slim, 0.0145 * slim, 0.001],
      [0.1 * k, 0.043 * slim, 0.0125 * slim, 0.0],
    ];
    const rings = table.map(([dx, hw, ht, cz]) =>
      superRing([W[0] + s * dx, W[1], W[2] + cz], [0, 0, s], Y, hw, ht, 18, palmW(side), 2.8),
    );
    return loftPart(`palm_${side}`, rings, {
      capStart: 'round',
      capEnd: 'round',
      capLenStart: 0.012 * slim,
      capLenEnd: 0.008 * slim,
      capSteps: 3,
      hull: LINE.hullFine,
      slot: side === 'L' ? SLOT.left_arm : SLOT.right_arm,
    });
  };

  const fingerPart = (f: FingerSpec, side: 'L' | 'R'): Part => {
    const W = wristOf(side);
    const dir = norm(mirrorV(f.dir, side));
    const base = add(W, mirrorV(f.base, side));
    const sideAxis = norm(cross(dir, Y));
    const upAxis = cross(sideAxis, dir);
    const rings: Ring[] = [];
    const N = 12;
    for (let k = 0; k <= N; k++) {
      const t = k / N;
      const dist = -0.014 + t * (f.length + 0.014);
      const rr = f.radius * (1 - 0.22 * t);
      rings.push(superRing(addScaled(base, dir, dist), sideAxis, upAxis, rr, rr * 0.94, 10, fingerW(f, side, dist), 2));
    }
    return loftPart(`${f.name}_${side}`, rings, {
      capStart: 'flat',
      capEnd: 'round',
      capLenEnd: f.radius * 0.85,
      capSteps: 3,
      hull: LINE.hullFine,
      slot: side === 'L' ? SLOT.left_arm : SLOT.right_arm,
    });
  };

  // ============================================================ 腿与靴
  const legCenterZ = (y: number): number => {
    if (y >= B.kneeY) return lerp(0.004, 0, (y - B.kneeY) / (B.hipJointY - B.kneeY));
    return lerp(-0.012, 0.004, (y - B.ankleY) / (B.kneeY - B.ankleY));
  };

  const legPart = (side: 'L' | 'R'): Part => {
    const x = sideSign(side) * B.hipX;
    const rings: Ring[] = [];
    const N = 24;
    for (let k = 0; k <= N; k++) {
      const y = lerp(B.ankleY + 0.01, B.hipJointY + 0.03, k / N);
      const r = profile.legRadius(y);
      rings.push(superRing([x, y, legCenterZ(y)], X, Z, r, r * 1.05, 20, legW(side), 2.1));
    }
    return loftPart(`leg_${side}`, rings, { capStart: 'flat', capEnd: 'round', capLenEnd: 0.03, hull: LINE.hull, slot: SLOT.legs });
  };

  const bootShaftPart = (side: 'L' | 'R'): Part => {
    const x = sideSign(side) * B.hipX;
    const rings: Ring[] = [];
    const slim = profile.id === 'female' ? 0.84 : 1.0;
    for (let k = 0; k <= 6; k++) {
      const t = k / 6;
      const y = lerp(B.ankleY - 0.02, B.ankleY + 0.13, t);
      const r = lerp(0.047, 0.052, t) * slim;
      rings.push(superRing([x, y, -0.012], X, Z, r, r * 1.06, 20, bootShaftW(side), 2.1));
    }
    return loftPart(`boot_shaft_${side}`, rings, { capStart: 'flat', capEnd: 'flat', hull: LINE.hull, slot: SLOT.legs });
  };

  const bootFootPart = (side: 'L' | 'R'): Part => {
    const x = sideSign(side) * B.hipX;
    const slim = profile.id === 'female' ? 0.84 : 1.0;
    const lift = profile.bootHeelHeight - 0.026;
    const table: Array<[number, number, number, number]> = [
      [-0.062, 0.026 + lift, 0.086 + lift, 0.03 * slim],
      [-0.035, 0.024 + lift, 0.106 + lift, 0.038 * slim],
      [0.0, 0.02 + lift * 0.75, 0.112 + lift * 0.6, 0.042 * slim],
      [0.04, 0.008 + lift * 0.25, 0.1 + lift * 0.2, 0.045 * slim],
      [0.08, 0.0, 0.074, 0.046 * slim],
      [0.12, 0.0, 0.051, 0.041 * slim],
      [0.16, 0.002, 0.035, 0.027 * slim],
      [0.19, 0.006, 0.022, 0.011 * slim],
    ];
    const rings = table.map(([z, b, t, hw]) =>
      superRing([x, (b + t) / 2, z], X, Y, hw, (t - b) / 2, 18, footW(side), 2.6),
    );
    return loftPart(`boot_foot_${side}`, rings, {
      capStart: 'round',
      capEnd: 'round',
      capLenStart: 0.008,
      capLenEnd: 0.012,
      capSteps: 3,
      hull: LINE.hull,
      slot: SLOT.legs,
    });
  };

  const bootHeelPart = (side: 'L' | 'R'): Part => {
    const x = sideSign(side) * B.hipX;
    const h = profile.bootHeelHeight;
    const rx = profile.id === 'female' ? 0.018 : 0.03;
    const rz = profile.id === 'female' ? 0.017 : 0.027;
    const rings: Ring[] = [];
    for (const y of [0, h * 0.45, h + 0.004]) {
      rings.push(superRing([x, y, -0.038], X, Z, rx, rz, 14, w1(`foot_${side}`), 3.2));
    }
    return loftPart(`boot_heel_${side}`, rings, { capStart: 'flat', capEnd: 'flat', hull: LINE.hull, slot: SLOT.legs });
  };

  // ============================================================ 组装
  const torso = torsoPart();
  torso.slotFn = torsoSlot;

  const left: Part[] = [
    earPart('L'),
    sleevePart('L'),
    cuffPart('L'),
    ...sleeveLines('L'),
    palmPart('L'),
    ...profile.fingers.map((f) => fingerPart(f, 'L')),
    legPart('L'),
    bootShaftPart('L'),
    bootFootPart('L'),
    bootHeelPart('L'),
  ];
  const right = left.map((p) => mirrorPart(p));

  const hairParts: Part[] = profile.longHair
    ? [hairCapPart(), ...buildFemaleLongHair(profile)]
    : [hairCapPart(), ...maleHairLines()];

  const btnX = profile.id === 'female' ? 0.038 : 0.046;
  const btnY1 = B.waistY + 0.125;
  const btnY2 = B.waistY + 0.055;

  return [
    headPart(),
    ...faceLines(),
    ...hairParts,
    neckPart(),
    torso,
    collarPart(),
    lapelPart('L'),
    lapelPart('R'),
    beltPart(),
    bucklePart(),
    buttonPart(btnX, btnY1),
    buttonPart(-btnX, btnY1),
    buttonPart(btnX, btnY2),
    buttonPart(-btnX, btnY2),
    skirtPart(),
    ...coatLines(),
    ...left,
    ...right,
  ];
};
