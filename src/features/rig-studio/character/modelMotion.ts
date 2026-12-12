import * as THREE from 'three';
import type { CameraShotId } from '../silhouetteMotion';
import { jointNames, type Joint, type ModelRig } from './modelRig';
import { blendPose, copyPose, createPose, PoseBlender, type ClipData, type Pose } from './pose';

type Direction = [number, number, number];
type Gesture = [upperArm: Direction, forearm: Direction, fingers: Direction];
interface Action {
  spine: Direction;
  head: Direction;
  right?: Gesture;
  left?: Gesture;
  roll?: number;
  sway?: [right: number, left: number];
}

// Directions are relative to the chest. The sign of X is mirrored for the right arm.
// The hand follows the elbow, so a sleeve stays attached even on a reversed switch.
const reach: Gesture = [[.39, -.14, .9], [.24, .42, .88], [.42, .25, .88]];
const open: Gesture = [[.57, -.8, -.18], [.68, -.72, .12], [.6, -.8, .1]];
const cup: Gesture = [[.16, -.76, .63], [-.5, .63, .59], [-.34, .94, .08]];
const gather: Gesture = [[.70, -.31, .65], [-.425, .33, .78], [-.96, .20, .21]];
const present: Gesture = [[.64, -.12, .76], [.24, .42, .88], [-.33, .26, .91]];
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
    spine: [2, -10, 3], head: [0, -10, 0], sway: [.14, .35],
    right: [[.64, -.11, .76], [-.45, .87, -.12], [-.94, .25, .16]],
  },
  throat: {
    spine: [1, 7, -3], head: [-4, 13, -9], sway: [.3, .86],
    left: [[.29, -.88, .37], [.03, .61, .79], [.43, .12, .90]],
  },
  chest: { spine: [2, 0, 0], head: [10, 4, -2], right: cup, left: cup, sway: [.2, .2] },
  right_arm: { spine: [5, -6, -8], head: [-2, -15, 3], right: reach, left: open, sway: [1, .65] },
  left_arm: {
    spine: [2, 12, 4], head: [6, 7, -3], sway: [.5, .85],
    left: [[.63, -.61, .49], [.03, .65, .76], [.46, .18, .87]],
    right: [[.68, -.61, .4], [.35, -.56, .75], [.58, -.6, .55]],
  },
  torso: {
    spine: [-3, 5, 0], head: [1, 8, -3], sway: [.1, .1],
    right: [[.09, -.72, .69], [-.84, .35, .41], [-.84, .4, -.34]],
    left: [[.07, -.84, .54], [-.9, .05, .43], [-.95, .24, -.17]],
  },
  legs: {
    spine: [1, 0, 0], head: [4, 0, 0], right: present, left: present, roll: -66, sway: [.22, .22],
  },
};

const rotation = ([x, y, z]: Direction) => new THREE.Quaternion().setFromEuler(
  new THREE.Euler(THREE.MathUtils.degToRad(x), THREE.MathUtils.degToRad(y), THREE.MathUtils.degToRad(z)),
);

function poseFor({ spine, head, right, left, roll = 0 }: Action, rig: ModelRig): Pose {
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
    function aim(bind: THREE.Vector3, [x, y, z]: Direction, twist = 0) {
      const target = new THREE.Vector3(sign * x, y, z).normalize().applyQuaternion(parent.clone().invert());
      const local = new THREE.Quaternion().setFromUnitVectors(bind, target);
      if (twist) local.multiply(new THREE.Quaternion().setFromAxisAngle(bind, THREE.MathUtils.degToRad(sign * twist)));
      parent.multiply(local);
      return local;
    }
    angles[`upperarm_${side}`] = aim(upper, gesture[0]);
    angles[`forearm_${side}`] = aim(lower, gesture[1], roll * .68);
    angles[`hand_${side}`] = aim(lower, gesture[2], roll * .32);
  }
  // Blend in the same coordinate system even when the character changes mid-gesture.
  const rotations = new Float32Array(jointNames.length * 4);
  jointNames.forEach((name, i) => {
    (angles[name] ?? new THREE.Quaternion()).toArray(rotations, i * 4);
  });
  return { rotations, hips: new Float32Array(3) };
}

// The first pose blends from the current frame. After the shoulders arrive,
// the hands open, travel slightly past the resting pose, and settle once.
function actionClip(id: CameraShotId, rig: ModelRig): ClipData {
  const bones = jointNames.length;
  const rest = poseFor(ACTIONS[id], rig);
  if (id !== 'legs') return { ...rest, name: id, bones, frames: 1, fps: 0, duration: 0, loop: false };

  const closed = poseFor({ spine: [7, 0, 0], head: [14, 0, 0], right: gather, left: gather }, rig);
  const extend: Gesture = [[.70, -.07, .71], [.25, .48, .84], [-.22, .42, .88]];
  const wide = poseFor({ spine: [-2, 0, 0], head: [1, 0, 0], right: extend, left: extend, roll: -54 }, rig);
  const fps = 40;
  const frames = 49;
  const rotations = new Float32Array(frames * bones * 4);
  const sample = createPose(bones);
  for (let frame = 0; frame < frames; frame++) {
    const t = frame / fps;
    if (t < .84) blendPose(closed, wide, THREE.MathUtils.smoothstep(t, .46, .84), sample);
    else blendPose(wide, rest, THREE.MathUtils.smoothstep(t, .84, 1.2), sample);
    rotations.set(sample.rotations, frame * bones * 4);
  }
  return { name: id, bones, rotations, hips: new Float32Array(frames * 3), frames, fps, duration: (frames - 1) / fps, loop: false };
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
  private curl = 0;

  constructor(private readonly rig: ModelRig, private readonly setCurl: (value: number) => void) {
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
      this.curl = previous.curl;
      this.strength[0] = previous.strength[0];
      this.strength[1] = previous.strength[1];
    }
    const blend = shot === 'legs' ? .32 : .46;
    const remaining = previous ? Math.max(.12, blend - previous.blender.clipTime) : blend;
    const clip = this.clips.get(shot)!;
    this.blender.play(clip, {
      blend: immediate ? 0 : remaining,
      startAt: immediate ? clip.duration : this.age,
    });
  }

  get verificationTime() {
    return this.blender.clipName === 'legs' ? this.blender.clipTime : 0;
  }

  update(dt: number, time: number | null) {
    const pose = this.blender.update(dt);
    this.age = time === null ? 1 : this.age + dt;
    const { smoothstep } = THREE.MathUtils;
    const lead = smoothstep(this.age, 0, .24);
    const settle = smoothstep(this.age, .24, .67);
    const direction = Math.sign(this.action.spine[1] || this.action.head[1]);
    this.turn = this.startTurn * (1 - lead) + direction * lead * (1 - settle);
    this.follow = this.startFollow * (1 - lead)
      + smoothstep(this.age, .28, .49) * (1 - smoothstep(this.age, .49, .8));
    const breath = time === null ? 0 : Math.sin(time * 1.48);
    const ease = 1 - Math.exp(-8 * dt);
    const curl = this.verificationTime > 0
      ? 1 - .56 * smoothstep(this.verificationTime, .4, .76) + .46 * smoothstep(this.verificationTime, .76, 1.15)
      : this.action === ACTIONS.torso ? .54 : this.action === ACTIONS.head ? .4 : .18;
    this.curl = time === null ? curl : THREE.MathUtils.lerp(this.curl, curl, 1 - Math.exp(-15 * dt));
    this.setCurl(this.curl);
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
