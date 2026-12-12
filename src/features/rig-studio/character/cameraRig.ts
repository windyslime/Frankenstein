// 镜头：独立于角色动画。
// 每个镜头只描述「取景框 + 方位」，相机自动后退到能完整容纳取景框，
// 因此窗口变窄或变矮时构图会自适应；切换镜头时先延迟、再缓动跟进（身体先起势，镜头随后跟进）。

import * as THREE from 'three';

export interface ShotDef {
  /** 取景框中心：相对 bone（或世界原点）的偏移。 */
  center: [number, number, number];
  /** 取景框宽高（米）。 */
  width: number;
  height: number;
  /** 偏航（度，正 = 绕到角色左侧）、俯仰（度，正 = 俯视）。 */
  yaw: number;
  pitch: number;
  fov: number;
  /** 取景框跟随的骨骼；缺省为世界坐标。 */
  bone?: string;
  /** 取景框中心落在视口的位置（0..1，0.5 为居中；y 自上而下）。 */
  anchor?: [number, number];
  /** 四周留白倍率。 */
  margin?: number;
}

export const SHOTS = {
  /** 全身。 */
  full: { center: [0, 0.96, 0], width: 1.3, height: 2.04, yaw: 22, pitch: 1.5, fov: 26, margin: 1.05 },
  /** 全身、略偏左，给右侧界面留位。 */
  fullSide: { center: [0, 0.96, 0], width: 1.5, height: 2.04, yaw: -24, pitch: 1.5, fov: 26, anchor: [0.42, 0.5], margin: 1.05 },
  /** 头肩特写。 */
  headShoulder: { center: [0.02, 0.03, 0.01], width: 0.56, height: 0.56, yaw: 34, pitch: 1, fov: 24, bone: 'neck', margin: 1.04 },
  /** 侧脸特写。 */
  profile: { center: [0.0, 0.06, 0.02], width: 0.5, height: 0.52, yaw: 62, pitch: 0.5, fov: 24, bone: 'head', margin: 1.04 },
  /** 半身。 */
  upper: { center: [0, 0.2, 0], width: 0.95, height: 0.98, yaw: 24, pitch: 2, fov: 26, bone: 'spine', margin: 1.05 },
  /** 胸前与双手。 */
  chest: { center: [0, 0.2, 0.06], width: 0.86, height: 0.8, yaw: 14, pitch: 2, fov: 26, bone: 'chest', margin: 1.05 },
  /** 下身与迈步。 */
  legs: { center: [0, -0.3, 0.05], width: 1.2, height: 1.25, yaw: -30, pitch: 3, fov: 26, bone: 'hips', margin: 1.05 },
} satisfies Record<string, ShotDef>;

export type ShotName = keyof typeof SHOTS;

/** 容纳取景框所需的相机距离；anchor 偏离中心时按剩余空间计算。 */
export const fitDistance = (shot: ShotDef, aspect: number): number => {
  const t = Math.tan((shot.fov * Math.PI) / 360);
  const [ax, ay] = shot.anchor ?? [0.5, 0.5];
  const roomX = Math.max(0.05, 2 * Math.min(ax, 1 - ax));
  const roomY = Math.max(0.05, 2 * Math.min(ay, 1 - ay));
  const dh = shot.height / (2 * t * roomY);
  const dw = shot.width / (2 * t * aspect * roomX);
  return Math.max(dh, dw) * (shot.margin ?? 1);
};

const smoothDamp = (current: number, target: number, vel: number, smoothTime: number, dt: number): [number, number] => {
  const omega = 2 / Math.max(1e-4, smoothTime);
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = current - target;
  const temp = (vel + omega * change) * dt;
  const nextVel = (vel - omega * temp) * exp;
  return [target + (change + temp) * exp, nextVel];
};

export type BoneResolver = (bone: string | undefined) => THREE.Vector3;

export class CameraRig {
  readonly camera: THREE.PerspectiveCamera;
  /** 镜头缓动时间（秒）。 */
  smoothTime = 0.34;
  private shot: ShotDef = SHOTS.full;
  private pending: ShotDef | null = null;
  private delay = 0;
  private aspect = 1;
  private readonly pos = new THREE.Vector3();
  private readonly posVel = new THREE.Vector3();
  private readonly look = new THREE.Vector3();
  private readonly lookVel = new THREE.Vector3();
  private fov = 26;
  private fovVel = 0;
  private started = false;

