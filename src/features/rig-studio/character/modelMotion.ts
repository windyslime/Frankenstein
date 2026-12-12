import * as THREE from 'three';
import type { CameraShotId } from '../silhouetteMotion';
import { jointNames, type Joint, type ModelRig } from './modelRig';
import { copyPose, PoseBlender, type ClipData } from './pose';

type Direction = [number, number, number];
type Gesture = [upperArm: Direction, forearm: Direction, fingers: Direction];
interface Action {
  spine: Direction;
  head: Direction;
  right?: Gesture;
  left?: Gesture;
  stride?: boolean;
  sway?: [right: number, left: number];
}

// Directions are relative to the chest. The sign of X is mirrored for the right arm.
// The hand follows the elbow, so a sleeve stays attached even on a reversed switch.
const reach: Gesture = [[.39, -.14, .9], [.24, .42, .88], [.42, .25, .88]];
const open: Gesture = [[.57, -.8, -.18], [.68, -.72, .12], [.6, -.8, .1]];
const cup: Gesture = [[.16, -.76, .63], [-.5, .63, .59], [-.34, .94, .08]];
const ACTIONS: Record<CameraShotId, Action> = {
  hub: {
    spine: [3, 8, -3], head: [9, 10, -5], sway: [.6, .45], right: open,
    left: [[.33, -.79, .51], [-.01, .84, .57], [.25, .42, .85]],
  },
  presets: {
    spine: [10, -5, -12], head: [-1, -11, -6], sway: [1, .65],
    right: [[.32, -.29, .92], [.2, .12, .96], [.32, .14, .92]], left: open,
  },
  head: {
    spine: [2, -3, 0], head: [5, -7, 5], sway: [.16, .6],
    right: [[.17, -.66, .73], [-.32, .9, .29], [-.23, .92, -.32]],
  },
  eyes: {
    spine: [0, -8, 0], head: [2, -7, 1], sway: [.16, .6],
    right: [[.06, -.87, .49], [-.48, .83, .29], [-.31, .92, -.2]],
  },
  throat: {
    spine: [3, 8, -2], head: [-6, 9, -5], sway: [.6, .16],
    left: [[.16, -.82, .54], [-.39, .78, .44], [-.27, .94, -.25]],
  },
  chest: { spine: [2, 0, 0], head: [10, 4, -2], right: cup, left: cup, sway: [.2, .2] },
  right_arm: { spine: [5, -6, -8], head: [-2, -15, 3], right: reach, left: open, sway: [1, .65] },
  left_arm: { spine: [5, 6, 8], head: [-2, 15, -3], left: reach, right: open, sway: [.65, 1] },
  torso: {
    spine: [-3, 5, 0], head: [1, 8, -3], sway: [.1, .1],
    right: [[.09, -.72, .69], [-.84, .35, .41], [-.84, .4, -.34]],
    left: [[.07, -.84, .54], [-.9, .05, .43], [-.95, .24, -.17]],
  },
  legs: {
    spine: [12, 10, -4], head: [-10, -4, 3], stride: true,
    right: [[.32, -.72, -.61], [.15, -.97, -.22], [.06, -.94, -.33]],
    left: [[.24, -.83, .51], [-.24, .55, .8], [-.18, .62, .78]],
  },
};

const rotation = ([x, y, z]: Direction) => new THREE.Quaternion().setFromEuler(
  new THREE.Euler(THREE.MathUtils.degToRad(x), THREE.MathUtils.degToRad(y), THREE.MathUtils.degToRad(z)),
);

function actionClip(id: CameraShotId, rig: ModelRig): ClipData {
  const { spine, head, right, left, stride } = ACTIONS[id];
  const angles: Partial<Record<Joint, THREE.Quaternion>> = { spine: rotation(spine), head: rotation(head) };
  for (const side of ['R', 'L'] as const) {
    const gesture = side === 'R' ? right : left;
    if (!gesture) continue;
    const sign = side === 'R' ? -1 : 1;
    const arm = rig[`upperarm_${side}`];
    const elbow = rig[`forearm_${side}`];
    const wrist = rig[`hand_${side}`];
    const upper = elbow.getWorldPosition(new THREE.Vector3()).sub(arm.getWorldPosition(new THREE.Vector3())).normalize();
    const lower = wrist.getWorldPosition(new THREE.Vector3()).sub(elbow.getWorldPosition(new THREE.Vector3())).normalize();
    const parent = new THREE.Quaternion();
    function aim(bind: THREE.Vector3, [x, y, z]: Direction) {
      const target = new THREE.Vector3(sign * x, y, z).normalize().applyQuaternion(parent.clone().invert());
      const local = new THREE.Quaternion().setFromUnitVectors(bind, target);
      parent.multiply(local);
      return local;
    }
    angles[`upperarm_${side}`] = aim(upper, gesture[0]);
    angles[`forearm_${side}`] = aim(lower, gesture[1]);
    angles[`hand_${side}`] = aim(lower, gesture[2]);
  }
  if (stride) {
    angles.hips = rotation([0, 8, 0]);
    angles.thigh_R = rotation([-44, 0, -2]);
    angles.shin_R = rotation([30, 0, 0]);
    angles.foot_R = rotation([6, 0, 0]);
    angles.thigh_L = rotation([21, 0, 2]);
    angles.shin_L = rotation([9, 0, 0]);
    angles.foot_L = rotation([7, 0, 0]);
  }
  // Blend in the same coordinate system even when the character changes mid-gesture.
  const rotations = new Float32Array(jointNames.length * 4);
  jointNames.forEach((name, i) => {
    (angles[name] ?? new THREE.Quaternion()).toArray(rotations, i * 4);
  });
  return {
    name: id, bones: jointNames.length, rotations, hips: new Float32Array([0, stride ? -.043 : 0, 0]),
    frames: 1, fps: 0, duration: 0, loop: false,
  };
}

