// 角色生成器 · 模型组装
// 把部件合并成四个图元：body（炭黑主体）、edge（细灰线）、accent（品牌色占位）、outline（反向外壳描边）。

import { Part, computeNormals } from './mesh';
import { buildParts } from './parts';
import { Skeleton, buildSkeleton } from './skeleton';
import { MALE_PROFILE, VariantProfile } from './variants';

export interface Primitive {
  name: string;
  material: string;
  positions: number[];
  normals: number[];
  joints: number[];
  weights: number[];
  slots: number[];
  hullT: number[];
  indices: number[];
}

export interface BuiltModel {
  variant: VariantProfile['id'];
  skeleton: Skeleton;
  primitives: Primitive[];
  stats: { parts: number; vertices: number; triangles: number };
}

const MATERIAL_ORDER = ['body', 'edge', 'accent', 'outline'] as const;

export const buildModel = (profile: VariantProfile = MALE_PROFILE): BuiltModel => {
  const skeleton = buildSkeleton(profile);
  const parts = buildParts(profile);
  const prims = new Map<string, Primitive>();
  for (const name of MATERIAL_ORDER) {
    prims.set(name, {
      name,
      material: name,
      positions: [],
      normals: [],
      joints: [],
      weights: [],
      slots: [],
      hullT: [],
      indices: [],
    });
  }

  const pushVertex = (
    prim: Primitive,
    part: Part,
    i: number,
    px: number,
    py: number,
    pz: number,
    nx: number,
    ny: number,
    nz: number,
    hullT: number,
  ): void => {
    prim.positions.push(px, py, pz);
    prim.normals.push(nx, ny, nz);
    const ws = [...part.weights[i]].sort((a, b) => b[1] - a[1]).slice(0, 4);
    let total = 0;
    for (const [, w] of ws) total += w;
    for (let k = 0; k < 4; k++) {
      if (k < ws.length && ws[k][1] > 0) {
        const bi = skeleton.index.get(ws[k][0]);
        if (bi === undefined) throw new Error(`未知骨骼 ${ws[k][0]}（部件 ${part.name}）`);
        prim.joints.push(bi);
        prim.weights.push(ws[k][1] / total);
      } else {
        prim.joints.push(0);
        prim.weights.push(0);
      }
    }
    const p = part.positions[i];
    prim.slots.push(part.slotFn ? part.slotFn(p) : part.slot);
    prim.hullT.push(hullT);
  };

  for (const part of parts) {
    const normals = computeNormals(part.positions, part.indices);
    const prim = prims.get(part.material);
    if (!prim) throw new Error(`未知材质 ${part.material}`);
    const base = prim.positions.length / 3;
    for (let i = 0; i < part.positions.length; i++) {
      const p = part.positions[i];
      const n = normals[i];
      pushVertex(prim, part, i, p[0], p[1], p[2], n[0], n[1], n[2], 0);
    }
    for (const idx of part.indices) prim.indices.push(base + idx);

    if (part.material === 'body' && part.hull > 0) {
      const outline = prims.get('outline')!;
      const obase = outline.positions.length / 3;
      for (let i = 0; i < part.positions.length; i++) {
        const p = part.positions[i];
        const n = normals[i];
        pushVertex(
          outline,
          part,
          i,
          p[0] + n[0] * part.hull,
          p[1] + n[1] * part.hull,
          p[2] + n[2] * part.hull,
          n[0],
          n[1],
          n[2],
          part.hull,
        );
      }
      for (let t = 0; t < part.indices.length; t += 3) {
        outline.indices.push(obase + part.indices[t], obase + part.indices[t + 2], obase + part.indices[t + 1]);
      }
    }
  }

  const primitives = MATERIAL_ORDER.map((n) => prims.get(n)!).filter((p) => p.indices.length > 0);
  const vertices = primitives.reduce((s, p) => s + p.positions.length / 3, 0);
  const triangles = primitives.reduce((s, p) => s + p.indices.length / 3, 0);
  return { variant: profile.id, skeleton, primitives, stats: { parts: parts.length, vertices, triangles } };
};
