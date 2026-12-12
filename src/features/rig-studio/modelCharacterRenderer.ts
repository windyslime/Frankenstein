import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CameraRig, type ShotDef } from './character/cameraRig';
import { bindFace, type Blink } from './character/modelFace';
import { bindModelRig, BODY_ORIGINS } from './character/modelRig';
import { ModelMotion } from './character/modelMotion';
import { MODEL_CHARACTERS, type ModelCharacterId } from './modelCharacters';
import type { CameraShotId, TransitionDir } from './silhouetteMotion';

interface CharacterView {
  center: [number, number, number];
  width: number;
  height: number;
  yaw: number;
  x: number;
}

const VIEWS: Record<CameraShotId, CharacterView> = {
  hub: { center: [0, .96, 0], width: 1.6, height: 2.25, yaw: -8, x: .29 },
  presets: { center: [-.12, .96, .12], width: 1.9, height: 2.26, yaw: 18, x: .74 },
  head: { center: [-.05, 1.61, .08], width: 1.06, height: .79, yaw: 14, x: .44 },
  eyes: { center: [-.05, 1.65, .065], width: .94, height: .67, yaw: 44, x: .44 },
  throat: { center: [.06, 1.61, .10], width: 1.08, height: .82, yaw: -31, x: .44 },
  chest: { center: [0, 1.45, .16], width: 1.35, height: 1.16, yaw: -14, x: .44 },
  right_arm: { center: [-.23, 1.14, .2], width: 2.32, height: 2.1, yaw: 15, x: .44 },
  left_arm: { center: [.23, 1.14, .2], width: 2.32, height: 2.1, yaw: -15, x: .44 },
  torso: { center: [0, 1.28, .06], width: 1.7, height: 1.64, yaw: -16, x: .44 },
  legs: { center: [0, .95, .06], width: 1.8, height: 2.36, yaw: -65, x: .44 },
};

interface BoneMotion {
  bone: THREE.Bone;
  rest: THREE.Quaternion;
  amount: number;
  phase: number;
}

interface CharacterLayer {
  root: THREE.Group;
  materials: { material: THREE.Material; opacity: number; transparent: boolean }[];
  bones: BoneMotion[];
  motion: ModelMotion;
  blink: Blink;
  opacity: number;
  target: number;
  entrance: number;
  direction: number;
}

function disposeModel(model: THREE.Object3D) {
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  model.traverse((object) => {
    const mesh = object as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry.dispose();
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      materials.add(material);
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture) textures.add(value);
      }
    }
    if ((mesh as THREE.SkinnedMesh).isSkinnedMesh) (mesh as THREE.SkinnedMesh).skeleton.dispose();
  });
  materials.forEach((material) => material.dispose());
  textures.forEach((texture) => {
    texture.dispose();
    const bitmap = texture.source.data;
    if (typeof ImageBitmap !== 'undefined' && bitmap instanceof ImageBitmap) bitmap.close();
  });
}

/** The supplied characters share a +X front, but have different scales and origins. */
function prepareLayer(model: THREE.Group, id: ModelCharacterId, direction: number): CharacterLayer {
  const facing = new THREE.Group();
  facing.rotation.y = -Math.PI / 2;
  facing.add(model);
  const importedExtras: THREE.Object3D[] = [];
  const materials = new Set<THREE.Material>();
  const bones: BoneMotion[] = [];
  model.traverse((object) => {
    if (object instanceof THREE.Light || object instanceof THREE.Camera) importedExtras.push(object);
    const mesh = object as THREE.Mesh;
    if (mesh.isMesh) {
      for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
        materials.add(material);
        if (material instanceof THREE.MeshStandardMaterial) {
          // Some exports put the entire painted atlas in emission over a black
          // base. Reuse the texture (including its UV channel) as lit albedo.
          if (!material.map && material.color.getHex() === 0 && material.emissive.getHex() !== 0) {
            material.map = material.emissiveMap;
            material.color.copy(material.emissive);
            material.emissiveMap = null;
            material.emissive.set(0);
            material.vertexColors = false;
          }
          material.roughness = .78;
          material.metalness = 0;
        }
      }
    }
    if (object instanceof THREE.Bone) {
      const secondary = /Hair_|Skirt_|Ribbon|WhaleTail/i.test(object.name);
      if (secondary) bones.push({
        bone: object,
        rest: object.quaternion.clone(),
        amount: .012,
        phase: bones.length * .48,
      });
    }
  });
  importedExtras.forEach((object) => object.removeFromParent());
  facing.updateMatrixWorld(true);
  const bounds = new THREE.Box3().setFromObject(facing);
  const center = bounds.getCenter(new THREE.Vector3());
  const height = bounds.max.y - bounds.min.y;
  if (!Number.isFinite(height) || height < .0001) throw new Error('角色模型没有有效尺寸');
  const scale = 1.9 / height;
  facing.scale.setScalar(scale);
  const [x, z] = BODY_ORIGINS[id];
  facing.position.set(-center.x * scale - x, -bounds.min.y * scale, -center.z * scale - z);
  const root = new THREE.Group();
  root.add(facing);
  const rig = bindModelRig(root, model, id);
  root.traverse((node) => {
    if (node instanceof THREE.Mesh) node.castShadow = node.receiveShadow = true;
  });
  return {
    root, bones, direction,
    materials: [...materials].map((material) => ({ material, opacity: material.opacity, transparent: material.transparent })),
    motion: new ModelMotion(rig),
    blink: bindFace(root, id),
    opacity: 0,
    target: 1,
    entrance: 1,
  };
}