export class ModelMotion {
  private readonly blender = new PoseBlender(jointNames.length, jointNames);
  private readonly clips = new Map<CameraShotId, ClipData>();
  private readonly baseY: number;
  private readonly bindings;
  private readonly delta = new THREE.Quaternion();
  private readonly tilt = new THREE.Euler();
  private readonly offset = new THREE.Quaternion();
  private readonly strength = [0, 0];
  private action = ACTIONS.hub;
  private turn = 0;
  private startTurn = 0;
  private follow = 0;
  private startFollow = 0;
  private age = 0;

  constructor(private readonly rig: ModelRig) {
    this.baseY = rig.hips.position.y;
    this.bindings = jointNames.map((name) => {
      const bone = rig[name];
      const basis = bone.getWorldQuaternion(new THREE.Quaternion());
      const local = bone.quaternion.clone().multiply(basis.clone().invert());
      const side = name.startsWith('hand_') || name.startsWith('forearm_') || name.startsWith('upperarm_')
        ? (name.endsWith('_R') ? 0 : 1) : null;
      return { bone, basis, local, name, side, wrist: name.startsWith('hand_'), upper: name.startsWith('upperarm_') };
    });
    for (const id of Object.keys(ACTIONS) as CameraShotId[]) this.clips.set(id, actionClip(id, rig));
  }

  play(shot: CameraShotId, immediate: boolean, previous?: ModelMotion) {
    if (this.blender.clipName === shot && !immediate) return;
    this.action = ACTIONS[shot];
    this.age = 0;
    this.startTurn = this.turn;
    this.startFollow = this.follow;
    if (previous) {
      copyPose(previous.blender.pose, this.blender.pose);
      this.startTurn = previous.startTurn;
      this.startFollow = previous.startFollow;
      this.age = previous.age;
      this.strength[0] = previous.strength[0];
      this.strength[1] = previous.strength[1];
    }
    const remaining = previous ? Math.max(.12, .46 - previous.blender.clipTime) : .46;
    this.blender.play(this.clips.get(shot)!, { blend: immediate ? 0 : remaining });
  }

  update(dt: number, time: number | null) {
    const pose = this.blender.update(dt);
    this.age = time === null ? 1 : this.age + dt;
    const { smoothstep } = THREE.MathUtils;
    const lead = smoothstep(this.age, 0, .24);
    const settle = smoothstep(this.age, .24, .67);
    const direction = Math.sign(this.action.spine[1] || this.action.head[1] || 1);
    this.turn = this.startTurn * (1 - lead) + direction * lead * (1 - settle);
    this.follow = this.startFollow * (1 - lead)
      + smoothstep(this.age, .28, .49) * (1 - smoothstep(this.age, .49, .8));
    const breath = time === null ? 0 : Math.sin(time * 1.48);
    const ease = 1 - Math.exp(-8 * dt);
    for (let i = 0; i < 2; i++) {
      this.strength[i] = time === null ? 0 : THREE.MathUtils.lerp(this.strength[i], this.action.sway?.[i] ?? .6, ease);
    }
    // Apply each joint in its native bind axes. Mixamo and runtime rigs differ here.
    this.bindings.forEach(({ bone, basis, local, name, side, wrist, upper }, i) => {
      this.delta.fromArray(pose.rotations, i * 4);
      // The shoulders trace a larger arc than their final orientation. The
      // head counter-turns and the hand follows through after the elbow stops.
      if (time !== null && (name === 'spine' || name === 'head')) {
        if (name === 'spine') this.tilt.set(.042 * Math.abs(this.turn) + .003 * breath, .185 * this.turn, .047 * this.turn);
        else this.tilt.set(.018 * breath + .064 * Math.abs(this.turn), -.106 * this.turn + .026 * Math.sin(time * .93), -.03 * this.turn);
        this.delta.premultiply(this.offset.setFromEuler(this.tilt));
      }
      // Let the wrist follow the forearm a fraction of a second later. Always
      // start from the blended gesture so the offset cannot accumulate.
      if (side !== null && time !== null) {
        const t = time + side * 1.17 - (wrist ? .14 : 0);
        const amount = this.strength[side] * (wrist ? .044 : upper ? .006 : .024);
        const sign = side ? 1 : -1;
        const arc = Math.abs(this.turn);
        this.tilt.set(
          amount * (.74 * Math.sin(1.65 * t) + .26 * Math.sin(2.81 * t)) + arc * (wrist ? .23 : upper ? .08 : -.16),
          amount * .4 * Math.sin(1.18 * t + .8) + sign * arc * (upper ? .16 : -.07),
          amount * .66 * Math.sin(1.41 * t + .3) + sign * (upper ? .15 * arc : wrist ? -.15 * this.follow : .04 * this.follow),
        );
        this.delta.premultiply(this.offset.setFromEuler(this.tilt));
      }
      bone.quaternion.copy(local).multiply(this.delta).multiply(basis);
    });
    if (this.rig.sleeves) {
      for (const side of ['R', 'L'] as const) {
        this.rig.sleeves[side].quaternion.multiplyQuaternions(
          this.rig[`upperarm_${side}`].quaternion, this.rig[`forearm_${side}`].quaternion,
        ).invert();
      }
    }
    this.rig.hips.position.y = this.baseY + pose.hips[1];
  }
}
