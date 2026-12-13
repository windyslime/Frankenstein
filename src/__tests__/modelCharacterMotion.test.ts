import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { ModelCharacterRenderer } from '../features/rig-studio/modelCharacterRenderer';
import { MODEL_CHARACTERS, type ModelCharacterId } from '../features/rig-studio/modelCharacters';
import type { CameraShotId } from '../features/rig-studio/silhouetteMotion';

// Run the real loader, view changes and CPU skinning. Only the GPU, clock and network are absent.
let scene: THREE.Scene;
let camera: THREE.PerspectiveCamera;
let composite: THREE.ShaderMaterial | undefined;
vi.mock('three', async (importOriginal) => ({
  ...await importOriginal<typeof THREE>(),
  WebGLRenderer: class {
    shadowMap = { enabled: false };
    setClearColor() {}
    clearDepth() {}
    setPixelRatio() {}
    setRenderTarget() {}
    setSize() {}
    getContext() { return { isContextLost: () => false }; }
    render(world: THREE.Scene, view: THREE.Camera) {
      if (!(view instanceof THREE.PerspectiveCamera)) {
        composite = (world.children[0] as THREE.Mesh).material as THREE.ShaderMaterial;
        return;
      }
      scene = world;
      camera = view;
      scene.updateMatrixWorld(true);
      camera.updateMatrixWorld(true);
    }
    dispose() {}
    forceContextLoss() {}
  },
}));

let renderer: ModelCharacterRenderer;
afterEach(() => {
  renderer?.dispose();
  composite = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function stage(id: ModelCharacterId, width = 1100) {
  const canvas = document.createElement('canvas');
  Object.defineProperties(canvas, { clientWidth: { value: width }, clientHeight: { value: 760 } });
  let frame: FrameRequestCallback;
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frame = fn; return 1; });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  // Keep the real material assignments and UV channels, stub only image decoding.
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:texture'; }
    static revokeObjectURL() {}
  });
  vi.stubGlobal('createImageBitmap', async () => ({ width: 1, height: 1 }));
  vi.stubGlobal('fetch', async (url: string) => {
    if (url === 'blob:texture') return { blob: async () => new Blob() };
    const file = join(process.cwd(), decodeURIComponent(url).split('?')[0]);
    const bytes = new Uint8Array(readFileSync(file));
    return { ok: true, arrayBuffer: async () => bytes.buffer };
  });
  renderer = new ModelCharacterRenderer(canvas, () => {});
  renderer.setView('hub', 'forward', 0);
  await renderer.setCharacter(id);
  let key = 0;
  function advance(steps: number) {
    for (let i = 0; i < steps; i++) frame(now += 25);
  }
  advance(80);
  const meshes: THREE.Mesh[] = [];
  scene.traverse((node) => { if (node instanceof THREE.Mesh) meshes.push(node); });
  expect(meshes.length, MODEL_CHARACTERS[id].url).toBeGreaterThan(0);
  const mesh = meshes.sort((a, b) => b.geometry.attributes.position.count - a.geometry.attributes.position.count)[0];
  // Select the same surface point in bind space even when the hub hand is raised.
  const rest = scene.children.at(-1)!.matrixWorld.clone().invert().multiply(mesh.matrixWorld);
  function track(x: number, y: number, z: number) {
    const target = new THREE.Vector3(x, y, z);
    let index = 0;
    let distance = Infinity;
    const point = new THREE.Vector3();
    for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
      point.fromBufferAttribute(mesh.geometry.attributes.position, i).applyMatrix4(rest);
      const d = point.distanceTo(target);
      if (d < distance) { distance = d; index = i; }
    }
    expect(distance).toBeLessThan(.07);
    return () => mesh.getVertexPosition(index, new THREE.Vector3()).applyMatrix4(mesh.matrixWorld);
  }
  return {
    track, advance, meshes,
    view(shot: CameraShotId, steps = 80) {
      renderer.setView(shot, 'forward', ++key);
      advance(steps);
    },
    project: (point: THREE.Vector3) => point.project(camera),
  };
}

// Independent samples on the palms, measured in the normalized standing pose.
const palms: Record<ModelCharacterId, [number, number, number]> = {
  claude: [.4, 1.02, .07], deepseek: [.425, 1.02, .025], gpt: [.39, 1, .02],
  gemini: [.44, 1.03, .06], glm: [.395, 1.02, .025], grok: [.42, 1.02, .13],
  qwen: [.43, 1.06, .09], kimi: [.406, 1.03, .055], minimax: [.39, .985, .04], doubao: [.37, .92, .055],
};

