// 角色生成器 · 蒙皮权重
// 权重全部由解析式给出：每个部件都知道自己沿哪根骨链生长，所以不需要自动权重。

import { FingerSpec } from './config';
import { DEG, V3, smoothstep } from './math';
import { Weights, w1, w2, wMix } from './mesh';
import { MALE_PROFILE, VariantProfile } from './variants';

export const createWeights = (profile: VariantProfile = MALE_PROFILE) => {
  const B = profile.body;
  const panelAngles = profile.coatPanels.map((p) => p.angle * DEG);
  const [chainY0, chainY1] = profile.coatChainY;

  /** 躯干：髋 → 腰 → 胸。 */
  const torsoW = (p: V3): Weights => {
    const y = p[1];
    const mid = B.waistY + 0.1;
    if (y < mid) return w2('hips', 'spine', smoothstep(B.hipJointY + 0.04, B.waistY + 0.04, y));
    return w2('spine', 'chest', smoothstep(mid, B.chestY, y));
  };

  /** 下摆：髋部 → 六条骨链（各两段），前片与后片部分跟随大腿，迈步时衣摆被腿顶起。 */
  const skirtW = (p: V3): Weights => {
    const y = p[1];
    const th = Math.atan2(p[0], p[2]);
    const topBlend = smoothstep(chainY0 + 0.04, chainY0 - 0.05, y);
    const chain = smoothstep(chainY1 + 0.07, chainY1 - 0.07, y);
    const cs = Math.cos(th);
    const sn = Math.sin(th);
    const depth = smoothstep(chainY0 + 0.02, chainY1 + 0.01, y);
    const left = smoothstep(-0.3, 0.3, sn);
    const right = 1 - left;
    const front = Math.pow(Math.max(0, cs), 1.3);
    const back = Math.pow(Math.max(0, -cs), 1.3);
    const thighL = depth * (0.42 * front + 0.2 * back) * left;
    const thighR = depth * (0.42 * front + 0.2 * back) * right;

    const out: Array<[string, number]> = [];
    const base = torsoW(p);
    for (const [b, w] of base) out.push([b, w * (1 - topBlend) * (1 - thighL - thighR)]);

    let i0 = 0;
    let i1 = 1;
    let t = 0;
    const tn = th < panelAngles[0] ? th + Math.PI * 2 : th;
    for (let i = 0; i < panelAngles.length; i++) {
      const a0 = panelAngles[i];
      const a1 = i + 1 < panelAngles.length ? panelAngles[i + 1] : panelAngles[0] + Math.PI * 2;
      if (tn >= a0 && tn <= a1) {
        i0 = i;
        i1 = (i + 1) % panelAngles.length;
        t = (tn - a0) / (a1 - a0);
        break;
      }
    }
    const k = topBlend * (1 - thighL - thighR);
    const n0 = profile.coatPanels[i0].name;
    const n1 = profile.coatPanels[i1].name;
    out.push([`coat_${n0}_01`, k * (1 - t) * (1 - chain)]);
    out.push([`coat_${n0}_02`, k * (1 - t) * chain]);
    out.push([`coat_${n1}_01`, k * t * (1 - chain)]);
    out.push([`coat_${n1}_02`, k * t * chain]);
    out.push(['thigh_L', thighL]);
    out.push(['thigh_R', thighR]);
    return wMix(...out);
  };

  /** 外套上的线条：腰部以上按躯干，以下按下摆。 */
  const coatW = (p: V3): Weights => (p[1] >= B.waistY ? torsoW(p) : skirtW(p));

  const sleeveW = (side: 'L' | 'R') => (p: V3): Weights => {
    const total = B.upperArm + B.foreArm;
    const t = (Math.abs(p[0]) - B.shoulderX) / total;
    const elbowT = B.upperArm / total;
    return w2(`upperarm_${side}`, `forearm_${side}`, smoothstep(elbowT - 0.09, elbowT + 0.09, t));
  };

  const legW = (side: 'L' | 'R') => (p: V3): Weights => {
    const y = p[1];
    const knee = smoothstep(B.kneeY + 0.05, B.kneeY - 0.05, y);
    const ankle = smoothstep(B.ankleY + 0.06, B.ankleY, y);
    return wMix([`thigh_${side}`, 1 - knee], [`shin_${side}`, knee * (1 - ankle)], [`foot_${side}`, knee * ankle]);
  };

  const bootShaftW = (side: 'L' | 'R') => (p: V3): Weights =>
    w2(`shin_${side}`, `foot_${side}`, smoothstep(B.ankleY + 0.07, B.ankleY, p[1]));

  const footW = (side: 'L' | 'R') => (p: V3): Weights =>
    w2(`foot_${side}`, `toe_${side}`, smoothstep(0.085, 0.125, p[2]));

  const neckW = (p: V3): Weights => {
    const a = smoothstep(B.neckBaseY - 0.025, B.neckBaseY + 0.025, p[1]);
    const b = smoothstep(B.chinY - 0.015, B.chinY + 0.045, p[1]);
    return wMix(['chest', 1 - a], ['neck', a * (1 - b)], ['head', a * b]);
  };

  const hairW = (p: V3): Weights => {
    const th = Math.abs(Math.atan2(p[0], p[2]));
    const front = smoothstep(B.vertexY - 0.04, B.vertexY + 0.02, p[1]) * smoothstep(85 * DEG, 40 * DEG, th);
    const back = smoothstep(B.vertexY - 0.04, B.eyeY - 0.04, p[1]) * smoothstep(110 * DEG, 150 * DEG, th);
    if (profile.longHair) {
      return wMix(['head', 1 - 0.45 * front - 0.4 * back], ['hair_front', 0.45 * front], ['hair_back', 0.4 * back]);
    }
    return wMix(['head', 1 - 0.75 * front - 0.6 * back], ['hair_front', 0.75 * front], ['hair_back', 0.6 * back]);
  };

  const fingerW = (f: FingerSpec, side: 'L' | 'R', dist: number): Weights => {
    const s1 = f.length * 0.45;
    const s2 = f.length * 0.75;
    const t1 = smoothstep(s1 - 0.007, s1 + 0.007, dist);
    const t2 = smoothstep(s2 - 0.006, s2 + 0.006, dist);
    return wMix(
      [`${f.name}_01_${side}`, 1 - t1],
      [`${f.name}_02_${side}`, t1 * (1 - t2)],
      [`${f.name}_03_${side}`, t1 * t2],
    );
  };

  const palmW = (side: 'L' | 'R') => (): Weights => w1(`hand_${side}`);

  return { torsoW, skirtW, coatW, sleeveW, legW, bootShaftW, footW, neckW, hairW, fingerW, palmW };
};

const defaultWeights = createWeights(MALE_PROFILE);
export const { torsoW, skirtW, coatW, sleeveW, legW, bootShaftW, footW, neckW, hairW, fingerW, palmW } = defaultWeights;
