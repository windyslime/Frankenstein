// 角色生成器 · 统一骨骼
// 全身共用一套骨骼；绑定姿态为 T 姿态，所有关节在绑定时旋转为单位四元数，
// 因此「姿势」可以直接用世界坐标方向来书写（见 poses.ts）。
// 女版额外挂载 hair_L / hair_R / hair_back 三段飘发骨链。

import { DEG, V3, add, addScaled, cross, dot, mul, norm, sub } from './math';
import { createShapes } from './shapes';
import { MALE_PROFILE, VariantProfile } from './variants';

export interface Bone {
  name: string;
  parent: string | null;
  pos: V3;
}

export interface FingerMeta {
  /** 正角度 = 向掌心弯曲。 */
  hinge: V3;
  /** 正角度 = 手指张开。 */
  spread: V3;
}

export interface Skeleton {
  bones: Bone[];
  index: Map<string, number>;
  fingers: Map<string, FingerMeta>;
  /** 下摆骨链的摆动轴：正角度 = 向外摆。 */
  coat: Map<string, V3>;
  /** 绑定姿态下肢体骨骼的指向。 */
  dir: Map<string, V3>;
  palm: { L: V3; R: V3 };
  /** 绑定姿态下的肘、膝铰链轴。 */
  hinge: { armL: V3; armR: V3; legL: V3; legR: V3 };
  /** 焦点锚点（相对所属骨骼的偏移）。 */
  anchors: Array<{ name: string; bone: string; offset: V3 }>;
}

const mirror = (v: V3): V3 => [-v[0], v[1], v[2]];