  constructor(aspect = 1) {
    this.aspect = aspect;
    this.camera = new THREE.PerspectiveCamera(26, aspect, 0.1, 60);
  }

  get current(): ShotDef {
    return this.shot;
  }

  /** 镜头是否还在等待延迟（身体已经先动）。 */
  get waiting(): boolean {
    return this.pending !== null;
  }

  setShot(shot: ShotDef, opts: { delay?: number; immediate?: boolean } = {}): void {
    if (opts.immediate) {
      this.shot = shot;
      this.pending = null;
      this.delay = 0;
      this.started = false;
      return;
    }
    this.pending = shot;
    this.delay = opts.delay ?? 0.14;
  }

  resize(aspect: number): void {
    this.aspect = Math.max(0.2, aspect);
    this.camera.aspect = this.aspect;
    this.camera.updateProjectionMatrix();
  }

  private goal(shot: ShotDef, resolve: BoneResolver): { pos: THREE.Vector3; look: THREE.Vector3 } {
    const base = resolve(shot.bone);
    const target = new THREE.Vector3(shot.center[0], shot.center[1], shot.center[2]).add(base);
    const dist = fitDistance(shot, this.aspect);
    const yaw = (shot.yaw * Math.PI) / 180;
    const pitch = (shot.pitch * Math.PI) / 180;
    const dir = new THREE.Vector3(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch));
    const pos = target.clone().addScaledVector(dir, dist);
    const forward = dir.clone().negate();
    const right = new THREE.Vector3().crossVectors(forward, new THREE.Vector3(0, 1, 0)).normalize();
    const up = new THREE.Vector3().crossVectors(right, forward).normalize();
    const t = Math.tan((shot.fov * Math.PI) / 360);
    const visH = 2 * t * dist;
    const visW = visH * this.aspect;
    const [ax, ay] = shot.anchor ?? [0.5, 0.5];
    const look = target
      .clone()
      .addScaledVector(right, (0.5 - ax) * visW)
      .addScaledVector(up, -(0.5 - ay) * visH);
    return { pos, look };
  }

  /** 立刻把相机放到目标镜头（无过渡）。 */
  snap(resolve: BoneResolver): void {
    const g = this.goal(this.shot, resolve);
    this.pos.copy(g.pos);
    this.look.copy(g.look);
    this.fov = this.shot.fov;
    this.posVel.set(0, 0, 0);
    this.lookVel.set(0, 0, 0);
    this.fovVel = 0;
    this.started = true;
    this.apply();
  }

  update(dt: number, resolve: BoneResolver): void {
    if (this.pending) {
      this.delay -= dt;
      if (this.delay <= 0) {
        this.shot = this.pending;
        this.pending = null;
      }
    }
    const g = this.goal(this.shot, resolve);
    if (!this.started) {
      this.pos.copy(g.pos);
      this.look.copy(g.look);
      this.fov = this.shot.fov;
      this.started = true;
    } else {
      const st = this.smoothTime;
      const [px, pvx] = smoothDamp(this.pos.x, g.pos.x, this.posVel.x, st, dt);
      const [py, pvy] = smoothDamp(this.pos.y, g.pos.y, this.posVel.y, st, dt);
      const [pz, pvz] = smoothDamp(this.pos.z, g.pos.z, this.posVel.z, st, dt);
      this.pos.set(px, py, pz);
      this.posVel.set(pvx, pvy, pvz);
      const [lx, lvx] = smoothDamp(this.look.x, g.look.x, this.lookVel.x, st, dt);
      const [ly, lvy] = smoothDamp(this.look.y, g.look.y, this.lookVel.y, st, dt);
      const [lz, lvz] = smoothDamp(this.look.z, g.look.z, this.lookVel.z, st, dt);
      this.look.set(lx, ly, lz);
      this.lookVel.set(lvx, lvy, lvz);
      const [f, fv] = smoothDamp(this.fov, this.shot.fov, this.fovVel, st, dt);
      this.fov = f;
      this.fovVel = fv;
    }
    this.apply();
  }

  private apply(): void {
    this.camera.position.copy(this.pos);
    this.camera.lookAt(this.look);
    if (Math.abs(this.camera.fov - this.fov) > 1e-4) {
      this.camera.fov = this.fov;
      this.camera.updateProjectionMatrix();
    }
  }
}
