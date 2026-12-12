// 角色生成器 · 姿势
//
// 绑定姿态是 T 姿态、所有关节为单位四元数，所以「姿势」可以直接用世界坐标书写：
//   · 躯干用欧拉角（相对父骨骼）
//   · 手臂、腿用两段 IK：给出腕/踝的目标位置与肘/膝的朝向提示
//   · 手掌给出指向与掌心朝向
//   · 手指、下摆、头发（含女版三段飘发骨链）给出绕轴角度
// buildPose() 负责把这些换算成每根骨骼的局部旋转四元数。

import { BODY, FINGERS, PHALANX } from './config';
import { V3, Quat, add, addScaled, cross, dot, len, mul, norm, qAxisAngle, qConj, qEuler, qFromBasis, qIdent, qMul, qNorm, qRotate, sub } from './math';
import { Skeleton } from './skeleton';

export type Euler = [number, number, number]; // pitch, yaw, roll（度）

export interface LimbSpec {
  /** 腕/踝目标位置（世界坐标，绑定坐标系）。 */
  target: V3;
  /** 肘/膝朝向提示（世界方向，不必垂直于肢体）。 */
  pole: V3;
}

export interface HandSpec {
  /** 手指指向（世界方向）。 */
  dir: V3;
  /** 掌心朝向（世界方向）。 */
  palm: V3;
  /** 五指弯曲角（度）：拇指、食指、中指、无名指、小指。 */
  curl: [number, number, number, number, number];
  /** 手指张开角（度）。 */
  spread: number;
}

export interface PoseSpec {
  /** 髋部相对绑定位置的位移。 */
  hipsPos: V3;
  hips: Euler;
  spine: Euler;
  chest: Euler;
  neck: Euler;
  head: Euler;
  shoulderL: Euler;
  shoulderR: Euler;
  armL: LimbSpec;
  armR: LimbSpec;
  handL: HandSpec;
  handR: HandSpec;
  legL: LimbSpec;
  legR: LimbSpec;
  /** 脚尖指向（世界方向）。 */
  footL: V3;
  footR: V3;
  /** 下摆六条骨链、每条两段的外摆角（度）：FL SL BL FR SR BR。 */
  coat: number[];
  /** 额前 / 后脑头发的摆角（度，正值向前）。 */
  hairFront: number;
  hairBack: number;
  /** 女版长发飘扬三段角（度）：[段1外扬, 段2波浪, 段3发梢翘起]。 */
  hairL?: [number, number, number];
  hairR?: [number, number, number];
  hairBackChain?: [number, number, number];
}

export interface BuiltPose {
  /** 骨骼数 × 局部旋转四元数。 */
  rotations: Quat[];
  /** 髋部绝对位置（世界坐标）。 */
  hips: V3;
}

// ---------------------------------------------------------------- 工具

const ID: Quat = qIdent();

/** 两段 IK：返回肘/膝位置。够不着时把目标夹到可达范围内。 */
const solveTwoBone = (root: V3, target: V3, pole: V3, a: number, b: number): { mid: V3; end: V3 } => {
  const to = sub(target, root);
  const raw = len(to);
  const d = Math.min(Math.max(raw, Math.abs(a - b) + 1e-4), a + b - 1e-4);
  const u = raw < 1e-6 ? ([0, -1, 0] as V3) : norm(to);
  const cosA = (a * a + d * d - b * b) / (2 * a * d);
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
  const pn = sub(pole, mul(u, dot(pole, u)));
  const n = len(pn) < 1e-6 ? norm(cross(u, [0, 0, 1])) : norm(pn);
  const mid = add(root, add(mul(u, a * cosA), mul(n, a * sinA)));
  const end = addScaled(root, u, d);
  return { mid, end };
};

