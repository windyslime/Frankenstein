import * as THREE from 'three';
import regions from '../../../assets/model-characters/arm-regions.json';
import type { ModelCharacterId } from '../modelCharacters';

// Coordinates measured on the supplied GLBs after scaling to 1.9 units high.
// Centre on the body, not the bounds of the wings, skirts and whale tail.
export const BODY_ORIGINS: Record<ModelCharacterId, [number, number]> = {
  deepseek: [.004, .38], claude: [0, .13], gpt: [-.043, .20], gemini: [-.008, .09],
  glm: [.005, .07], grok: [-.014, .20], qwen: [0, .10], kimi: [.012, .09],
  minimax: [0, .04], doubao: [0, -.04],
};

type StaticCharacter = Exclude<ModelCharacterId, 'deepseek'>;
type Point = [number, number, number];
const ARMS: Record<StaticCharacter, [Point, Point, Point]> = {
  claude: [[.14, 1.46, 0], [.24, 1.26, .01], [.37, 1.06, .07]],
  gpt: [[.13, 1.44, 0], [.23, 1.23, 0], [.36, 1.03, .01]],
  gemini: [[.14, 1.45, 0], [.24, 1.25, .01], [.39, 1.08, .05]],
  glm: [[.14, 1.46, 0], [.23, 1.25, .01], [.35, 1.08, .03]],
  grok: [[.14, 1.45, 0], [.22, 1.25, .02], [.37, 1.06, .12]],
  qwen: [[.13, 1.48, 0], [.22, 1.26, .01], [.38, 1.10, .09]],
  kimi: [[.14, 1.47, 0], [.23, 1.24, .01], [.36, 1.07, .06]],
  minimax: [[.14, 1.46, 0], [.24, 1.24, 0], [.35, 1.06, .04]],
  doubao: [[.16, 1.44, 0], [.23, 1.22, 0], [.34, 1, .05]],
};

const JOINTS = {
  hips: 'Hips', spine: 'Spine', head: 'Neck',
  upperarm_R: 'RightArm', forearm_R: 'RightForeArm', hand_R: 'RightHand',
  upperarm_L: 'LeftArm', forearm_L: 'LeftForeArm', hand_L: 'LeftHand',
  thigh_R: 'RightUpLeg', shin_R: 'RightLeg', foot_R: 'RightFoot',
  thigh_L: 'LeftUpLeg', shin_L: 'LeftLeg', foot_L: 'LeftFoot',
} as const;
export type Joint = keyof typeof JOINTS;
export const jointNames = Object.keys(JOINTS) as Joint[];
export type ModelRig = Record<Joint, THREE.Bone> & {
  sleeves?: Record<'R' | 'L', THREE.Bone>;
};

function createBones(root: THREE.Group, id: StaticCharacter) {
  const rig = {} as ModelRig;
  function add(name: Joint, parent: THREE.Object3D, [x, y, z]: Point) {
    const bone = new THREE.Bone();
    bone.name = name;
    bone.position.set(name.endsWith('_R') ? -x : x, y, z);
    parent.worldToLocal(bone.position);
    parent.add(bone);
    rig[name] = bone;
    return bone;
  }
  const hips = add('hips', root, [0, 1, 0]);
  const spine = add('spine', hips, [0, 1.09, 0]);
  add('head', spine, [0, 1.55, 0]);
  const [shoulder, elbow, wrist] = ARMS[id];
  for (const side of ['R', 'L'] as const) {
    const arm = add(`upperarm_${side}`, spine, shoulder);
    const forearm = add(`forearm_${side}`, arm, elbow);
    add(`hand_${side}`, forearm, wrist);
    const thigh = add(`thigh_${side}`, hips, [.095, .98, 0]);
    const shin = add(`shin_${side}`, thigh, [.12, .54, 0]);
    add(`foot_${side}`, shin, [.14, .14, 0]);
  }
  if (id === 'qwen') {
    // The hanging panels pivot below the elbows, independently of wrist rotation.
    rig.sleeves = { R: new THREE.Bone(), L: new THREE.Bone() };
    for (const side of ['R', 'L'] as const) {
      const sleeve = rig.sleeves[side];
      sleeve.position.copy(rig[`hand_${side}`].position).multiplyScalar(.64);
      rig[`forearm_${side}`].add(sleeve);
    }
  }
  root.updateMatrixWorld(true);
  return rig;
}

const index = Object.fromEntries(jointNames.map((name, i) => [name, i])) as Record<Joint, number>;
const smooth = THREE.MathUtils.smoothstep;

