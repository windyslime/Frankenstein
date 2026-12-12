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
vi.mock('three', async (importOriginal) => ({
  ...await importOriginal<typeof THREE>(),
  WebGLRenderer: class {
    setClearColor() {}
    clearDepth() {}
    setPixelRatio() {}
    setSize() {}
    getContext() { return { isContextLost: () => false }; }
    render(world: THREE.Scene, view: THREE.PerspectiveCamera) {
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function stage(id: ModelCharacterId) {
  const canvas = document.createElement('canvas');
  Object.defineProperties(canvas, { clientWidth: { value: 1100 }, clientHeight: { value: 760 } });
  let frame: FrameRequestCallback;
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => { frame = fn; return 1; });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('fetch', async (url: string) => {
    const file = join(process.cwd(), decodeURIComponent(url).split('?')[0]);
    const bytes = new Uint8Array(readFileSync(file));
    // Skip texture decoding in jsdom without modifying the mesh or skeleton.
    const json = bytes.subarray(20, 20 + new DataView(bytes.buffer).getUint32(12, true));
    const doc = JSON.parse(new TextDecoder().decode(json));
    doc.materials = doc.materials.map(() => ({}));
    json.fill(32);
    json.set(new TextEncoder().encode(JSON.stringify(doc)));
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
  function track(x: number, y: number, z: number) {
    const target = new THREE.Vector3(x, y, z);
    let index = 0;
    let distance = Infinity;
    const point = new THREE.Vector3();
    for (let i = 0; i < mesh.geometry.attributes.position.count; i++) {
      mesh.getVertexPosition(i, point).applyMatrix4(mesh.matrixWorld);
      const d = point.distanceTo(target);
      if (d < distance) { distance = d; index = i; }
    }
    expect(distance).toBeLessThan(.07);
    return () => mesh.getVertexPosition(index, new THREE.Vector3()).applyMatrix4(mesh.matrixWorld);
  }
  return {
    track, advance,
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

it('frames the face closely for the decision and profile shots', async () => {
  const { view, project } = await stage('claude');
  const faceHeight = () => project(new THREE.Vector3(0, 1.85, 0)).y - project(new THREE.Vector3(0, 1.6, 0)).y;
  const full = faceHeight();
  view('head');
  expect(faceHeight()).toBeGreaterThan(full * 2.4);
  view('eyes');
  expect(faceHeight()).toBeGreaterThan(full * 2.8);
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

it('crosses the hands for review, then steps forward for testing', async () => {
  const { track, view } = await stage('doubao');
  const right = track(-.37, .92, .055);
  const left = track(.37, .92, .055);
  const foot = track(-.16, .17, 0);
  view('chest');
  expect(Math.min(right().y, left().y)).toBeGreaterThan(1.3);
  view('torso');
  expect(right().x).toBeGreaterThan(left().x);
  view('legs');
  expect(foot().z).toBeGreaterThan(.28);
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