/** 把绑定坐标系（primary 轴 + secondary 轴）转到目标坐标系的旋转。 */
const frameDelta = (bindPrimary: V3, bindSecondary: V3, primary: V3, secondary: V3): Quat => {
  const bindFrame = (() => {
    const y = norm(bindPrimary);
    const x = norm(cross(bindSecondary, y));
    const z = cross(x, y);
    return qFromBasis(x, y, z);
  })();
  const y = norm(primary);
  let x = cross(secondary, y);
  if (len(x) < 1e-6) x = cross(Math.abs(y[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], y);
  x = norm(x);
  const z = cross(x, y);
  return qNorm(qMul(qFromBasis(x, y, z), qConj(bindFrame)));
};

// ---------------------------------------------------------------- 姿势构建

const FINGER_NAMES = ['thumb', 'index', 'middle', 'ring', 'pinky'] as const;
const CURL_SHARE = [1, 0.78, 0.56];

export const buildPose = (sk: Skeleton, spec: PoseSpec): BuiltPose => {
  const n = sk.bones.length;
  const local: Quat[] = new Array(n).fill(ID);
  const world: Quat[] = new Array(n).fill(ID);
  const wpos: V3[] = new Array(n);
  const index = sk.index;
  const bones = sk.bones;

  const hipsBone = bones[index.get('hips')!];
  const hips = add(hipsBone.pos, spec.hipsPos);

  // ---- 躯干链：局部欧拉角 ----
  local[index.get('hips')!] = qEuler(spec.hips[0], spec.hips[1], spec.hips[2]);
  local[index.get('spine')!] = qEuler(spec.spine[0], spec.spine[1], spec.spine[2]);
  local[index.get('chest')!] = qEuler(spec.chest[0], spec.chest[1], spec.chest[2]);
  local[index.get('neck')!] = qEuler(spec.neck[0], spec.neck[1], spec.neck[2]);
  local[index.get('head')!] = qEuler(spec.head[0], spec.head[1], spec.head[2]);
  local[index.get('shoulder_L')!] = qEuler(spec.shoulderL[0], spec.shoulderL[1], spec.shoulderL[2]);
  local[index.get('shoulder_R')!] = qEuler(spec.shoulderR[0], spec.shoulderR[1], spec.shoulderR[2]);
  local[index.get('hair_front')!] = qAxisAngle([1, 0, 0], -spec.hairFront);
  local[index.get('hair_back')!] = qAxisAngle([1, 0, 0], spec.hairBack);

  // ---- 女版长发三段骨链（外扬 + 轻度后摆） ----
  const hL = spec.hairL ?? [0, 0, 0];
  const hR = spec.hairR ?? [0, 0, 0];
  const hB = spec.hairBackChain ?? [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    const iL = index.get(`hair_L_0${k + 1}`);
    if (iL !== undefined) local[iL] = qEuler(hL[k] * 0.22, hL[k] * 0.15, hL[k]);
    const iR = index.get(`hair_R_0${k + 1}`);
    if (iR !== undefined) local[iR] = qEuler(hR[k] * 0.22, -hR[k] * 0.15, -hR[k]);
    const iB = index.get(`hair_back_0${k + 1}`);
    if (iB !== undefined) local[iB] = qEuler(hB[k], 0, 0);
  }

  // ---- 下摆骨链 ----
  const panels = ['FL', 'SL', 'BL', 'FR', 'SR', 'BR'];
  panels.forEach((p, i) => {
    for (let k = 0; k < 2; k++) {
      const bi = index.get(`coat_${p}_0${k + 1}`);
      if (bi === undefined) continue;
      const axis = sk.coat.get(`coat_${p}_0${k + 1}`)!;
      local[bi] = qAxisAngle(axis, spec.coat[i * 2 + k] ?? 0);
    }
  });

  // ---- 正向运动学 ----
  const fk = (upTo: number): void => {
    for (let i = 0; i < upTo; i++) {
      const b = bones[i];
      if (b.parent === null) {
        world[i] = local[i];
        wpos[i] = b.pos;
        continue;
      }
      const pi = index.get(b.parent)!;
      world[i] = qMul(world[pi], local[i]);
      wpos[i] = b.name === 'hips' ? hips : add(wpos[pi], qRotate(world[pi], sub(b.pos, bones[pi].pos)));
    }
  };
  fk(n);

  // ---- 手臂 ----
  for (const side of ['L', 'R'] as const) {
    const arm = side === 'L' ? spec.armL : spec.armR;
    const hand = side === 'L' ? spec.handL : spec.handR;
    const iShoulder = index.get(`shoulder_${side}`)!;
    const iUpper = index.get(`upperarm_${side}`)!;
    const iFore = index.get(`forearm_${side}`)!;
    const iHand = index.get(`hand_${side}`)!;
    const shoulder = wpos[iShoulder];
    const upperLen = len(sub(bones[iFore].pos, bones[iUpper].pos));
    const foreLen = len(sub(bones[iHand].pos, bones[iFore].pos));
    const { mid, end } = solveTwoBone(shoulder, arm.target, arm.pole, upperLen, foreLen);
    const upperDir = norm(sub(mid, shoulder));
    const foreDir = norm(sub(end, mid));
    let hinge = cross(upperDir, foreDir);
    if (len(hinge) < 0.05) hinge = cross(upperDir, arm.pole);
    hinge = norm(hinge);
    const bindDir = sk.dir.get(`upperarm_${side}`)!;
    const bindHinge = side === 'L' ? sk.hinge.armL : sk.hinge.armR;

    const upperWorld = frameDelta(bindDir, bindHinge, upperDir, hinge);
    local[iUpper] = qNorm(qMul(qConj(world[iShoulder]), upperWorld));
    world[iUpper] = upperWorld;
    wpos[iUpper] = shoulder;

    const foreWorld = frameDelta(bindDir, bindHinge, foreDir, hinge);
    local[iFore] = qNorm(qMul(qConj(world[iUpper]), foreWorld));
    world[iFore] = foreWorld;
    wpos[iFore] = mid;

    const handWorld = frameDelta(bindDir, sk.palm[side], hand.dir, hand.palm);
    local[iHand] = qNorm(qMul(qConj(world[iFore]), handWorld));
    world[iHand] = handWorld;
    wpos[iHand] = end;

    FINGER_NAMES.forEach((fname, fi) => {
      const curl = hand.curl[fi] ?? 0;
      const meta = sk.fingers.get(`${fname}_01_${side}`);
      if (!meta) return;
      for (let k = 0; k < 3; k++) {
        const bi = index.get(`${fname}_0${k + 1}_${side}`);
        if (bi === undefined) continue;
        const bend = qAxisAngle(meta.hinge, curl * CURL_SHARE[k]);
        const fan = k === 0 ? qAxisAngle(meta.spread, hand.spread * (fname === 'thumb' ? 0.4 : 1)) : qIdent();
        local[bi] = qNorm(qMul(fan, bend));
      }
    });
  }

  // ---- 腿 ----
  for (const side of ['L', 'R'] as const) {
    const leg = side === 'L' ? spec.legL : spec.legR;
    const footDir = side === 'L' ? spec.footL : spec.footR;
    const iThigh = index.get(`thigh_${side}`)!;
    const iShin = index.get(`shin_${side}`)!;
    const iFoot = index.get(`foot_${side}`)!;
    const hip = wpos[iThigh];
    const thighLen = len(sub(bones[iShin].pos, bones[iThigh].pos));
    const shinLen = len(sub(bones[iFoot].pos, bones[iShin].pos));
    const { mid, end } = solveTwoBone(hip, leg.target, leg.pole, thighLen, shinLen);
    const thighDir = norm(sub(mid, hip));
    const shinDir = norm(sub(end, mid));
    let hinge = cross(thighDir, shinDir);
    if (len(hinge) < 0.05) hinge = cross(thighDir, leg.pole);
    hinge = norm(hinge);
    const bindThigh = sk.dir.get(`thigh_${side}`)!;
    const bindShin = sk.dir.get(`shin_${side}`)!;
    const bindFoot = sk.dir.get(`foot_${side}`)!;
    const bindHinge = side === 'L' ? sk.hinge.legL : sk.hinge.legR;

    const thighWorld = frameDelta(bindThigh, bindHinge, thighDir, hinge);
    local[iThigh] = qNorm(qMul(qConj(world[index.get('hips')!]), thighWorld));
    world[iThigh] = thighWorld;
    wpos[iThigh] = hip;

    const shinWorld = frameDelta(bindShin, bindHinge, shinDir, hinge);
    local[iShin] = qNorm(qMul(qConj(world[iThigh]), shinWorld));
    world[iShin] = shinWorld;
    wpos[iShin] = mid;

    const footWorld = frameDelta(bindFoot, [0, 1, 0], footDir, [0, 1, 0]);
    local[iFoot] = qNorm(qMul(qConj(world[iShin]), footWorld));
    world[iFoot] = footWorld;
    wpos[iFoot] = end;
  }

  return { rotations: local, hips };
};

// ---------------------------------------------------------------- 姿势插值

const lerpEuler = (a: Euler, b: Euler, t: number): Euler => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];

