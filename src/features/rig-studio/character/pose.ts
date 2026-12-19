// 姿势与混合（纯逻辑，不依赖 three，可在 vitest 里直接验证）。
//
// 约定：每个骨骼的局部旋转用四元数 [x, y, z, w] 表示；髋部用局部平移表示。
// 动作片段是「短片段」：从起势到目标姿势，再回落到稳定姿态。
// 应用切换动作时，从「当前实际姿势」快照出发混合到新片段，
// 因此快速来回切换也不会回跳到站姿。

export interface Pose {
  /** 骨骼数 × 4 */
  rotations: Float32Array;
  /** 髋部局部平移 */
  hips: Float32Array;
}

export interface ClipData {
  name: string;
  duration: number;
  loop: boolean;
  fps: number;
  frames: number;
  bones: number;
  /** 帧 × 骨骼 × 4 */
  rotations: Float32Array;
  /** 帧 × 3 */
  hips: Float32Array;
}

export const createPose = (bones: number): Pose => ({
  rotations: new Float32Array(bones * 4),
  hips: new Float32Array(3),
});

export const copyPose = (src: Pose, dst: Pose): Pose => {
  dst.rotations.set(src.rotations);
  dst.hips.set(src.hips);
  return dst;
};

/** 在 from 与 to 之间按权重 w 做最短路径归一化插值。 */
export const blendPose = (from: Pose, to: Pose, w: number, out: Pose): Pose => {
  const a = from.rotations;
  const b = to.rotations;
  const o = out.rotations;
  for (let i = 0; i < o.length; i += 4) {
    const dot = a[i] * b[i] + a[i + 1] * b[i + 1] + a[i + 2] * b[i + 2] + a[i + 3] * b[i + 3];
    const s = dot < 0 ? -1 : 1;
    let x = a[i] + (s * b[i] - a[i]) * w;
    let y = a[i + 1] + (s * b[i + 1] - a[i + 1]) * w;
    let z = a[i + 2] + (s * b[i + 2] - a[i + 2]) * w;
    let q = a[i + 3] + (s * b[i + 3] - a[i + 3]) * w;
    const l = Math.hypot(x, y, z, q) || 1;
    x /= l;
    y /= l;
    z /= l;
    q /= l;
    o[i] = x;
    o[i + 1] = y;
    o[i + 2] = z;
    o[i + 3] = q;
  }
  for (let k = 0; k < 3; k++) out.hips[k] = from.hips[k] + (to.hips[k] - from.hips[k]) * w;
  return out;
};

export const sampleClip = (clip: ClipData, time: number, out: Pose): Pose => {
  const span = clip.duration > 0 ? clip.duration : 1;
  const t = clip.loop ? ((time % span) + span) % span : Math.min(Math.max(time, 0), span);
  const x = t * clip.fps;
  let i0 = Math.floor(x);
  let a = x - i0;
  if (i0 >= clip.frames - 1) {
    i0 = clip.frames - 1;
    a = 0;
  }
  const i1 = Math.min(i0 + 1, clip.frames - 1);
  const B = clip.bones;
  const p0 = i0 * B * 4;
  const p1 = i1 * B * 4;
  const o = out.rotations;
  const src = clip.rotations;
  for (let i = 0; i < o.length; i += 4) {
    const ax = src[p0 + i];
    const ay = src[p0 + i + 1];
    const az = src[p0 + i + 2];
    const aw = src[p0 + i + 3];
    const bx = src[p1 + i];
    const by = src[p1 + i + 1];
    const bz = src[p1 + i + 2];
    const bw = src[p1 + i + 3];
    const s = ax * bx + ay * by + az * bz + aw * bw < 0 ? -1 : 1;
    let x = ax + (s * bx - ax) * a;
    let y = ay + (s * by - ay) * a;
    let z = az + (s * bz - az) * a;
    let q = aw + (s * bw - aw) * a;
    const l = Math.hypot(x, y, z, q) || 1;
    x /= l;
    y /= l;
    z /= l;
    q /= l;
    o[i] = x;
    o[i + 1] = y;
    o[i + 2] = z;
    o[i + 3] = q;
  }
  for (let k = 0; k < 3; k++) {
    out.hips[k] = clip.hips[i0 * 3 + k] + (clip.hips[i1 * 3 + k] - clip.hips[i0 * 3 + k]) * a;
  }
  return out;
};

