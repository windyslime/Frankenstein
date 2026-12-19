import * as THREE from 'three';
import type { WorkMode } from '../../types/domain';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CameraRig, type ShotDef } from './character/cameraRig';
import { bindSilhouetteMaterials } from './character/modelFace';
import { PalmOrb } from './character/palmOrb';
import { bindModelRig, BODY_ORIGINS } from './character/modelRig';
import { SilhouettePass } from './character/silhouettePass';
import { bindFingerCurl } from './character/fingerCurl';
import { ModelMotion } from './character/modelMotion';
import { MODEL_CHARACTERS, type ModelCharacterId } from './modelCharacters';
import type { CameraShotId, TransitionDir } from './silhouetteMotion';

interface CharacterView {
  center: [number, number, number];
  width: number;
  height: number;
  yaw: number;
  x: number;
  pitch?: number;
  roll?: number;
  fov?: number;
}

const VIEWS: Record<CameraShotId, CharacterView> = {
  hub: { center: [.09, 1.47, .13], width: 1.16, height: .94, yaw: 4, pitch: 4, roll: -4, x: .30 },
  presets: { center: [-.10, 1.34, .2], width: 1.55, height: 1.24, yaw: -3, pitch: -2, roll: 7, fov: 38, x: .675 },
  head: { center: [-.05, 1.61, .08], width: 1.06, height: .79, yaw: 14, x: .44 },
  eyes: { center: [-.05, 1.65, .065], width: .94, height: .67, yaw: 44, x: .44 },
  throat: { center: [.11, 1.50, .15], width: 1.32, height: 1.07, yaw: -24, x: .44 },
  chest: { center: [0, 1.45, .16], width: 1.35, height: 1.16, yaw: -14, x: .44 },
  right_arm: { center: [-.12, .89, .22], width: 2.14, height: 2.26, yaw: -8, pitch: -9, roll: 9, fov: 46, x: .43 },
  left_arm: { center: [.16, 1.25, .18], width: 1.96, height: 1.58, yaw: 24, pitch: -2, roll: -4, fov: 35, x: .43 },
  torso: { center: [0, 1.28, .06], width: 1.7, height: 1.64, yaw: -16, x: .44 },
  legs: { center: [0, 1.30, .18], width: 2.54, height: 1.32, yaw: 0, pitch: 0, fov: 28, x: .423 },
};

interface BoneMotion {
  bone: THREE.Bone;
  rest: THREE.Quaternion;
  amount: number;
  phase: number;
}