it.each(Object.keys(palms) as ModelCharacterId[])('extends the selected hand on %s', async (id) => {
  const { track, view } = await stage(id);
  const [x, y, z] = palms[id];
  const right = track(-x, y, z);
  const left = track(x, y, z);
  view('presets');
  expect(right().z).toBeGreaterThan(.3);
  view('right_arm');
  expect(right().y - left().y).toBeGreaterThan(.25);
  view('left_arm');
  expect(left().y - right().y).toBeGreaterThan(.25);
});

it.each(['deepseek', 'claude', 'gpt', 'minimax'] as const)('preserves the original material channels for silhouette masks on %s', async (id) => {
  const { meshes: all } = await stage(id);
  const meshes = all.filter((mesh) => mesh instanceof THREE.SkinnedMesh);
  expect(scene.children.some((node) => node instanceof THREE.DirectionalLight && node.castShadow)).toBe(true);
  expect(meshes.every((mesh) => mesh.castShadow && mesh.receiveShadow)).toBe(true);
  const materials = meshes.flatMap((mesh) => mesh.material) as THREE.MeshStandardMaterial[];
  expect(materials[0].map).toBeInstanceOf(THREE.Texture);
  for (const material of materials) {
    expect(material.emissiveMap).toBeNull();
    expect(material.color.r).toBeGreaterThan(0);
  }
  if (id === 'deepseek') expect(materials.find((m) => m.name === 'Toon face 4')?.map?.channel).toBe(1);
});