// ---------- 身体先起势：按部位错开混合时机 ----------
export type BoneGroup = 'core' | 'head' | 'leg' | 'arm' | 'hand' | 'finger' | 'coat' | 'hair';

export const boneGroup = (name: string): BoneGroup => {
  if (name.startsWith('coat_')) return 'coat';
  if (name.startsWith('hair_')) return 'hair';
  if (name.startsWith('hand_')) return 'hand';
  if (/^(thumb|index|middle|ring|pinky)_/.test(name)) return 'finger';
  if (name.startsWith('shoulder_') || name.startsWith('upperarm_') || name.startsWith('forearm_')) return 'arm';
  if (name.startsWith('thigh_') || name.startsWith('shin_') || name.startsWith('foot_') || name.startsWith('toe_')) return 'leg';
  if (name === 'neck' || name === 'head') return 'head';
  return 'core';
};

/** delay：相对躯干延后多少秒开始混合；span：混合时长倍率。 */
export const BLEND_PROFILE: Record<BoneGroup, { delay: number; span: number }> = {
  core: { delay: 0, span: 1 },
  head: { delay: 0.02, span: 1 },
  leg: { delay: 0.02, span: 1 },
  arm: { delay: 0.05, span: 1.05 },
  hand: { delay: 0.09, span: 1.15 },
  finger: { delay: 0.12, span: 1.25 },
  coat: { delay: 0.12, span: 1.5 },
  hair: { delay: 0.1, span: 1.3 },
};

const smooth = (t: number): number => {
  const x = t < 0 ? 0 : t > 1 ? 1 : t;
  return x * x * (3 - 2 * x);
};

export interface PlayOptions {
  /** 从当前姿势混合到新片段的时长（秒）。 */
  blend?: number;
  speed?: number;
  startAt?: number;
}

export class PoseBlender {
  readonly pose: Pose;
  private readonly from: Pose;
  private readonly target: Pose;
  private readonly delays: Float32Array;
  private readonly spans: Float32Array;
  private clip: ClipData | null = null;
  private time = 0;
  private speed = 1;
  private elapsed = 0;
  private blend = 0.3;
  private switchCount = 0;

  constructor(bones: number, names: string[], hipsBind: readonly [number, number, number] = [0, 0, 0]) {
    this.pose = createPose(bones);
    this.from = createPose(bones);
    this.target = createPose(bones);
    this.delays = new Float32Array(bones);
    this.spans = new Float32Array(bones);
    names.forEach((name, i) => {
      const g = BLEND_PROFILE[boneGroup(name)];
      this.delays[i] = g.delay;
      this.spans[i] = g.span;
    });
    for (let i = 0; i < bones; i++) this.pose.rotations.set([0, 0, 0, 1], i * 4);
    // 初始姿势 = 绑定姿态，髋部停在绑定位置
    this.pose.hips.set(hipsBind);
    this.from.hips.set(hipsBind);
    this.target.hips.set(hipsBind);
  }

  /** 当前片段名（尚未播放时为 null）。 */
  get clipName(): string | null {
    return this.clip?.name ?? null;
  }

  get clipTime(): number {
    return this.time;
  }

  /** 是否仍在从快照混合。 */
  get blending(): boolean {
    if (!this.clip) return false;
    let maxDelay = 0;
    let maxSpan = 1;
    for (let i = 0; i < this.delays.length; i++) {
      if (this.delays[i] > maxDelay) maxDelay = this.delays[i];
      if (this.spans[i] > maxSpan) maxSpan = this.spans[i];
    }
    return this.elapsed < maxDelay + this.blend * maxSpan;
  }

  /** 自上次调用 play 以来的切换次数（便于测试与调试）。 */
  get switches(): number {
    return this.switchCount;
  }

  /**
   * 切换到新片段。起点是「此刻屏幕上的姿势」，而不是片段自带的第一帧，
   * 所以无论上一段是否还在混合中，都不会回跳到站姿。
   */
  play(clip: ClipData, opts: PlayOptions = {}): void {
    copyPose(this.pose, this.from);
    this.clip = clip;
    this.time = opts.startAt ?? 0;
    this.speed = opts.speed ?? 1;
    this.elapsed = 0;
    // blend 为 0 表示直接取目标姿势；夹一个极小值避免除零得到 NaN。
    this.blend = Math.max(1e-4, opts.blend ?? 0.3);
    this.switchCount++;
  }