const lerpTriple = (a: [number, number, number] | undefined, b: [number, number, number] | undefined, t: number): [number, number, number] => {
  const aa = a ?? [0, 0, 0];
  const bb = b ?? [0, 0, 0];
  return [aa[0] + (bb[0] - aa[0]) * t, aa[1] + (bb[1] - aa[1]) * t, aa[2] + (bb[2] - aa[2]) * t];
};

const lerpHand = (a: HandSpec, b: HandSpec, t: number): HandSpec => ({
  dir: norm([a.dir[0] + (b.dir[0] - a.dir[0]) * t, a.dir[1] + (b.dir[1] - a.dir[1]) * t, a.dir[2] + (b.dir[2] - a.dir[2]) * t]),
  palm: norm([a.palm[0] + (b.palm[0] - a.palm[0]) * t, a.palm[1] + (b.palm[1] - a.palm[1]) * t, a.palm[2] + (b.palm[2] - a.palm[2]) * t]),
  curl: [
    a.curl[0] + (b.curl[0] - a.curl[0]) * t,
    a.curl[1] + (b.curl[1] - a.curl[1]) * t,
    a.curl[2] + (b.curl[2] - a.curl[2]) * t,
    a.curl[3] + (b.curl[3] - a.curl[3]) * t,
    a.curl[4] + (b.curl[4] - a.curl[4]) * t,
  ],
  spread: a.spread + (b.spread - a.spread) * t,
});