it('uses a blank face without eyelid or eye highlights in the silhouette', async () => {
  const { meshes } = await stage('minimax');
  const material = meshes[0].material as THREE.MeshStandardMaterial;
  const shader = { ...THREE.ShaderLib.standard, uniforms: {} } as THREE.WebGLProgramParametersWithUniforms;
  material.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  expect(shader.uniforms.chin).toBeDefined();
  expect(shader.vertexShader).toContain('vRest = (restToStage');
  expect(shader.fragmentShader).toContain('float face = faceMask()');
  expect(shader.fragmentShader).toMatch(/outgoingLight = vec3\(value, max\(face,/);
  expect(shader.uniforms.blink).toBeUndefined();
  expect(shader.fragmentShader).not.toMatch(/eyelids|glint/);
});

it.each(['deepseek', 'claude', 'doubao'] as const)('floats the sphere over the active palm on %s', async (id) => {
  const { track, view, project, advance } = await stage(id);
  const [x, y, z] = palms[id];
  const left = track(x, y, z);
  const right = track(-x, y, z);
  const orb = scene.getObjectByName('palm-orb')!;
  expect(orb?.visible).toBe(true);
  const position = () => orb.getWorldPosition(new THREE.Vector3());
  for (const shot of ['hub', 'presets', 'right_arm', 'left_arm'] as const) {
    view(shot);
    const palm = (shot === 'hub' || shot === 'left_arm') ? left : right;
    const p = position();
    expect(p.y).toBeGreaterThan(palm().y);
    expect(p.distanceTo(palm())).toBeLessThan(.26);
    expect(Math.abs(project(p.clone()).x)).toBeLessThan(.84);
    advance(20);
    expect(p.distanceTo(position())).toBeGreaterThan(.0001);
  }
  renderer.setReducedMotion(true);
  view('head', 1);
  expect(orb.visible).toBe(false);
  view('hub', 1);
  expect(orb.visible).toBe(true);
  const still = position();
  advance(20);
  expect(still.distanceTo(position())).toBeLessThan(1e-6);
});

it('opens the lens from the last projected sphere position, keeping it fixed during the pan', async () => {
  const { view, advance } = await stage('claude');
  const origin = composite!.uniforms.orb.value.clone() as THREE.Vector3;
  expect(origin.z).toBeGreaterThan(.05);
  view('presets', 1);
  const pulse = composite!.uniforms.pulse.value as THREE.Vector3;
  expect([pulse.x, pulse.y]).toEqual([origin.x, origin.y]);
  expect(pulse.z).toBeLessThan(.1);
  advance(9);
  expect([pulse.x, pulse.y]).toEqual([origin.x, origin.y]);
  expect(pulse.z).toBeGreaterThan(.3);
  renderer.setReducedMotion(true);
  view('hub', 1);
  expect(pulse.z).toBe(1);
});

it('frames the two reaching poses from opposite low angles with a wider lens', async () => {
  const { view } = await stage('claude');
  view('right_arm');
  const right = camera.position.clone();
  const tilt = camera.quaternion.z;
  expect(camera.fov).toBeGreaterThan(38);
  expect(right.y).toBeLessThan(.95);
  view('left_arm');
  expect(right.x * camera.position.x).toBeLessThan(0);
  expect(tilt * camera.quaternion.z).toBeLessThan(-.001);
});

it('darkens to a rim-lit silhouette during a turn and settles back into gold', async () => {
  const { view, advance } = await stage('claude');
  const exposure = () => composite?.uniforms.eclipse.value as number;
  expect(exposure()).toBe(0);
  view('head', 10);
  expect(exposure()).toBeGreaterThan(.85);
  const midway = exposure();
  view('hub', 1);
  expect(Math.abs(exposure() - midway)).toBeLessThan(.1);
  advance(45);
  expect(exposure()).toBe(0);
  renderer.setReducedMotion(true);
  view('head', 1);
  expect(exposure()).toBe(0);
});

it('sweeps across new characters even in the same shot, but skips the sweep on pose changes', async () => {
  const { advance, view } = await stage('claude');
  const sweep = () => composite?.uniforms.exchange.value as number;
  view('head', 10);
  expect(sweep()).toBe(1);
  await renderer.setCharacter('qwen');
  advance(2);
  const start = sweep();
  expect(start).toBeLessThan(.2);
  advance(11);
  expect(sweep()).toBeGreaterThan(start);
  expect(sweep()).toBeLessThan(.8);
  await renderer.setCharacter('deepseek');
  advance(1);
  expect(sweep()).toBeLessThan(.2);
  advance(40);
  expect(sweep()).toBe(1);
  expect(scene.children.filter((node) => node instanceof THREE.Group)).toHaveLength(1);
  renderer.setReducedMotion(true);
  await renderer.setCharacter('gpt');
  advance(1);
  expect(sweep()).toBe(1);
  expect(scene.children.filter((node) => node instanceof THREE.Group)).toHaveLength(1);
});

it('turns the shoulders into the reach, then eases back as the wrist extends', async () => {
  const { view, track, advance } = await stage('claude');
  const right = track(-.4, 1.02, .07);
  const spine = scene.getObjectByName('spine')!;
  const rest = spine.quaternion.clone();
  view('right_arm', 10);
  const turn = spine.quaternion.angleTo(rest);
  const halfway = right().z;
  advance(35);
  expect(turn).toBeGreaterThan(spine.quaternion.angleTo(rest) + .05);
  expect(right().z).toBeGreaterThan(halfway + .05);
});

it('resets an interrupted replacement when the stage becomes empty', async () => {
  const { advance } = await stage('claude');
  await renderer.setCharacter('gpt');
  advance(5);
  await renderer.setCharacter(null);
  await renderer.setCharacter('kimi');
  advance(1);
  expect(composite?.uniforms.exchange.value).toBe(1);
});

it('keeps the skin surface continuous at the inner corner of Gemini’s left eye', async () => {
  const { meshes } = await stage('gemini');
  const root = scene.children.at(-1)!;
  const origin = root.localToWorld(new THREE.Vector3(.038, 1.651, .25));
  const ray = new THREE.Raycaster(origin, new THREE.Vector3(0, 0, -1).transformDirection(root.matrixWorld));
  const hit = ray.intersectObject(meshes[0])[0];
  expect(root.worldToLocal(hit.point).z).toBeGreaterThan(.078);
});

it.each(Object.keys(palms) as ModelCharacterId[])('lets the wrist drift gently relative to the body on %s', async (id) => {
  const { track, view, advance } = await stage(id);
  const [x, y, z] = palms[id];
  const hand = track(-x, y, z);
  const root = scene.children.at(-1)!;
  function travel() {
    const bounds = new THREE.Box3();
    for (let i = 0; i < 50; i++) {
      advance(4);
      bounds.expandByPoint(root.worldToLocal(hand()));
    }
    return bounds.getSize(new THREE.Vector3()).length();
  }
  view('right_arm');
  const reach = travel();
  expect(reach).toBeGreaterThan(.006);
  expect(reach).toBeLessThan(.04);
  view('head');
  expect(travel()).toBeLessThan(reach * .4);
  renderer.setReducedMotion(true);
  view('right_arm', 1);
  expect(travel()).toBeLessThan(1e-6);
});

it('frames the face more closely for the decision and profile shots than the verification scene', async () => {
  const { view, project } = await stage('claude');
  const faceHeight = () => project(new THREE.Vector3(0, 1.85, 0)).y - project(new THREE.Vector3(0, 1.6, 0)).y;
  view('legs');
  const verification = faceHeight();
  view('head');
  expect(faceHeight()).toBeGreaterThan(verification * 1.6);
  view('eyes');
  expect(faceHeight()).toBeGreaterThan(verification * 1.9);
  expect(camera.position.x).toBeGreaterThan(.6);
});

it('reverses an unfinished reach from the visible pose and snaps when motion is reduced', async () => {
  const { track, view, advance } = await stage('qwen');
  const right = track(-.43, 1.06, .09);
  const left = track(.43, 1.06, .09);
  const rest = right();
  view('right_arm', 12);
  const midway = right();
  expect(midway.distanceTo(rest)).toBeGreaterThan(.1);
  view('left_arm', 1);
  expect(right().distanceTo(midway)).toBeLessThan(.025);
  advance(40);
  expect(left().y).toBeGreaterThan(1.4);
  renderer.setReducedMotion(true);
  view('right_arm', 1);
  expect(right().y).toBeGreaterThan(1.4);
  expect(left().y).toBeLessThan(1.2);
});

it('crosses the hands for review and keeps the feet planted for testing', async () => {
  const { track, view } = await stage('doubao');
  const right = track(-.37, .92, .055);
  const left = track(.37, .92, .055);
  const foot = track(-.16, .17, 0);
  view('chest');
  expect(Math.min(right().y, left().y)).toBeGreaterThan(1.3);
  view('torso');
  expect(right().x).toBeGreaterThan(left().x);
  view('legs');
  expect(Math.abs(foot().z)).toBeLessThan(.07);
  view('hub');
  expect(foot().z).toBeLessThan(.07);
});

it('keeps a raised hand when switching from the native skeleton to a runtime rig', async () => {
  const { view, advance } = await stage('deepseek');
  view('right_arm');
  await renderer.setCharacter('claude');
  advance(3);
  const incoming: THREE.SkinnedMesh[] = [];
  scene.children.at(-1)!.traverse((node) => {
    if (node instanceof THREE.SkinnedMesh) incoming.push(node);
  });
  const body = incoming[0];
  const point = new THREE.Vector3();
  const palm = new THREE.Vector3(-.4, 1.02, .07);
  const heights: number[] = [];
  for (let i = 0; i < body.geometry.attributes.position.count; i++) {
    point.fromBufferAttribute(body.geometry.attributes.position, i).applyMatrix4(body.bindMatrix);
    if (point.distanceTo(palm) < .05) {
      heights.push(body.getVertexPosition(i, point).applyMatrix4(body.matrixWorld).y);
    }
  }
  expect(heights.length).toBeGreaterThan(0);
  expect(Math.min(...heights)).toBeGreaterThan(1.3);
});

it('reveals the code sphere between the opening hands and keeps the rain moving after they settle', async () => {
  const { view, advance } = await stage('kimi');
  view('legs', 18);
  const sphere = composite!.uniforms.codeSphere.value as THREE.Vector4;
  expect(sphere.z).toBe(0);
  advance(8);
  const opening = sphere.z;
  expect(opening).toBeGreaterThan(0);
  advance(40);
  expect(sphere.z).toBeGreaterThan(opening);
  expect(sphere.z).toBeGreaterThan(.08);
  const flow = sphere.w;
  advance(40);
  expect(sphere.w - flow).toBeCloseTo(1);
  renderer.setReducedMotion(true);
  view('legs', 1);
  const paused = sphere.clone();
  advance(40);
  expect(sphere.toArray()).toEqual(paused.toArray());
  view('torso', 1);
  expect(sphere.z).toBe(0);
});

it.each(Object.keys(palms) as ModelCharacterId[])('gathers, opens and holds both palms around the code sphere on %s', async id => {
  const { view, track, advance, project, meshes } = await stage(id);
  const [x, y, z] = palms[id];
  const left = track(x, y, z);
  const right = track(-x, y, z);
  view('legs', 19);
  const body = meshes[0] as THREE.SkinnedMesh;
  const shape = body.morphTargetDictionary!.fingerCurl;
  const curl = () => body.morphTargetInfluences![shape];
  const offsets = body.geometry.morphAttributes.position![shape];
  const tip = new THREE.Vector3();
  const delta = new THREE.Vector3();
  const bindToStage = scene.children.at(-1)!.matrixWorld.clone().invert().multiply(body.matrixWorld);
  const toStage = new THREE.Matrix3().setFromMatrix4(bindToStage);
  let closest = Infinity;
  let moved = 0;
  for (let i = 0; i < offsets.count; i++) {
    delta.fromBufferAttribute(offsets, i).applyMatrix3(toStage);
    if (delta.length() < .01) continue;
    moved++;
    const rest = tip.fromBufferAttribute(body.geometry.attributes.position, i).applyMatrix4(bindToStage).x;
    const gatheredX = body.getVertexPosition(i, tip).applyMatrix4(body.matrixWorld).x;
    closest = Math.min(closest, gatheredX * Math.sign(rest));
  }
  expect(closest).toBeGreaterThan(.002);
  expect(moved).toBeGreaterThan(12);
  const gathered = left().distanceTo(right());
  expect(gathered).toBeLessThan(.34);
  const initialCurl = curl();
  advance(13);
  expect(curl()).toBeLessThan(initialCurl - .2);
  advance(23);
  expect(curl()).toBeGreaterThan(.8);
  expect(left().x - right().x).toBeGreaterThan(gathered + .32);
  for (const hand of [left(), right()]) {
    expect(hand.y).toBeGreaterThan(1.4);
    expect(hand.z).toBeGreaterThan(.22);
    const screenX = (project(hand).x + 1) / 2;
    expect(screenX).toBeGreaterThan(.23);
    expect(screenX).toBeLessThan(.62);
  }
  expect(Math.abs(camera.position.x)).toBeLessThan(.03);
  const sphere = composite!.uniforms.codeSphere.value as THREE.Vector4;
  expect(sphere.z).toBeGreaterThan(.045);
  const radiusX = sphere.z * 760 / 1100;
  expect(sphere.x - radiusX).toBeGreaterThan((project(right()).x + 1) / 2);
  expect(sphere.x + radiusX).toBeLessThan((project(left()).x + 1) / 2);
  advance(150);
  expect(left().x - right().x).toBeGreaterThan(gathered + .32);
  view('head', 20);
  expect(composite!.uniforms.codeSphere.value.z).toBe(0);
});

it('switches the palette on the same character and snaps to the open pose with reduced motion', async () => {
  const { view, track, advance } = await stage('claude');
  const hand = track(.4, 1.02, .07);
  const root = scene.children.at(-1);
  renderer.setMode('shangyang');
  advance(16);
  expect(composite!.uniforms.blue.value).toBe(1);
  expect(scene.children.at(-1)).toBe(root);
  renderer.setReducedMotion(true);
  view('legs', 1);
  expect(composite!.uniforms.codeSphere.value.z).toBeGreaterThan(.045);
  const still = hand();
  expect(still.x).toBeGreaterThan(.25);
  renderer.setMode('frankenstein');
  advance(1);
  expect(composite!.uniforms.blue.value).toBe(0);
  expect(hand().distanceTo(still)).toBeLessThan(1e-6);
});

it.each([590, 615, 740])('frames the fingers between the rail and the details at %i px', async width => {
  const { view, project, meshes } = await stage('deepseek', width);
  view('legs');
  const body = meshes[0] as THREE.SkinnedMesh;
  const offsets = body.geometry.morphAttributes.position![body.morphTargetDictionary!.fingerCurl];
  const point = new THREE.Vector3();
  const visible = new THREE.Box3();
  for (let i = 0; i < offsets.count; i++) {
    if (point.fromBufferAttribute(offsets, i).lengthSq() === 0) continue;
    visible.expandByPoint(project(body.getVertexPosition(i, point).applyMatrix4(body.matrixWorld)));
  }
  expect((visible.min.x + 1) * width / 2).toBeGreaterThan(width * .023 + (width <= 662 ? 112 : 118));
  expect((visible.max.x + 1) * width / 2).toBeLessThan(width - 329 + 15);
});