export const buildSkeleton = (profile: VariantProfile = MALE_PROFILE): Skeleton => {
  const S = profile.body;
  const { skirtPoint } = createShapes(profile);
  const bones: Bone[] = [];
  const push = (name: string, parent: string | null, pos: V3): void => {
    bones.push({ name, parent, pos });
  };

  const shoulder: V3 = [S.shoulderX, S.shoulderY, -0.008];
  const elbow: V3 = [S.shoulderX + S.upperArm, S.shoulderY, -0.008];
  const wrist: V3 = [S.shoulderX + S.upperArm + S.foreArm, S.shoulderY, -0.008];
  const hip: V3 = [S.hipX, S.hipJointY, 0];
  const knee: V3 = [S.hipX, S.kneeY, 0.004];
  const ankle: V3 = [S.hipX, S.ankleY, -0.012];
  const toe: V3 = [S.hipX, 0.03, 0.105];

  const hipsY = S.hipJointY + 0.02;
  const chestBoneY = S.chestY - 0.07;
  const headBoneY = S.chinY + 0.02;

  push('root', null, [0, 0, 0]);
  push('hips', 'root', [0, hipsY, 0]);
  push('spine', 'hips', [0, S.waistY, 0]);
  push('chest', 'spine', [0, chestBoneY, 0]);
  push('neck', 'chest', [0, S.neckBaseY, -0.005]);
  push('head', 'neck', [0, headBoneY, 0]);
  push('hair_front', 'head', [0, S.vertexY - 0.005, 0.062]);
  push('hair_back', 'head', [0, S.eyeY - 0.025, -0.095]);

  if (profile.longHair) {
    // 女版空中飘逸长发三段骨链（左、右、后）
    push('hair_L_01', 'head', [0.09, S.eyeY + 0.02, -0.01]);
    push('hair_L_02', 'hair_L_01', [0.155, S.chinY - 0.01, -0.025]);
    push('hair_L_03', 'hair_L_02', [0.22, S.shoulderY - 0.02, -0.02]);

    push('hair_R_01', 'head', [-0.09, S.eyeY + 0.02, -0.01]);
    push('hair_R_02', 'hair_R_01', [-0.155, S.chinY - 0.01, -0.025]);
    push('hair_R_03', 'hair_R_02', [-0.22, S.shoulderY - 0.02, -0.02]);

    push('hair_back_01', 'head', [0, S.eyeY - 0.02, -0.115]);
    push('hair_back_02', 'hair_back_01', [0, S.shoulderY + 0.04, -0.138]);
    push('hair_back_03', 'hair_back_02', [0, S.chestY - 0.01, -0.155]);
  }

  const fingers = new Map<string, FingerMeta>();
  const palmL: V3 = [0, -1, 0];

  for (const side of ['L', 'R'] as const) {
    const m = side === 'L' ? (v: V3) => v : mirror;
    push(`shoulder_${side}`, 'chest', m([0.03, S.shoulderY - 0.005, 0]));
    push(`upperarm_${side}`, `shoulder_${side}`, m(shoulder));
    push(`forearm_${side}`, `upperarm_${side}`, m(elbow));
    push(`hand_${side}`, `forearm_${side}`, m(wrist));

    for (const f of profile.fingers) {
      const dir = norm(m(f.dir));
      // 指根位置要连手腕一起镜像，否则右手手指会落在左侧。
      const base = m(add(wrist, f.base));
      let hinge: V3;
      if (f.name === 'thumb') {
        const palmCenter = m(add(wrist, [0.056, -0.011, 0]));
        const toPalm = sub(palmCenter, base);
        const flex = norm(sub(toPalm, mul(dir, dot(toPalm, dir))));
        hinge = norm(cross(dir, flex));
      } else {
        hinge = norm(cross(dir, palmL));
      }
      const fan = f.dir[2] >= 0 ? 1 : -1;
      const spread: V3 = f.name === 'thumb' ? [1, 0, 0] : [0, side === 'L' ? -fan : fan, 0];
      let prev = `hand_${side}`;
      let offset = 0;
      for (let k = 0; k < 3; k++) {
        const name = `${f.name}_0${k + 1}_${side}`;
        push(name, prev, addScaled(base, dir, offset));
        fingers.set(name, { hinge, spread });
        prev = name;
        offset += f.length * profile.phalanx[k];
      }
    }

    push(`thigh_${side}`, 'hips', m(hip));
    push(`shin_${side}`, `thigh_${side}`, m(knee));
    push(`foot_${side}`, `shin_${side}`, m(ankle));
    push(`toe_${side}`, `foot_${side}`, m(toe));
  }

  const coat = new Map<string, V3>();
  for (const panel of profile.coatPanels) {
    const a = panel.angle * DEG;
    const axis: V3 = [-Math.cos(a), 0, Math.sin(a)];
    const p1 = skirtPoint(profile.coatChainY[0], a);
    const p2 = skirtPoint(profile.coatChainY[1], a);
    const n1 = `coat_${panel.name}_01`;
    const n2 = `coat_${panel.name}_02`;
    push(n1, 'hips', p1);
    push(n2, n1, p2);
    coat.set(n1, axis);
    coat.set(n2, axis);
  }

  const index = new Map<string, number>();
  bones.forEach((b, i) => index.set(b.name, i));

  const dir = new Map<string, V3>();
  for (const side of ['L', 'R'] as const) {
    const s = side === 'L' ? 1 : -1;
    dir.set(`upperarm_${side}`, [s, 0, 0]);
    dir.set(`forearm_${side}`, [s, 0, 0]);
    dir.set(`hand_${side}`, [s, 0, 0]);
    dir.set(`thigh_${side}`, norm(sub(knee, hip)));
    dir.set(`shin_${side}`, norm(sub(ankle, knee)));
    dir.set(`foot_${side}`, norm(sub(toe, ankle)));
  }

  const headAnchorDy = S.eyeY - headBoneY;
  const anchors: Skeleton['anchors'] = [
    { name: 'anchor_temple', bone: 'head', offset: [0.072, headAnchorDy + 0.012, 0.032] },
    { name: 'anchor_eye', bone: 'head', offset: [0.03, headAnchorDy, 0.084] },
    { name: 'anchor_throat', bone: 'neck', offset: [0, 0.048, 0.058] },
    { name: 'anchor_chest', bone: 'chest', offset: [0, 0.075, 0.118] },
    { name: 'anchor_hand_R', bone: 'hand_R', offset: [-0.068, -0.004, 0.01] },
    { name: 'anchor_hand_L', bone: 'hand_L', offset: [0.068, -0.004, 0.01] },
    { name: 'anchor_sternum', bone: 'chest', offset: [0, 0.0, 0.112] },
    { name: 'anchor_knee', bone: 'shin_L', offset: [0.0, 0.02, 0.058] },
  ];

  return {
    bones,
    index,
    fingers,
    coat,
    dir,
    palm: { L: palmL, R: palmL },
    hinge: {
      armL: [0, -1, 0],
      armR: [0, 1, 0],
      legL: [1, 0, 0],
      legR: [1, 0, 0],
    },
    anchors,
  };
};
