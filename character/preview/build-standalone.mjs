// 打包零依赖、双击即看（兼容 file:// 与 http://）的单文件 3D 交互预览页：
// 产出：public/models/viewer-3d.html（内联 Three.js + 三渲二材质 + 男女两版 GLB）

import { buildSync } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');
const modelsDir = resolve(root, 'public/models');

const maleB64 = readFileSync(resolve(modelsDir, 'role-figure-male.glb')).toString('base64');
const femaleB64 = readFileSync(resolve(modelsDir, 'role-figure-female.glb')).toString('base64');

const entrySource = `
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { createToonMaterials, SLOT_COUNT } from '../../src/features/rig-studio/character/materials';
import { ROLE_ACTIONS, SLOT } from '../../src/features/rig-studio/character/roles';

const MODELS = window.__MODELS__;

function b64ToBuf(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

const canvas = document.getElementById('stage');
const hud = document.getElementById('hud');
const btnMale = document.getElementById('btn-male');
const btnFemale = document.getElementById('btn-female');
const rolesEl = document.getElementById('roles');
const brandInput = document.getElementById('brand');
const resetBtn = document.getElementById('btn-reset');

const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setClearColor(0xffffff, 1);
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(32, 1, 0.05, 50);
camera.position.set(0, 1.15, 3.35);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.target.set(0, 1.0, 0);
controls.minDistance = 0.7;
controls.maxDistance = 6.5;
controls.update();

const materials = createToonMaterials(0.0011);
const loader = new GLTFLoader();

let currentRoot = null;
let mixer = null;
let actions = new Map();
let activeAction = null;
let activeVariant = 'female';
let activeRole = 'overview';
let currentBrand = brandInput.value;

function applyAccent(roleName) {
  const u = materials.uniforms;
  const c = new THREE.Color(currentBrand);
  for (let i = 0; i < SLOT_COUNT; i++) u.uSlotAmount.value[i] = 0;
  const def = ROLE_ACTIONS[roleName];
  if (def && def.slot && SLOT[def.slot] !== undefined) {
    const idx = SLOT[def.slot];
    u.uSlotAmount.value[idx] = 0.9;
    u.uSlotColor.value[idx].set(c.r, c.g, c.b);
  }
}

function playClip(clipName, fade = 0.35) {
  const next = actions.get(clipName);
  if (!next) return;
  next.reset();
  next.setLoop(clipName === 'idle' ? THREE.LoopRepeat : THREE.LoopOnce, clipName === 'idle' ? Infinity : 1);
  next.clampWhenFinished = clipName !== 'idle';
  next.play();
  if (activeAction && activeAction !== next) {
    activeAction.crossFadeTo(next, fade, false);
  }
  activeAction = next;
}

function loadVariant(variant) {
  activeVariant = variant;
  btnMale.setAttribute('aria-pressed', String(variant === 'male'));
  btnFemale.setAttribute('aria-pressed', String(variant === 'female'));
  hud.textContent = '加载中...';

  if (currentRoot) {
    scene.remove(currentRoot);
    currentRoot = null;
  }
  if (mixer) {
    mixer.stopAllAction();
    mixer = null;
  }
  actions.clear();
  activeAction = null;

  const buf = b64ToBuf(MODELS[variant]);
  loader.parse(
    buf,
    '',
    (gltf) => {
      gltf.scene.traverse((obj) => {
        if (obj.isSkinnedMesh) {
          const matName = obj.material && obj.material.name;
          if (matName && materials[matName]) obj.material = materials[matName];
          obj.frustumCulled = false;
        }
      });
      currentRoot = gltf.scene;
      scene.add(currentRoot);

      mixer = new THREE.AnimationMixer(currentRoot);
      for (const clip of gltf.animations) {
        actions.set(clip.name, mixer.clipAction(clip));
      }
      const clipName = ROLE_ACTIONS[activeRole] ? ROLE_ACTIONS[activeRole].clip : 'overview';
      playClip(clipName, 0);
      applyAccent(activeRole);
      const label = variant === 'female' ? '女版 · 飘逸长发剪影' : '男版 · 无五官风衣剪影';
      hud.innerHTML = '<b>' + label + '</b> · 鼠标左键拖拽旋转 / 滚轮缩放 / 右键平移';
    },
    (err) => {
      hud.textContent = '加载失败：' + (err && err.message ? err.message : String(err));
    },
  );
}

const roleButtons = new Map();
Object.keys(ROLE_ACTIONS).forEach((role) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = ROLE_ACTIONS[role].label;
  b.setAttribute('aria-pressed', String(role === activeRole));
  b.addEventListener('click', () => {
    activeRole = role;
    roleButtons.forEach((btn, r) => btn.setAttribute('aria-pressed', String(r === role)));
    playClip(ROLE_ACTIONS[role].clip, 0.35);
    applyAccent(role);
    if (role === 'supervise' || role === 'master' || role === 'question') {
      controls.target.set(0, activeVariant === 'female' ? 1.54 : 1.62, 0);
      camera.position.set(0, activeVariant === 'female' ? 1.56 : 1.64, 1.35);
    } else {
      controls.target.set(0, 1.0, 0);
      camera.position.set(0, 1.15, 3.35);
    }
    controls.update();
  });
  rolesEl.appendChild(b);
  roleButtons.set(role, b);
});

btnMale.addEventListener('click', () => loadVariant('male'));
btnFemale.addEventListener('click', () => loadVariant('female'));
brandInput.addEventListener('input', () => {
  currentBrand = brandInput.value;
  applyAccent(activeRole);
});
resetBtn.addEventListener('click', () => {
  controls.target.set(0, 1.0, 0);
  camera.position.set(0, 1.15, 3.35);
  controls.update();
});

window.addEventListener('error', (e) => {
  if (hud) hud.textContent = '页面错误：' + (e.message || String(e));
});
window.addEventListener('unhandledrejection', (e) => {
  if (hud) hud.textContent = '加载异常：' + (e.reason && e.reason.message ? e.reason.message : String(e.reason));
});

const ringGeo = new THREE.RingGeometry(0.42, 0.435, 64);
ringGeo.rotateX(-Math.PI / 2);
const ringMesh = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0xe5e7eb, side: THREE.DoubleSide }));
ringMesh.position.y = 0.001;
scene.add(ringMesh);

function resize() {
  const wrap = canvas.parentElement;
  const w = Math.max(1, wrap.clientWidth);
  const h = Math.max(1, wrap.clientHeight);
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize);
resize();

const clock = new THREE.Clock();
function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, clock.getDelta());
  if (mixer) mixer.update(dt);
  controls.update();
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const pr = renderer.getPixelRatio();
  materials.uniforms.uViewport.value.copy(size);
  materials.uniforms.uPxScale.value = (2 * Math.tan((camera.fov * Math.PI) / 360)) / size.y;
  materials.uniforms.uOutlinePx.value = 1.5 * pr;
  materials.uniforms.uLinePx.value = 1.45 * pr;
  renderer.render(scene, camera);
}

loadVariant('female');
animate();
`;

