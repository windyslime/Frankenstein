// 三渲二角色舞台：加载 GLB，按当前姿势混合动作，镜头与灯光独立驱动，品牌色只落在局部边缘或焦点。

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CameraRig, SHOTS, type ShotDef, type ShotName } from './cameraRig';
import { LightRig, type LightState } from './lightRig';
import { SLOT_COUNT, createToonMaterials, type ToonMaterials } from './materials';
import { type ClipData, IdleLayer, type Pose, PoseBlender, copyPose, createPose, sampleClip } from './pose';
import { ROLE_ACTIONS, type RoleName, SLOT } from './roles';

export interface CharacterStageOptions {
  /** GLB 地址。 */
  glbUrl: string;
  canvas?: HTMLCanvasElement;
  /** 尺寸来源；缺省用 canvas 的父元素。 */
  container?: HTMLElement;
  /** 背景色；null 为透明（作为界面背景层）。 */
  background?: string | null;
  pixelRatio?: number;
  maxPixelRatio?: number;
  antialias?: boolean;
  preserveDrawingBuffer?: boolean;
  /** 细线管烘焙半径（米），需与生成器设定一致。 */
  lineRadius?: number;
}

export interface ActionOptions {
  /** 从当前姿势混合到新片段的时长（秒）。 */
  blend?: number;
  speed?: number;
  startAt?: number;
}

export interface RoleOptions extends ActionOptions {
  /** 是否同时切换镜头（默认切换）。 */
  shot?: boolean;
  /** 镜头跟进延迟（秒）：身体先起势，镜头随后跟进。 */
  shotDelay?: number;
  /** 立即切镜头，不缓动。 */
  shotImmediate?: boolean;
}

export interface AccentOptions {
  /** 品牌色；null 关闭。 */
  color?: string | null;
  /** 高亮哪些部位边缘；'auto' = 当前分工对应的部位。 */
  slot?: number | number[] | 'auto';
  strength?: number;
  /** 焦点锚点（anchor_*）；null 关闭。 */
  focus?: string | null;
  focusStrength?: number;
  focusRadius?: number;
}

const DEFAULT_LINE_RADIUS = 0.0011;
const ZERO = new THREE.Vector3();