interface CharacterLayer {
  root: THREE.Group;
  bones: BoneMotion[];
  motion: ModelMotion;
  orb: PalmOrb;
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

const GLB_CACHE_MAX = 4;
const glbCache = new Map<string, ArrayBuffer>();

function getCachedGlb(url: string): ArrayBuffer | undefined {
  const hit = glbCache.get(url);
  if (!hit) return undefined;
  glbCache.delete(url);
  glbCache.set(url, hit);
  return hit.slice(0);
}

function setCachedGlb(url: string, buffer: ArrayBuffer) {
  if (glbCache.has(url)) glbCache.delete(url);
  while (glbCache.size >= GLB_CACHE_MAX) {
    const oldestKey = glbCache.keys().next().value;
    if (oldestKey === undefined) break;
    glbCache.delete(oldestKey);
  }
  glbCache.set(url, buffer.slice(0));
}

/** The supplied characters share a +X front, but have different scales and origins. */
function prepareLayer(model: THREE.Group, id: ModelCharacterId, direction: number): CharacterLayer {
  const root = new THREE.Group();
  const facing = new THREE.Group();
  facing.rotation.y = -Math.PI / 2;
  facing.add(model);
  root.add(facing);
  try {
    const importedExtras: THREE.Object3D[] = [];
    const bones: BoneMotion[] = [];
    model.traverse((object) => {
      if (object instanceof THREE.Light || object instanceof THREE.Camera) importedExtras.push(object);
      const mesh = object as THREE.Mesh;
      if (mesh.isMesh) {
        for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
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
    const rig = bindModelRig(root, model, id);
    root.traverse((node) => {
      if (node instanceof THREE.Mesh) node.castShadow = node.receiveShadow = true;
    });
    bindSilhouetteMaterials(root, id);
    return {
      root, bones, direction,
      motion: new ModelMotion(rig, bindFingerCurl(root, rig, id)),
      orb: new PalmOrb(root, rig),
      entrance: 1,
    };
  } catch (error) {
    disposeModel(root);
    throw error;
  }
}

export class ModelCharacterRenderer {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly keyLight = new THREE.DirectionalLight(0xfff6ed, 2.15);
  private readonly cameraRig = new CameraRig();
  private readonly silhouette = new SilhouettePass();
  private readonly loader = new GLTFLoader();
  private readonly layers: CharacterLayer[] = [];
  private readonly observer: ResizeObserver;
  private readonly intersectionObserver: IntersectionObserver | null = null;
  private readonly rotation = new THREE.Quaternion();
  private readonly axis = new THREE.Vector3(0, 0, 1);
  private loadController: AbortController | null = null;
  private character: ModelCharacterId | null = null;
  private shotId: CameraShotId | null = null;
  private motionKey = -1;
  private view = VIEWS.head;
  private roll = 0;
  private anchorX = this.view.x;
  private anchorY = -.04;
  private zoom = 1;
  private parallax = { x: 0, y: 0 };
  private reducedMotion = false;
  private direction = 1;
  private width = 0;
  private height = 0;
  private dpr = 0;
  private ready = false;
  private inView = true;
  private elapsed = 0;
  private lastTime = 0;
  private frame: number | null = null;
  private disposed = false;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly onReady: (ready: boolean) => void,
  ) {
    // Multisampling is applied once on the model render target.
    this.renderer = new THREE.WebGLRenderer({ canvas, alpha: true });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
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
    if (typeof IntersectionObserver !== 'undefined') {
      this.intersectionObserver = new IntersectionObserver((entries) => {
        const visible = entries.some((entry) => entry.isIntersecting);
        if (this.inView === visible) return;
        this.inView = visible;
        if (!visible && this.frame !== null) {
          cancelAnimationFrame(this.frame);
          this.frame = null;
        } else if (visible) {
          this.wake();
        }
      });
      this.intersectionObserver.observe(canvas);
    }
    canvas.addEventListener('webglcontextlost', this.onContextLost);
    canvas.addEventListener('webglcontextrestored', this.onContextRestored);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.resize();
  }

  setView(shotId: CameraShotId, direction: TransitionDir, motionKey: number) {
    this.direction = direction === 'backward' || direction === 'up' ? -1 : 1;
    if (this.shotId === shotId && this.motionKey === motionKey) return;
    const initial = this.shotId === null;
    if (this.shotId !== shotId) this.silhouette.turn(this.direction, shotId === 'hub' || shotId === 'presets' || this.shotId === 'presets');
    this.shotId = shotId;
    this.motionKey = motionKey;
    this.view = VIEWS[shotId];
    const shot: ShotDef = {
      center: this.view.center, width: this.view.width, height: this.view.height,
      yaw: this.view.yaw, pitch: this.view.pitch ?? 1, fov: this.view.fov ?? 28,
    };
    this.cameraRig.setShot(shot, { delay: .09, immediate: initial || this.reducedMotion });
    if (initial || this.reducedMotion) {
      this.anchorX = this.framingX();
      this.roll = this.view.roll ?? 0;
    }
    const active = this.layers.at(-1);
    active?.motion.play(shotId, this.reducedMotion);
    this.wake();
  }

  setMode(mode: WorkMode) {
    this.silhouette.setBlue(mode === 'shangyang', this.reducedMotion || !this.layers.length);
    this.wake();
  }

  setParallax(parallax: { x: number; y: number }) {
    this.parallax = parallax;
    this.wake();
  }

  setReducedMotion(reduced: boolean) {
    if (this.reducedMotion === reduced) return;
    this.reducedMotion = reduced;
    const active = this.layers.at(-1);
    if (reduced && this.shotId) {
      const shot: ShotDef = {
        center: this.view.center, width: this.view.width, height: this.view.height,
        yaw: this.view.yaw, pitch: this.view.pitch ?? 1, fov: this.view.fov ?? 28,
      };
      this.cameraRig.setShot(shot, { delay: 0, immediate: true });
      this.anchorX = this.framingX();
      this.roll = this.view.roll ?? 0;
      active?.motion.play(this.shotId, true);
    }
    this.wake();
  }

  private setReady(ready: boolean) {
    if (this.ready === ready) return;
    this.ready = ready;
    this.onReady(ready);
  }

  async setCharacter(id: ModelCharacterId | null) {
    if (this.character === id) return;
    this.character = id;
    this.loadController?.abort();
    if (!id) {
      this.clearLayers();
      this.setReady(false);
      this.wake();
      return;
    }
    const controller = new AbortController();
    this.loadController = controller;
    let loadedModel: THREE.Group | null = null;
    try {
      const url = MODEL_CHARACTERS[id].url;
      let buffer = getCachedGlb(url);
      if (!buffer) {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok) throw new Error(`角色模型加载失败 (${response.status})`);
        const fetched = await response.arrayBuffer();
        if (controller.signal.aborted || this.disposed) return;
        setCachedGlb(url, fetched);
        buffer = fetched;
      }
      if (controller.signal.aborted || this.disposed) return;
      const gltf = await this.loader.parseAsync(buffer, '');
      loadedModel = gltf.scene;
      // Parsing/decompressing textures can finish after another model has been requested.
      if (this.disposed || controller.signal.aborted) {
        disposeModel(loadedModel);
        return;
      }
      const modelToPrepare = loadedModel;
      loadedModel = null;
      const layer = prepareLayer(modelToPrepare, id, this.direction);
      // Keep the more visible figure when a second selection interrupts the arc.
      if (this.layers.length === 2) this.removeLayer(this.layers[this.silhouette.exchange < .5 ? 1 : 0]);
      const previous = this.layers[0];
      layer.motion.play(this.shotId ?? 'head', this.reducedMotion, previous?.motion);
      if (previous) this.silhouette.replace(this.direction);
      this.layers.push(layer);
      this.scene.add(layer.root);
      this.wake();
    } catch (error) {
      if (loadedModel) disposeModel(loadedModel);
      if (controller.signal.aborted || this.disposed) return;
      console.warn('无法显示角色模型', id, error);
      this.character = null;
      this.clearLayers();
      this.setReady(false);
    }
  }

  private framingX() {
    const tight = 1 - THREE.MathUtils.smoothstep(this.width, 625, 860);
    if (this.shotId === 'legs') {
      if (this.width <= 585) return .5;
      return this.view.x - .073 * (1 - THREE.MathUtils.smoothstep(this.width, 600, 755));
    }
    if (this.shotId === 'hub') return this.view.x - .042 * tight;
    if (this.shotId === 'presets') return this.view.x + .018 * tight;
    // Keep the face and orb in the opening between the track and the paper.
    return this.view.x - .075 * tight;
  }

  private resize() {
    const width = Math.max(1, this.canvas.clientWidth);
    const height = Math.max(1, this.canvas.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
    if (width === this.width && height === this.height && dpr === this.dpr) return;
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(width, height, false);
    this.cameraRig.resize(width / height);
    if (this.shotId === 'legs') this.anchorX = this.framingX();
    this.silhouette.resize(this.canvas.width, this.canvas.height);
    this.wake();
  }

  private wake() {
    if (this.disposed || !this.inView || this.frame !== null || document.hidden || this.renderer.getContext().isContextLost()) return;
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
    this.silhouette.update(dt, this.elapsed, this.anchorX, this.reducedMotion);
    if (this.reducedMotion) this.cameraRig.snap(() => new THREE.Vector3());
    else this.cameraRig.update(dt, () => new THREE.Vector3());
    const camera = this.cameraRig.camera;
    this.roll = THREE.MathUtils.lerp(this.roll, this.view.roll ?? 0, ease);
    camera.rotateZ(THREE.MathUtils.degToRad(this.roll));
    // Push in as the figure goes dark, then pull back with the reveal.
    const windowFit = this.width > 585 ? THREE.MathUtils.smoothstep(this.width, 585, 760) : 1;
    const verification = this.shotId === 'legs';
    this.zoom = THREE.MathUtils.lerp(this.zoom, verification ? .695 + .305 * windowFit : 1, ease);
    camera.zoom = (1 + this.silhouette.eclipse * .085) * this.zoom;
    const px = this.reducedMotion ? 0 : this.parallax.x * .45;
    const py = this.reducedMotion ? 0 : this.parallax.y * .45;
    this.anchorY = THREE.MathUtils.lerp(this.anchorY, this.width <= 585 && verification ? .19 : -.04, ease);
    camera.setViewOffset(this.width, this.height,
      (.5 - this.anchorX) * this.width - px, this.anchorY * this.height - py, this.width, this.height);
    if (this.layers.length === 2 && this.silhouette.exchange === 1) this.removeLayer(this.layers[0]);
    for (const layer of this.layers) {
      layer.entrance *= this.reducedMotion ? 0 : Math.exp(-5.5 * dt);
      layer.root.position.set(layer.direction * layer.entrance * .12, Math.sin(this.elapsed * 1.3) * .006, 0);
      layer.root.rotation.set(0, -layer.direction * layer.entrance * .16 + Math.sin(this.elapsed * .7) * .012, Math.sin(this.elapsed * .9) * .003);
      layer.root.scale.y = 1 + Math.sin(this.elapsed * 1.6) * .002;
      layer.motion.update(this.reducedMotion ? 0 : dt, this.reducedMotion ? null : this.elapsed);
      layer.orb.update(this.shotId ?? 'head', dt, this.reducedMotion ? null : this.elapsed);
      for (const motion of layer.bones) {
        this.rotation.setFromAxisAngle(this.axis, Math.sin(this.elapsed * 1.5 + motion.phase) * motion.amount);
        motion.bone.quaternion.copy(motion.rest).multiply(this.rotation);
      }
    }
    this.drawLayers(camera);
    if (this.layers.length) this.setReady(true);
    if (!this.reducedMotion && this.inView && this.layers.length && !document.hidden) this.frame = requestAnimationFrame(this.render);
  };

  private drawLayers(camera: THREE.Camera) {
    const [outgoing, incoming] = this.layers;
    if (!outgoing) {
      this.renderer.render(this.scene, camera);
      return;
    }
    if (!incoming) {
      this.silhouette.draw(this.renderer, this.scene, camera, outgoing.orb.mesh, outgoing.motion.verificationTime);
      return;
    }
    // Each figure needs independent depth while the arc crosses both poses.
    try {
      incoming.root.visible = false;
      this.silhouette.draw(this.renderer, this.scene, camera, outgoing.orb.mesh, outgoing.motion.verificationTime);
      outgoing.root.visible = false;
      incoming.root.visible = true;
      this.silhouette.draw(this.renderer, this.scene, camera, incoming.orb.mesh, incoming.motion.verificationTime, true);
    } finally {
      outgoing.root.visible = incoming.root.visible = true;
    }
  }

  private removeLayer(layer: CharacterLayer) {
    layer.root.removeFromParent();
    disposeModel(layer.root);
    this.layers.splice(this.layers.indexOf(layer), 1);
  }

  private clearLayers() {
    this.silhouette.reset();
    for (const layer of [...this.layers]) this.removeLayer(layer);
  }

  private readonly onContextLost = (event: Event) => {
    event.preventDefault();
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
    this.setReady(false);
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
    this.intersectionObserver?.disconnect();
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.canvas.removeEventListener('webglcontextrestored', this.onContextRestored);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.clearLayers();
    this.silhouette.dispose();
    this.keyLight.dispose();
    this.renderer.dispose();
    this.renderer.forceContextLoss();
  }
}