const bundle = buildSync({
  stdin: { contents: entrySource, resolveDir: here, loader: 'ts' },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2020',
  minify: true,
  write: false,
});
const jsCode = bundle.outputFiles[0].text;

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Frankenstein · 男女双版 3D 模型交互预览</title>
  <style>
    :root { --bg:#fff; --ink:#1b1b1e; --muted:#626269; --line:#e7e7e9; --btn:#1c1c1f; }
    * { box-sizing:border-box; }
    html, body { height:100%; margin:0; }
    body { display:flex; flex-direction:column; background:var(--bg); color:var(--ink); font:13px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }
    #wrap { position:relative; flex:1; min-height:0; }
    #stage { position:absolute; inset:0; width:100%; height:100%; display:block; cursor:grab; }
    #stage:active { cursor:grabbing; }
    #hud { position:absolute; left:20px; top:16px; color:var(--muted); pointer-events:none; background:rgba(255,255,255,.85); padding:4px 10px; border-radius:6px; }
    #hud b { color:var(--ink); }
    #bar { display:flex; flex-wrap:wrap; gap:6px; align-items:center; padding:10px 16px; border-top:1px solid var(--line); background:#fff; }
    #bar button { height:30px; padding:0 11px; border:1px solid var(--line); border-radius:7px; background:#fff; color:var(--ink); font:inherit; cursor:pointer; }
    #bar button:hover { background:#f3f3f5; }
    #bar button[aria-pressed="true"] { background:var(--btn); border-color:var(--btn); color:#fff; font-weight:600; }
    #roles { display:inline-flex; flex-wrap:wrap; gap:6px; }
    .sep { width:1px; height:20px; background:var(--line); margin:0 4px; }
    .spacer { flex:1; }
    label { color:var(--muted); display:inline-flex; align-items:center; gap:6px; }
  </style>
</head>
<body>
  <div id="wrap">
    <canvas id="stage"></canvas>
    <div id="hud">加载中...</div>
  </div>
  <div id="bar">
    <button type="button" id="btn-female" aria-pressed="true">女版 · 长发</button>
    <button type="button" id="btn-male" aria-pressed="false">男版 · 短发</button>
    <span class="sep"></span>
    <span id="roles"></span>
    <span class="spacer"></span>
    <label>主题色 <input type="color" id="brand" value="#2563eb" /></label>
    <button type="button" id="btn-reset">重置视角</button>
  </div>
  <script>window.__MODELS__=${JSON.stringify({ male: maleB64, female: femaleB64 })};</script>
  <script>${jsCode}</script>
</body>
</html>`;

const outFile = resolve(modelsDir, 'viewer-3d.html');
writeFileSync(outFile, html, 'utf8');
console.log(`viewer-3d.html  ${(Buffer.byteLength(html) / 1024 / 1024).toFixed(2)} MB`);