export class ModelCharacterRenderer {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly keyLight = new THREE.DirectionalLight(0xfff6ed, 2.15);
  private readonly cameraRig = new CameraRig();
  private readonly loader = new GLTFLoader();
  private readonly layers: CharacterLayer[] = [];
  private readonly observer: ResizeObserver;
  private readonly rotation = new THREE.Quaternion();
  private readonly axis = new THREE.Vector3(0, 0, 1);
  private loadController: AbortController | null = null;
  private character: ModelCharacterId | null = null;
  private shotId: CameraShotId | null = null;
  private motionKey = -1;
  private view = VIEWS.head;
  private anchorX = this.view.x;
  private parallax = { x: 0, y: 0 };
  private reducedMotion = false;
  private direction = 1;
  private width = 1;
  private height = 1;
  private elapsed = 0;
  private lastTime = 0;
  private frame: number | null = null;
  private disposed = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly onReady: (ready: boolean) => void,
  ) {
    this.renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.cameraRig.smoothTime = .24;
    this.scene.add(new THREE.HemisphereLight(0xfffcff, 0xffddcd, 1.55));
    const key = this.keyLight;
    key.position.set(-4, 6, 5);
    key.target.position.y = 1;
    key.castShadow = true;
    // Cover the full 1.9 m figure, including the outstretched fingers.
    key.shadow.camera = new THREE.OrthographicCamera(-1.2, 1.2, 1.2, -1.2, 5, 11);
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.intensity = .38;
    key.shadow.radius = 3;
    key.shadow.normalBias = .003;
    key.shadow.bias = -.00035;
    const fill = new THREE.DirectionalLight(0xfff6f4, .62);
    fill.position.set(3, -1, 5);
    const rim = new THREE.DirectionalLight(0xd6e7ff, 2.15);
    rim.position.set(3, 3, -4);
    this.scene.add(key, key.target, fill, rim);
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.resize();
  }

  setView(shotId: CameraShotId, direction: TransitionDir, motionKey: number) {
    this.direction = direction === 'backward' || direction === 'up' ? -1 : 1;
    if (this.shotId === shotId && this.motionKey === motionKey) return;
    const initial = this.shotId === null;
    this.shotId = shotId;
    this.motionKey = motionKey;
    this.view = VIEWS[shotId];
    const shot: ShotDef = {
      center: this.view.center, width: this.view.width, height: this.view.height,
      yaw: this.view.yaw, pitch: 1, fov: 28,
    };
    this.cameraRig.setShot(shot, { delay: .09, immediate: initial || this.reducedMotion });
    if (initial || this.reducedMotion) this.anchorX = this.framingX();
    const active = this.layers.at(-1);
    active?.motion.play(shotId, this.reducedMotion);
    this.wake();
  }

  setParallax(parallax: { x: number; y: number }) {
    this.parallax = parallax;
    this.wake();
  }

  setReducedMotion(reduced: boolean) {
    if (this.reducedMotion === reduced) return;
    this.reducedMotion = reduced;
    this.shotId = null;
    this.wake();
  }

  async setCharacter(id: ModelCharacterId | null) {
    if (this.character === id) return;
    this.character = id;
    this.loadController?.abort();
    if (!id) {
      this.clearLayers();
      this.onReady(false);
      this.wake();
      return;
    }
    const controller = new AbortController();
    this.loadController = controller;
    let loadedModel: THREE.Group | null = null;
    try {
      const response = await fetch(MODEL_CHARACTERS[id].url, { signal: controller.signal });
      if (!response.ok) throw new Error(`角色模型加载失败 (${response.status})`);
      const buffer = await response.arrayBuffer();
      if (controller.signal.aborted) return;
      const gltf = await this.loader.parseAsync(buffer, '');
      loadedModel = gltf.scene;
      // Parsing/decompressing textures can finish after another model has been requested.
      if (this.disposed || controller.signal.aborted) {
        disposeModel(loadedModel);
        return;
      }
      const layer = prepareLayer(loadedModel, id, this.direction);
      layer.motion.play(this.shotId ?? 'head', this.reducedMotion, this.layers.at(-1)?.motion);
      if (!this.layers.length) layer.opacity = 1;
      // Retain one outgoing character during the dissolve, including interrupted switches.
      while (this.layers.length > 1) this.removeLayer(this.layers[0]);
      this.layers.forEach((previous) => { previous.target = 0; });
      this.layers.push(layer);
      this.scene.add(layer.root);
      this.wake();
    } catch (error) {
      if (loadedModel) disposeModel(loadedModel);
      if (controller.signal.aborted || this.disposed) return;
      console.warn('无法显示角色模型', id, error);
      this.clearLayers();
      this.onReady(false);
    }
  }

  private framingX() {
    if (this.shotId === 'hub' || this.shotId === 'presets') return this.view.x;
    // At the desktop minimum width, the detail column hits its 280px minimum.
    return this.view.x - .03 * (1 - THREE.MathUtils.smoothstep(this.width, 680, 850));
  }

  private resize() {
    this.width = Math.max(1, this.canvas.clientWidth);
    this.height = Math.max(1, this.canvas.clientHeight);
    this.renderer.setSize(this.width, this.height, false);
    this.cameraRig.resize(this.width / this.height);
    this.wake();
  }

  private wake() {
    if (this.disposed || this.frame !== null || document.hidden || this.renderer.getContext().isContextLost()) return;
    this.lastTime = performance.now();
    this.frame = requestAnimationFrame(this.render);
  }

  private readonly render = (now: number) => {
    this.frame = null;
    if (this.disposed) return;
    const dt = Math.min(.05, Math.max(0, (now - this.lastTime) / 1000));
    this.lastTime = now;
    if (!this.reducedMotion) this.elapsed += dt;
    const ease = this.reducedMotion ? 1 : 1 - Math.exp(-9 * dt);
    this.anchorX = THREE.MathUtils.lerp(this.anchorX, this.framingX(), ease);
    if (this.reducedMotion) this.cameraRig.snap(() => new THREE.Vector3());
    else this.cameraRig.update(dt, () => new THREE.Vector3());
    const camera = this.cameraRig.camera;
    const px = this.reducedMotion ? 0 : this.parallax.x * .45;
    const py = this.reducedMotion ? 0 : this.parallax.y * .45;
    camera.setViewOffset(this.width, this.height,
      (.5 - this.anchorX) * this.width - px, -.04 * this.height - py, this.width, this.height);
    for (const layer of [...this.layers]) {
      layer.opacity = THREE.MathUtils.lerp(layer.opacity, layer.target, ease);
      layer.entrance *= this.reducedMotion ? 0 : Math.exp(-5.5 * dt);
      layer.root.position.set(layer.direction * layer.entrance * .12, Math.sin(this.elapsed * 1.3) * .006, 0);
      layer.root.rotation.set(0, -layer.direction * layer.entrance * .16 + Math.sin(this.elapsed * .7) * .012, Math.sin(this.elapsed * .9) * .003);
      layer.root.scale.y = 1 + Math.sin(this.elapsed * 1.6) * .002;
      layer.motion.update(this.reducedMotion ? 0 : dt, this.reducedMotion ? null : this.elapsed);
      layer.blink.update(dt, this.reducedMotion);
      for (const motion of layer.bones) {
        this.rotation.setFromAxisAngle(this.axis, Math.sin(this.elapsed * 1.5 + motion.phase) * motion.amount);
        motion.bone.quaternion.copy(motion.rest).multiply(this.rotation);
      }
      for (const { material, opacity, transparent } of layer.materials) {
        const fading = layer.opacity < .995;
        const nextTransparent = transparent || fading;
        if (material.transparent !== nextTransparent) {
          material.transparent = nextTransparent;
          material.needsUpdate = true;
        }
        material.opacity = opacity * (fading ? layer.opacity : 1);
      }
      if (layer.target === 0 && layer.opacity < .01) this.removeLayer(layer);
    }
    this.drawLayers(camera);
    if (this.layers.some((layer) => layer.target === 1)) this.onReady(true);
    if (!this.reducedMotion && this.layers.length && !document.hidden) this.frame = requestAnimationFrame(this.render);
  };

  private drawLayers(camera: THREE.Camera) {
    const [outgoing, incoming] = this.layers;
    if (!incoming) {
      this.renderer.render(this.scene, camera);
      return;
    }
    // Each character needs its own depth pass. Otherwise even a nearly
    // transparent outgoing face can punch holes through the incoming one.
    try {
      incoming.root.visible = false;
      this.renderer.render(this.scene, camera);
      outgoing.root.visible = false;
      incoming.root.visible = true;
      this.renderer.autoClear = false;
      this.renderer.clearDepth();
      this.renderer.render(this.scene, camera);
    } finally {
      this.renderer.autoClear = true;
      outgoing.root.visible = incoming.root.visible = true;
    }
  }

  private removeLayer(layer: CharacterLayer) {
    layer.root.removeFromParent();
    disposeModel(layer.root);
    this.layers.splice(this.layers.indexOf(layer), 1);
  }

  private clearLayers() {
    for (const layer of [...this.layers]) this.removeLayer(layer);
  }

  private readonly onContextLost = (event: Event) => {
    event.preventDefault();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.onReady(false);
  };

  private readonly onContextRestored = () => this.wake();

  private readonly onVisibilityChange = () => {
    if (document.hidden && this.frame !== null) {
      cancelAnimationFrame(this.frame);
      this.frame = null;
    } else this.wake();
  };

  dispose() {
    this.disposed = true;
    this.loadController?.abort();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.observer.disconnect();
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.clearLayers();
    this.keyLight.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