export class CharacterStage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly rig: CameraRig;
  readonly light = new LightRig();
  readonly materials: ToonMaterials;
  readonly clipNames: string[];

  private readonly canvas: HTMLCanvasElement;
  private readonly container: HTMLElement | null;
  private readonly maxPixelRatio: number;
  private readonly fixedPixelRatio: number | null;
  private readonly bones: THREE.Object3D[];
  private readonly hips: THREE.Object3D;
  private readonly boneByName = new Map<string, THREE.Object3D>();
  private readonly anchors = new Map<string, THREE.Object3D>();
  private readonly clips = new Map<string, ClipData>();
  private readonly blender: PoseBlender;
  private readonly applied: Pose;
  private idle: IdleLayer | null = null;
  private idleAmount = 1;
  private clock = 0;
  private role: RoleName | null = null;
  private brandColor: string | null = null;
  private accentSlot: number | number[] | 'auto' = 'auto';
  private accentStrength = 1;
  private focusAnchor: string | null = null;
  private focusStrength = 1;
  private focusRadius = 0.16;
  private readonly slotTarget = new Float32Array(SLOT_COUNT);
  private readonly slotColorTarget: THREE.Color[] = [];
  private focusTarget = 0;
  private readonly focusColorTarget = new THREE.Color();
  private readonly tmp = new THREE.Vector3();
  private readonly viewportSize = new THREE.Vector2();
  private raf: number | null = null;
  private lastTime = 0;
  private disposed = false;

  private constructor(canvas: HTMLCanvasElement, container: HTMLElement | null, opts: CharacterStageOptions, gltf: Awaited<ReturnType<GLTFLoader['loadAsync']>>) {
    this.canvas = canvas;
    this.container = container ?? (canvas.parentElement as HTMLElement | null);
    this.maxPixelRatio = opts.maxPixelRatio ?? 2;
    this.fixedPixelRatio = opts.pixelRatio ?? null;

    const transparent = opts.background === null || opts.background === undefined;
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: opts.antialias ?? true,
      alpha: transparent,
      preserveDrawingBuffer: opts.preserveDrawingBuffer ?? false,
    });
    this.renderer.setClearColor(transparent ? 0x000000 : new THREE.Color(opts.background as string), transparent ? 0 : 1);

    this.materials = createToonMaterials(opts.lineRadius ?? DEFAULT_LINE_RADIUS);
    this.rig = new CameraRig(1);

    // ---------- 网格与材质 ----------
    const meshes: THREE.SkinnedMesh[] = [];
    gltf.scene.traverse((obj) => {
      const mesh = obj as THREE.SkinnedMesh;
      if (!mesh.isSkinnedMesh) return;
      meshes.push(mesh);
      const name = (mesh.material as THREE.Material).name;
      const mat = this.materials[name as keyof ToonMaterials];
      if (mat && mat instanceof THREE.Material) mesh.material = mat;
      mesh.frustumCulled = false;
    });
    if (meshes.length === 0) throw new Error('GLB 中没有蒙皮网格');
    this.scene.add(gltf.scene);

    // ---------- 骨骼 ----------
    this.bones = meshes[0].skeleton.bones;
    this.bones.forEach((b) => this.boneByName.set(b.name, b));
    gltf.scene.traverse((obj) => {
      if (obj.name.startsWith('anchor_')) this.anchors.set(obj.name, obj);
    });
    const hips = this.boneByName.get('hips');
    if (!hips) throw new Error('GLB 缺少 hips 骨骼');
    this.hips = hips;

    // ---------- 动画片段 ----------
    const B = this.bones.length;
    const indexByName = new Map<string, number>();
    this.bones.forEach((b, i) => indexByName.set(b.name, i));
    const meta = new Map<string, { loop?: boolean }>();
    const extras = (gltf.parser.json.extras ?? {}) as { clips?: Array<{ name: string; loop?: boolean }> };
    for (const c of extras.clips ?? []) meta.set(c.name, c);
    for (const clip of gltf.animations) {
      const frames = clip.tracks.length ? clip.tracks[0].times.length : 0;
      if (frames === 0) continue;
      const rotations = new Float32Array(frames * B * 4);
      const hipsTrack = new Float32Array(frames * 3);
      for (const track of clip.tracks) {
        const dot = track.name.lastIndexOf('.');
        const node = track.name.slice(0, dot);
        const path = track.name.slice(dot + 1);
        const bi = indexByName.get(node);
        if (bi === undefined) continue;
        if (path === 'quaternion') {
          for (let f = 0; f < frames; f++) {
            rotations.set(track.values.subarray(f * 4, f * 4 + 4), (f * B + bi) * 4);
          }
        } else if (path === 'position' && node === 'hips') {
          for (let f = 0; f < frames; f++) hipsTrack.set(track.values.subarray(f * 3, f * 3 + 3), f * 3);
        }
      }
      const duration = clip.duration || 1;
      this.clips.set(clip.name, {
        name: clip.name,
        duration,
        loop: meta.get(clip.name)?.loop ?? false,
        fps: frames > 1 ? (frames - 1) / duration : 0,
        frames,
        bones: B,
        rotations,
        hips: hipsTrack,
      });
    }
    this.clipNames = [...this.clips.keys()];

    this.blender = new PoseBlender(B, this.bones.map((b) => b.name), [hips.position.x, hips.position.y, hips.position.z]);
    this.applied = createPose(B);

    // 待机层：把 idle 相对站姿的呼吸与重心变化叠加到任意动作上
    const idleClip = this.clips.get('idle');
    const standClip = this.clips.get('overview');
    if (idleClip && standClip) {
      const base = sampleClip(standClip, standClip.duration, createPose(B));
      this.idle = new IdleLayer(idleClip, base);
    }

    for (let i = 0; i < SLOT_COUNT; i++) this.slotColorTarget.push(new THREE.Color('#b4b8bf'));
    this.focusColorTarget.set('#b4b8bf');

    this.resize();
    if (standClip) this.blender.play(standClip, { blend: 0, startAt: standClip.duration });
    this.update(0);
    this.rig.snap((bone) => this.resolve(bone));
  }

  static async create(opts: CharacterStageOptions): Promise<CharacterStage> {
    const canvas = opts.canvas ?? document.createElement('canvas');
    const gltf = await new GLTFLoader().loadAsync(opts.glbUrl);
    return new CharacterStage(canvas, opts.container ?? null, opts, gltf);
  }

  get canvasElement(): HTMLCanvasElement {
    return this.canvas;
  }

  get currentRole(): RoleName | null {
    return this.role;
  }

  get currentClip(): string | null {
    return this.blender.clipName;
  }

  /** 动作是否仍在从当前姿势混合。 */
  get blending(): boolean {
    return this.blender.blending;
  }

  get ready(): boolean {
    return !this.disposed;
  }

  private resolve(bone: string | undefined): THREE.Vector3 {
    if (!bone) return ZERO;
    const obj = this.boneByName.get(bone);
    return obj ? obj.getWorldPosition(this.tmp) : ZERO;
  }

  // ---------- 动作 ----------
  /** 播放一个命名片段：从当前姿势混合过去，不回跳站姿。 */
  setAction(name: string, opts: ActionOptions = {}): void {
    const clip = this.clips.get(name);
    if (!clip) throw new Error(`未知动作片段 ${name}（可用：${this.clipNames.join(', ')}）`);
    this.blender.play(clip, opts);
  }

  /** 切换分工：动作 + 镜头 + 品牌色落点一起切。 */
  setRole(role: RoleName, opts: RoleOptions = {}): void {
    const def = ROLE_ACTIONS[role];
    this.role = role;
    this.setAction(def.clip, opts);
    if (opts.shot !== false) {
      this.rig.setShot(SHOTS[def.shot], { delay: opts.shotDelay ?? 0.16, immediate: opts.shotImmediate });
    }
    this.setAccent({ slot: 'auto', focus: def.focus });
  }

  // ---------- 镜头与灯光（独立于角色动画） ----------
  setShot(name: ShotName, opts: { delay?: number; immediate?: boolean } = {}): void {
    this.rig.setShot(SHOTS[name] as ShotDef, opts);
  }

  setLight(state: LightState, immediate = false): void {
    this.light.set(state, immediate);
  }

  // ---------- 品牌色 ----------
  /** 设置模型品牌色（只出现在局部边缘或焦点）。 */
  setBrandColor(color: string | null): void {
    this.brandColor = color;
    this.setAccent({});
  }

  setAccent(opts: AccentOptions): void {
    if (opts.color !== undefined) this.brandColor = opts.color;
    if (opts.slot !== undefined) this.accentSlot = opts.slot;
    if (opts.strength !== undefined) this.accentStrength = opts.strength;
    if (opts.focus !== undefined) this.focusAnchor = opts.focus;
    if (opts.focusStrength !== undefined) this.focusStrength = opts.focusStrength;
    if (opts.focusRadius !== undefined) this.focusRadius = opts.focusRadius;

    const color = this.brandColor ? new THREE.Color(this.brandColor) : null;
    this.slotTarget.fill(0);
    if (color) {
      let slots: number[] = [];
      if (this.accentSlot === 'auto') {
        if (this.role) slots = [SLOT[ROLE_ACTIONS[this.role].slot]];
      } else if (Array.isArray(this.accentSlot)) {
        slots = this.accentSlot;
      } else {
        slots = [this.accentSlot];
      }
      for (const s of slots) {
        if (s >= 0 && s < SLOT_COUNT) {
          this.slotTarget[s] = this.accentStrength;
          this.slotColorTarget[s].copy(color);
        }
      }
    }
    this.focusTarget = color && this.focusAnchor ? this.focusStrength : 0;
    if (color) this.focusColorTarget.copy(color);
  }

  // ---------- 尺寸 ----------
  /** 按窗口尺寸重新构图。 */
  resize(width?: number, height?: number): void {
    const el = this.container ?? this.canvas;
    const w = Math.max(1, Math.round(width ?? (el.clientWidth || this.canvas.width || 1)));
    const h = Math.max(1, Math.round(height ?? (el.clientHeight || this.canvas.height || 1)));
    const pr = this.fixedPixelRatio ?? Math.min(window.devicePixelRatio || 1, this.maxPixelRatio);
    this.renderer.setPixelRatio(pr);
    this.renderer.setSize(w, h, false);
    this.rig.resize(w / h);
  }

  // ---------- 更新 ----------
  /** 推进 dt 秒并渲染一帧。 */
  update(dt: number): void {
    if (this.disposed) return;
    this.clock += dt;
    this.blender.update(dt);
    copyPose(this.blender.pose, this.applied);
    if (this.idle) {
      const target = this.blender.clipName === 'idle' ? 0 : 1;
      this.idleAmount += (target - this.idleAmount) * (1 - Math.exp(-6 * dt));
      this.idle.apply(this.clock, this.applied, this.idleAmount);
    }

    const r = this.applied.rotations;
    for (let i = 0; i < this.bones.length; i++) {
      this.bones[i].quaternion.set(r[i * 4], r[i * 4 + 1], r[i * 4 + 2], r[i * 4 + 3]);
    }
    this.hips.position.set(this.applied.hips[0], this.applied.hips[1], this.applied.hips[2]);
    this.scene.updateMatrixWorld(true);

    this.light.update(dt);
    this.rig.update(dt, (bone) => this.resolve(bone));

    // 品牌色平滑过渡
    const u = this.materials.uniforms;
    const k = 1 - Math.exp(-9 * dt);
    for (let s = 0; s < SLOT_COUNT; s++) {
      u.uSlotAmount.value[s] += (this.slotTarget[s] - u.uSlotAmount.value[s]) * k;
      const cur = u.uSlotColor.value[s];
      const tgt = this.slotColorTarget[s];
      cur.x += (tgt.r - cur.x) * k;
      cur.y += (tgt.g - cur.y) * k;
      cur.z += (tgt.b - cur.z) * k;
    }
    u.uFocusAmount.value += (this.focusTarget - u.uFocusAmount.value) * k;
    u.uFocusColor.value.lerp(this.focusColorTarget, k);
    u.uFocusRadius.value += (this.focusRadius - u.uFocusRadius.value) * k;
    if (this.focusAnchor) {
      const a = this.anchors.get(this.focusAnchor);
      if (a) u.uFocusPos.value.copy(a.getWorldPosition(this.tmp));
    }

    u.uLightDir.value.copy(this.light.key);
    u.uRimDir.value.copy(this.light.rim);
    u.uTone.value = this.light.tone;

    const size = this.renderer.getDrawingBufferSize(this.viewportSize);
    const pr = this.renderer.getPixelRatio();
    u.uViewport.value.copy(size);
    u.uPxScale.value = (2 * Math.tan((this.rig.camera.fov * Math.PI) / 360)) / size.y;
    // 线宽以 CSS 像素计，乘上像素比
    u.uOutlinePx.value = 1.5 * pr;
    u.uLinePx.value = 1.45 * pr;

    this.renderer.render(this.scene, this.rig.camera);
  }

  /** 启动实时循环。 */
  start(): void {
    if (this.disposed || this.raf !== null) return;
    this.lastTime = performance.now();
    const loop = (now: number): void => {
      if (this.disposed) return;
      const dt = Math.min(0.05, Math.max(0, (now - this.lastTime) / 1000));
      this.lastTime = now;
      this.update(dt);
      if (!this.disposed) this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  stop(): void {
    if (this.raf !== null) {
      cancelAnimationFrame(this.raf);
      this.raf = null;
    }
  }

  dispose(): void {
    this.stop();
    this.disposed = true;
    const geometries = new Set<THREE.BufferGeometry>();
    const materials = new Set<THREE.Material>();
    const skeletons = new Set<THREE.Skeleton>();
    this.scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      geometries.add(mesh.geometry);
      for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        materials.add(mat);
      }
      if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) {
        skeletons.add((mesh as THREE.SkinnedMesh).skeleton);
      }
    });
    geometries.forEach((geometry) => geometry.dispose());
    skeletons.forEach((skeleton) => skeleton.dispose());
    materials.forEach((mat) => mat.dispose());
    for (const mat of [this.materials.body, this.materials.edge, this.materials.accent, this.materials.outline]) {
      if (!materials.has(mat)) mat.dispose();
    }
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