function skinBody(mesh: THREE.Mesh, rig: ModelRig, id: StaticCharacter) {
  const geo = mesh.geometry;
  const position = geo.getAttribute('position');
  // Each pair is a half-open range of vertices painted on this specific mesh.
  // Proximity alone would pick up hair, ribbons and parts of the skirt.
  const { ranges, vertices } = regions[id];
  if (position.count !== vertices) throw new Error('角色网格与手臂选区不匹配');
  const arms = new Uint8Array(vertices);
  for (let i = 0; i < ranges.length; i += 2) arms.fill(1, ranges[i], ranges[i + 1]);
  const bones = jointNames.map((name) => rig[name]);
  if (rig.sleeves) {
    bones.push(rig.sleeves.R, rig.sleeves.L);
    const sleeves = regions.qwen.sleeves;
    for (let i = 0; i < sleeves.length; i += 2) arms.fill(2, sleeves[i], sleeves[i + 1]);
  }

  const joints = new THREE.Uint8BufferAttribute(new Uint8Array(vertices * 4), 4);
  const weights = new THREE.Float32BufferAttribute(new Float32Array(vertices * 4), 4);
  const point = new THREE.Vector3();
  const [shoulder, elbow, wrist] = ARMS[id];
  const shortSkirt = id === 'doubao' || id === 'minimax' || id === 'gemini';
  const seam = new Uint8Array(vertices);
  for (let i = 0; i < vertices; i++) {
    const { x, y, z } = point.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
    const side = x < 0 ? 'R' : 'L';
    const lateral = Math.abs(x);
    if (arms[i]) {
      const lift = smooth(shoulder[1] - y + .5 * (lateral - shoulder[0]), -.015, .13);
      const bend = smooth(elbow[1] - y + .55 * (lateral - elbow[0]), -.11, .11);
      const palm = arms[i] === 2 ? smooth(1.2 - y, 0, .22)
        : smooth(wrist[1] - y + .6 * (lateral - wrist[0]), -.045, .045);
      const tip = arms[i] === 2 ? jointNames.length + (side === 'R' ? 0 : 1) : index[`hand_${side}`];
      joints.setXYZW(i, index.spine, index[`upperarm_${side}`], index[`forearm_${side}`], tip);
      weights.setXYZW(i, 1 - lift, lift * (1 - bend), lift * bend * (1 - palm), lift * bend * palm);
      if (y < 1.27) seam[i] = 1;
    } else if (y >= 1) {
      const neck = smooth(y, 1.49, 1.61);
      const spine = smooth(y, 1, 1.28);
      joints.setXYZ(i, index.hips, index.spine, index.head);
      weights.setXYZ(i, 1 - spine, spine - neck, neck);
    } else {
      // Wide hems follow the stride less than the feet underneath them.
      const cloth = shortSkirt ? smooth(y, .55, .82) : smooth(Math.max(lateral, Math.abs(z)), .15, .29);
      const stride = smooth(1 - y, 0, .26) * smooth(lateral, 0, .035 + cloth * .19) * (1 - cloth * .52);
      const knee = smooth(.54 - y, -.12, .12);
      const ankle = smooth(.14 - y, -.05, .05);
      joints.setXYZW(i, index.hips, index[`thigh_${side}`], index[`shin_${side}`], index[`foot_${side}`]);
      weights.setXYZW(i, 1 - stride, stride * (1 - knee), stride * (knee - ankle), stride * ankle);
    }
  }
  // A few exports weld the cuff to the skirt. Release only those bridging
  // triangles in the runtime geometry so they cannot stretch across a gesture.
  if (geo.index) {
    const indices = geo.index.array;
    let end = 0;
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2];
      if ((seam[a] || seam[b] || seam[c]) && !(arms[a] && arms[b] && arms[c])) continue;
      indices[end++] = a;
      indices[end++] = b;
      indices[end++] = c;
    }
    if (id === 'gemini') {
      // Close a hole at the inner left eyelid. Each side of the UV seam
      // needs its own pair of corner indices to keep the atlas continuous.
      const patched = new Uint32Array(end + 6);
      patched.set(indices.subarray(0, end));
      patched.set([8091, 815, 8088, 8092, 8089, 27927], end);
      geo.setIndex(new THREE.BufferAttribute(patched, 1));
      end = patched.length;
    }
    geo.setDrawRange(0, end);
  }
  geo.setAttribute('skinIndex', joints);
  geo.setAttribute('skinWeight', weights);
  const body = new THREE.SkinnedMesh(geo, mesh.material);
  body.name = mesh.name;
  body.position.copy(mesh.position);
  body.quaternion.copy(mesh.quaternion);
  body.scale.copy(mesh.scale);
  mesh.parent!.add(body);
  mesh.removeFromParent();
  body.bind(new THREE.Skeleton(bones));
  body.frustumCulled = false;
}

/** Bind only once, in the normalized stage coordinates shared by all ten models. */
export function bindModelRig(root: THREE.Group, model: THREE.Group, id: ModelCharacterId): ModelRig {
  root.updateMatrixWorld(true);
  if (id === 'deepseek') {
    const rig = {} as ModelRig;
    for (const name of jointNames) {
      const bone = model.getObjectByName(`mixamorig${JOINTS[name]}`);
      if (!(bone instanceof THREE.Bone)) throw new Error(`缺少关节 ${name}`);
      rig[name] = bone;
    }
    return rig;
  }
  const rig = createBones(root, id);
  const body = model.children.find((node) => node instanceof THREE.Mesh &&
    node.geometry.attributes.position.count === regions[id].vertices);
  if (!(body instanceof THREE.Mesh)) throw new Error('角色缺少身体网格');
  skinBody(body, rig, id);
  // The GPT wings are separate objects and move with the upper body.
  for (const child of [...model.children]) {
    if (child.name.startsWith('Wing_')) rig.spine.attach(child);
  }
  return rig;
}