  update(dt: number): Pose {
    const clip = this.clip;
    if (!clip) return this.pose;
    this.time += dt * this.speed;
    this.elapsed += dt;
    sampleClip(clip, this.time, this.target);

    const a = this.from.rotations;
    const b = this.target.rotations;
    const o = this.pose.rotations;
    const snap = this.blend <= 1e-3;
    for (let i = 0, bone = 0; i < o.length; i += 4, bone++) {
      const w = snap ? 1 : smooth((this.elapsed - this.delays[bone]) / (this.blend * this.spans[bone]));
      const dot = a[i] * b[i] + a[i + 1] * b[i + 1] + a[i + 2] * b[i + 2] + a[i + 3] * b[i + 3];
      const s = dot < 0 ? -1 : 1;
      let x = a[i] + (s * b[i] - a[i]) * w;
      let y = a[i + 1] + (s * b[i + 1] - a[i + 1]) * w;
      let z = a[i + 2] + (s * b[i + 2] - a[i + 2]) * w;
      let q = a[i + 3] + (s * b[i + 3] - a[i + 3]) * w;
      const l = Math.hypot(x, y, z, q) || 1;
      x /= l;
      y /= l;
      z /= l;
      q /= l;
      o[i] = x;
      o[i + 1] = y;
      o[i + 2] = z;
      o[i + 3] = q;
    }
    const wh = snap ? 1 : smooth((this.elapsed - this.delays[0]) / this.blend);
    for (let k = 0; k < 3; k++) {
      this.pose.hips[k] = this.from.hips[k] + (this.target.hips[k] - this.from.hips[k]) * wh;
    }
    return this.pose;
  }
}

// ---------- 待机层：只保留轻微呼吸与重心变化 ----------
/** 把待机循环相对「站姿」的微小差异叠加到任意姿势上。 */
export class IdleLayer {
  private readonly sample: Pose;
  private readonly delta: Float32Array;

  constructor(
    private readonly clip: ClipData,
    private readonly base: Pose,
  ) {
    this.sample = createPose(clip.bones);
    this.delta = new Float32Array(clip.bones * 4);
  }

  /** time 为待机循环的时间；amount 为叠加强度（0..1）。 */
  apply(time: number, pose: Pose, amount = 1): void {
    sampleClip(this.clip, time, this.sample);
    const s = this.sample.rotations;
    const b = this.base.rotations;
    const d = this.delta;
    // delta = base⁻¹ · sample
    for (let i = 0; i < d.length; i += 4) {
      const ax = -b[i];
      const ay = -b[i + 1];
      const az = -b[i + 2];
      const aw = b[i + 3];
      const bx = s[i];
      const by = s[i + 1];
      const bz = s[i + 2];
      const bw = s[i + 3];
      d[i] = aw * bx + ax * bw + ay * bz - az * by;
      d[i + 1] = aw * by - ax * bz + ay * bw + az * bx;
      d[i + 2] = aw * bz + ax * by - ay * bx + az * bw;
      d[i + 3] = aw * bw - ax * bx - ay * by - az * bz;
    }
    const o = pose.rotations;
    for (let i = 0; i < o.length; i += 4) {
      const ax = o[i];
      const ay = o[i + 1];
      const az = o[i + 2];
      const aw = o[i + 3];
      const sign = d[i + 3] < 0 ? -1 : 1;
      let bx = sign * d[i] * amount;
      let by = sign * d[i + 1] * amount;
      let bz = sign * d[i + 2] * amount;
      let bw = 1 + (sign * d[i + 3] - 1) * amount;
      const dl = Math.hypot(bx, by, bz, bw) || 1;
      bx /= dl;
      by /= dl;
      bz /= dl;
      bw /= dl;
      let x = aw * bx + ax * bw + ay * bz - az * by;
      let y = aw * by - ax * bz + ay * bw + az * bx;
      let z = aw * bz + ax * by - ay * bx + az * bw;
      let q = aw * bw - ax * bx - ay * by - az * bz;
      const l = Math.hypot(x, y, z, q) || 1;
      x /= l;
      y /= l;
      z /= l;
      q /= l;
      o[i] = x;
      o[i + 1] = y;
      o[i + 2] = z;
      o[i + 3] = q;
    }
    for (let k = 0; k < 3; k++) {
      pose.hips[k] += (this.sample.hips[k] - this.base.hips[k]) * amount;
    }
  }
}
