// 角色生成器 · GLB 写出器
// 手写 glTF 2.0 二进制：蒙皮网格 + 统一骨骼 + 命名动画片段 + 材质（KHR_materials_unlit）。

import { PALETTE } from './config';
import { BuiltModel } from './model';
import { Skeleton } from './skeleton';

export interface SampledClip {
  name: string;
  duration: number;
  loop: boolean;
  /** 每帧时间（秒）。 */
  times: number[];
  /** 帧 × 骨骼 × 4（局部旋转四元数 xyzw）。 */
  rotations: number[];
  /** 帧 × 3（髋部位移，相对绑定位置）。 */
  hips: number[];
}

const FLOAT = 5126;
const USHORT = 5123;
const UINT = 5125;
const UBYTE = 5121;
const TYPE_SIZE: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

export const writeGlb = (model: BuiltModel, clips: SampledClip[], extras: Record<string, unknown>): Buffer => {
  const sk: Skeleton = model.skeleton;
  const binChunks: Uint8Array[] = [];
  const views: Array<Record<string, number>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  let binLength = 0;

  const addView = (data: ArrayBufferView, target?: number): number => {
    const pad = (4 - (binLength % 4)) % 4;
    if (pad > 0) {
      binChunks.push(new Uint8Array(pad));
      binLength += pad;
    }
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const view: Record<string, number> = { buffer: 0, byteOffset: binLength, byteLength: bytes.byteLength };
    if (target) view.target = target;
    views.push(view);
    binChunks.push(bytes);
    binLength += bytes.byteLength;
    return views.length - 1;
  };

  const addAccessor = (
    data: ArrayBufferView,
    type: string,
    componentType: number,
    opts: { target?: number; minMax?: boolean } = {},
  ): number => {
    const view = addView(data, opts.target);
    const size = TYPE_SIZE[type];
    const bytesPer = componentType === FLOAT || componentType === UINT ? 4 : componentType === USHORT ? 2 : 1;
    const count = data.byteLength / (size * bytesPer);
    const acc: Record<string, unknown> = { bufferView: view, componentType, count, type };
    if (opts.minMax) {
      const f = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
      const min = new Array(size).fill(Infinity);
      const max = new Array(size).fill(-Infinity);
      for (let i = 0; i < count; i++) {
        for (let k = 0; k < size; k++) {
          const v = f[i * size + k];
          if (v < min[k]) min[k] = v;
          if (v > max[k]) max[k] = v;
        }
      }
      acc.min = min;
      acc.max = max;
    }
    accessors.push(acc);
    return accessors.length - 1;
  };

  // ---------- 材质 ----------
  const materialDefs = [
    { name: 'body', color: PALETTE.body, doubleSided: true },
    { name: 'edge', color: PALETTE.edge, doubleSided: true },
    { name: 'accent', color: PALETTE.accent, doubleSided: true },
    { name: 'outline', color: PALETTE.outline, doubleSided: false },
  ];
  const materials = materialDefs.map((m) => ({
    name: m.name,
    doubleSided: m.doubleSided,
    pbrMetallicRoughness: {
      baseColorFactor: [m.color[0], m.color[1], m.color[2], 1],
      metallicFactor: 0,
      roughnessFactor: 1,
    },
    extensions: { KHR_materials_unlit: {} },
  }));

  // ---------- 网格 ----------
  const primitives = model.primitives.map((prim) => {
    const vertexCount = prim.positions.length / 3;
    const attributes: Record<string, number> = {
      POSITION: addAccessor(new Float32Array(prim.positions), 'VEC3', FLOAT, { target: 34962, minMax: true }),
      NORMAL: addAccessor(new Float32Array(prim.normals), 'VEC3', FLOAT, { target: 34962 }),
      JOINTS_0: addAccessor(new Uint8Array(prim.joints), 'VEC4', UBYTE, { target: 34962 }),
      WEIGHTS_0: addAccessor(new Float32Array(prim.weights), 'VEC4', FLOAT, { target: 34962 }),
      _SLOT: addAccessor(new Float32Array(prim.slots), 'SCALAR', FLOAT, { target: 34962 }),
    };
    if (prim.material === 'outline') {
      attributes._HULL_T = addAccessor(new Float32Array(prim.hullT), 'SCALAR', FLOAT, { target: 34962 });
    }
    const idx =
      vertexCount <= 65535
        ? addAccessor(new Uint16Array(prim.indices), 'SCALAR', USHORT, { target: 34963 })
        : addAccessor(new Uint32Array(prim.indices), 'SCALAR', UINT, { target: 34963 });
    return {
      attributes,
      indices: idx,
      material: materialDefs.findIndex((m) => m.name === prim.material),
      mode: 4,
      extras: { name: prim.name },
    };
  });

  // ---------- 节点与骨骼 ----------
  const boneCount = sk.bones.length;
  const nodes: Array<Record<string, unknown>> = sk.bones.map((b) => {
    const parent = b.parent ? sk.bones[sk.index.get(b.parent)!] : null;
    const t = parent ? [b.pos[0] - parent.pos[0], b.pos[1] - parent.pos[1], b.pos[2] - parent.pos[2]] : [...b.pos];
    return { name: b.name, translation: t, rotation: [0, 0, 0, 1], scale: [1, 1, 1], children: [] as number[] };
  });
  sk.bones.forEach((b, i) => {
    if (b.parent) (nodes[sk.index.get(b.parent)!].children as number[]).push(i);
  });
  for (const a of sk.anchors) {
    const node = { name: a.name, translation: a.offset, rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
    nodes.push(node);
    (nodes[sk.index.get(a.bone)!].children as number[]).push(nodes.length - 1);
  }
  for (const node of nodes) {
    const kids = node.children as number[] | undefined;
    if (kids && kids.length === 0) delete node.children;
  }
  const meshNodeIndex = nodes.length;
  nodes.push({ name: 'RoleFigure', mesh: 0, skin: 0 });

  const ibm = new Float32Array(boneCount * 16);
  sk.bones.forEach((b, i) => {
    ibm.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -b.pos[0], -b.pos[1], -b.pos[2], 1], i * 16);
  });
  const ibmAcc = addAccessor(ibm, 'MAT4', FLOAT);

  // ---------- 动画 ----------
  const hipsIndex = sk.index.get('hips')!;
  const animations = clips.map((clip) => {
    const frames = clip.times.length;
    const input = addAccessor(new Float32Array(clip.times), 'SCALAR', FLOAT, { minMax: true });
    const samplers: Array<Record<string, unknown>> = [];
    const channels: Array<Record<string, unknown>> = [];
    for (let b = 0; b < boneCount; b++) {
      const out = new Float32Array(frames * 4);
      for (let f = 0; f < frames; f++) {
        const src = (f * boneCount + b) * 4;
        out.set([clip.rotations[src], clip.rotations[src + 1], clip.rotations[src + 2], clip.rotations[src + 3]], f * 4);
      }
      samplers.push({ input, output: addAccessor(out, 'VEC4', FLOAT), interpolation: 'LINEAR' });
      channels.push({ sampler: samplers.length - 1, target: { node: b, path: 'rotation' } });
    }
    const hipsOut = new Float32Array(clip.hips);
    samplers.push({ input, output: addAccessor(hipsOut, 'VEC3', FLOAT), interpolation: 'LINEAR' });
    channels.push({ sampler: samplers.length - 1, target: { node: hipsIndex, path: 'translation' } });
    return { name: clip.name, samplers, channels, extras: { loop: clip.loop, duration: clip.duration } };
  });

  const json: Record<string, unknown> = {
    asset: { version: '2.0', generator: 'frankenstein-character' },
    extensionsUsed: ['KHR_materials_unlit'],
    extensionsRequired: ['KHR_materials_unlit'],
    scene: 0,
    scenes: [{ name: 'RoleFigureScene', nodes: [meshNodeIndex, 0] }],
    nodes,
    meshes: [{ name: 'RoleFigureMesh', primitives }],
    materials,
    skins: [{ name: 'RoleFigureSkin', joints: sk.bones.map((_, i) => i), skeleton: 0, inverseBindMatrices: ibmAcc }],
    accessors,
    bufferViews: views,
    buffers: [{ byteLength: binLength }],
    extras,
  };
  if (animations.length > 0) json.animations = animations;

  const jsonBytes = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const jsonChunk = Buffer.concat([jsonBytes, Buffer.alloc(jsonPad, 0x20)]);
  const binPad = (4 - (binLength % 4)) % 4;
  const binChunk = Buffer.concat([...binChunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)), Buffer.alloc(binPad)]);

  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonChunk.length + 8 + binChunk.length, 8);

  const jsonHeader = Buffer.alloc(8);
  jsonHeader.writeUInt32LE(jsonChunk.length, 0);
  jsonHeader.writeUInt32LE(0x4e4f534a, 4);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(binChunk.length, 0);
  binHeader.writeUInt32LE(0x004e4942, 4);

  return Buffer.concat([header, jsonHeader, jsonChunk, binHeader, binChunk]);
};
