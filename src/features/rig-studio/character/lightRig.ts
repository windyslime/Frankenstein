// 灯光：独立于角色动画。
// 炭黑剪影不吃光照，灯光只决定两件事：极轻的明暗交界朝向，以及品牌色落在哪一侧边缘。

import * as THREE from 'three';

export interface LightState {
  /** 主光方向（指向光源）。 */
  key?: [number, number, number];
  /** 轮廓光方向（指向光源），品牌色只落在朝向它的一侧边缘。 */
  rim?: [number, number, number];
  /** 明暗交界强度 0..1。 */
  tone?: number;
}

const damp = (current: number, target: number, rate: number, dt: number): number =>
  current + (target - current) * (1 - Math.exp(-rate * dt));

export class LightRig {
  readonly key = new THREE.Vector3(-0.45, 0.55, 0.7).normalize();
  readonly rim = new THREE.Vector3(0.8, 0.35, -0.45).normalize();
  tone = 0.35;
  /** 灯光过渡速率（1/秒）。 */
  rate = 7;
  private readonly keyGoal = new THREE.Vector3();
  private readonly rimGoal = new THREE.Vector3();
  private toneGoal = 0.35;

  constructor() {
    this.keyGoal.copy(this.key);
    this.rimGoal.copy(this.rim);
  }

  set(state: LightState, immediate = false): void {
    if (state.key) this.keyGoal.set(...state.key).normalize();
    if (state.rim) this.rimGoal.set(...state.rim).normalize();
    if (state.tone !== undefined) this.toneGoal = state.tone;
    if (immediate) {
      this.key.copy(this.keyGoal);
      this.rim.copy(this.rimGoal);
      this.tone = this.toneGoal;
    }
  }

  update(dt: number): void {
    const k = 1 - Math.exp(-this.rate * dt);
    this.key.lerp(this.keyGoal, k).normalize();
    this.rim.lerp(this.rimGoal, k).normalize();
    this.tone = damp(this.tone, this.toneGoal, this.rate, dt);
  }
}