const lerpLimb = (a: LimbSpec, b: LimbSpec, t: number): LimbSpec => ({
  target: [a.target[0] + (b.target[0] - a.target[0]) * t, a.target[1] + (b.target[1] - a.target[1]) * t, a.target[2] + (b.target[2] - a.target[2]) * t],
  pole: norm([a.pole[0] + (b.pole[0] - a.pole[0]) * t, a.pole[1] + (b.pole[1] - a.pole[1]) * t, a.pole[2] + (b.pole[2] - a.pole[2]) * t]),
});

const lerpV = (a: V3, b: V3, t: number): V3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

export const lerpSpec = (a: PoseSpec, b: PoseSpec, t: number): PoseSpec => ({
  hipsPos: lerpV(a.hipsPos, b.hipsPos, t),
  hips: lerpEuler(a.hips, b.hips, t),
  spine: lerpEuler(a.spine, b.spine, t),
  chest: lerpEuler(a.chest, b.chest, t),
  neck: lerpEuler(a.neck, b.neck, t),
  head: lerpEuler(a.head, b.head, t),
  shoulderL: lerpEuler(a.shoulderL, b.shoulderL, t),
  shoulderR: lerpEuler(a.shoulderR, b.shoulderR, t),
  armL: lerpLimb(a.armL, b.armL, t),
  armR: lerpLimb(a.armR, b.armR, t),
  handL: lerpHand(a.handL, b.handL, t),
  handR: lerpHand(a.handR, b.handR, t),
  legL: lerpLimb(a.legL, b.legL, t),
  legR: lerpLimb(a.legR, b.legR, t),
  footL: norm(lerpV(a.footL, b.footL, t)),
  footR: norm(lerpV(a.footR, b.footR, t)),
  coat: a.coat.map((v, i) => v + ((b.coat[i] ?? 0) - v) * t),
  hairFront: a.hairFront + (b.hairFront - a.hairFront) * t,
  hairBack: a.hairBack + (b.hairBack - a.hairBack) * t,
  hairL: lerpTriple(a.hairL, b.hairL, t),
  hairR: lerpTriple(a.hairR, b.hairR, t),
  hairBackChain: lerpTriple(a.hairBackChain, b.hairBackChain, t),
});

export const tweak = (base: PoseSpec, patch: Partial<PoseSpec>): PoseSpec => ({ ...base, ...patch });

export const RIG = {
  shoulder: [BODY.shoulderX, BODY.shoulderY, -0.008] as V3,
  hip: [BODY.hipX, BODY.hipJointY, 0] as V3,
  ankle: [BODY.hipX, BODY.ankleY, -0.012] as V3,
  wrist: [BODY.shoulderX + BODY.upperArm + BODY.foreArm, BODY.shoulderY, -0.008] as V3,
  temple: [0.078, 1.753, 0.035] as V3,
  eye: [0.034, 1.74, 0.088] as V3,
  throat: [0, 1.565, 0.062] as V3,
  chest: [0, 1.32, 0.122] as V3,
  sternum: [0, 1.24, 0.118] as V3,
};

export { FINGERS, PHALANX };
