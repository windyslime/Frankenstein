// 角色生成器 · 网格构建器
// 所有部件都是「闭合实体 + 反向外壳描边」的组合：外壳只在部件轮廓处露出，
// 于是头发、衣领、手指、衣褶的边界线自动成为细灰边线，不需要贴图。

import { V3, add, addScaled, cross, dot, len, mul, norm, sub, superPolar } from './math';

export type Weights = Array<[string, number]>;
export type WeightSource = Weights | ((p: V3) => Weights);
export type MaterialId = 'body' | 'edge' | 'accent';

export interface Part {
  name: string;
  material: MaterialId;
  /** 解剖槽位（0..7），-1 表示不参与品牌色。 */
  slot: number;
  /** 按顶点覆盖槽位（例如躯干上半为「规划」、下半为「代码审查」）。 */
  slotFn?: (p: V3) => number;
  /** 反向外壳厚度（米），0 表示该部件不描边。 */
  hull: number;
  positions: V3[];
  weights: Weights[];
  indices: number[];
}

export interface Ring {
  pts: V3[];
  w: WeightSource;
}

export const w1 = (bone: string): Weights => [[bone, 1]];
export const w2 = (a: string, b: string, t: number): Weights => {
  const k = Math.min(1, Math.max(0, t));
  return k <= 0 ? [[a, 1]] : k >= 1 ? [[b, 1]] : [[a, 1 - k], [b, k]];
};
export const wMix = (...pairs: Array<[string, number]>): Weights => {
  const total = pairs.reduce((s, [, w]) => s + Math.max(0, w), 0);
  return pairs.filter(([, w]) => w > 1e-4).map(([b, w]) => [b, w / total] as [string, number]);
};
export const resolveW = (src: WeightSource, p: V3): Weights => (typeof src === 'function' ? src(p) : src);

/** 沿某一坐标在相邻骨骼间做分段线性过渡：stops = [[坐标, 骨骼], ...] 升序。 */
export const wChain = (axis: 0 | 1 | 2, stops: Array<[number, string]>, soft = 0.0): ((p: V3) => Weights) => {
  return (p: V3) => {
    const x = p[axis];
    if (x <= stops[0][0]) return [[stops[0][1], 1]];
    for (let i = 0; i < stops.length - 1; i++) {
      const [x0, b0] = stops[i];
      const [x1, b1] = stops[i + 1];
      if (x <= x1) {
        let t = (x - x0) / (x1 - x0);
        if (soft > 0) t = Math.min(1, Math.max(0, (t - 0.5) / soft + 0.5));
        t = t * t * (3 - 2 * t);
        return w2(b0, b1, t);
      }
    }
    return [[stops[stops.length - 1][1], 1]];
  };
};

// ---------- 截面 ----------
/** 通用截面：fn(theta) 返回相对中心的偏移。theta=0 指向 u 正方向。 */
export const ring = (c: V3, seg: number, fn: (theta: number) => V3, w: WeightSource): Ring => ({
  pts: Array.from({ length: seg }, (_, i) => add(c, fn((i / seg) * Math.PI * 2))),
  w,
});

/** 超椭圆截面：u 向半径 ru，v 向半径 rv（可分前后）。 */
export const superRing = (
  c: V3,
  u: V3,
  v: V3,
  ru: number,
  rv: number,
  seg: number,
  w: WeightSource,
  n = 2,
  rvBack?: number,
): Ring =>
  ring(
    c,
    seg,
    (th) => {
      const cs = Math.cos(th);
      const sn = Math.sin(th);
      const r = superPolar(cs, sn, ru, sn >= 0 ? rv : (rvBack ?? rv), n);
      const ku = r * cs;
      const kv = r * sn;
      return [u[0] * ku + v[0] * kv, u[1] * ku + v[1] * kv, u[2] * ku + v[2] * kv];
    },
    w,
  );

export const centroid = (pts: V3[]): V3 => {
  const s = pts.reduce((a, p) => add(a, p), [0, 0, 0] as V3);
  return mul(s, 1 / pts.length);
};

export interface LoftOpts {
  capStart?: 'flat' | 'round' | 'none';
  capEnd?: 'flat' | 'round' | 'none';
  capLenStart?: number;
  capLenEnd?: number;
  capSteps?: number;
  hull?: number;
  slot?: number;
  material?: MaterialId;
}

/** 放样：把一串截面连成闭合管体，两端可封口。 */
export const loftPart = (name: string, rings: Ring[], opts: LoftOpts = {}): Part => {
  const {
    capStart = 'flat',
    capEnd = 'flat',
    capLenStart = 0,
    capLenEnd = 0,
    capSteps = 4,
    hull = 0,
    slot = -1,
    material = 'body',
  } = opts;

  const all: Ring[] = [];
  const first = rings[0];
  const last = rings[rings.length - 1];

  const capRings = (r: Ring, dir: V3, capLen: number): Ring[] => {
    const c = centroid(r.pts);
    const out: Ring[] = [];
    for (let j = capSteps - 1; j >= 1; j--) {
      const phi = (j / capSteps) * (Math.PI / 2);
      const k = Math.cos(phi);
      const o = Math.sin(phi) * capLen;
      out.push({
        pts: r.pts.map((p) => addScaled(add(c, mul(sub(p, c), k)), dir, o)),
        w: r.w,
      });
    }
    return out;
  };

  let startPole: V3 | null = null;
  let endPole: V3 | null = null;

  if (capStart === 'round' && rings.length > 1) {
    const dir = norm(sub(centroid(first.pts), centroid(rings[1].pts)));
    all.push(...capRings(first, dir, capLenStart));
    startPole = addScaled(centroid(first.pts), dir, capLenStart);
  }
  all.push(...rings);
  if (capEnd === 'round' && rings.length > 1) {
    const dir = norm(sub(centroid(last.pts), centroid(rings[rings.length - 2].pts)));
    all.push(...capRings(last, dir, capLenEnd).reverse());
    endPole = addScaled(centroid(last.pts), dir, capLenEnd);
  }

  const positions: V3[] = [];
  const weights: Weights[] = [];
  const indices: number[] = [];
  const seg = first.pts.length;
  const ringStart: number[] = [];

  for (const r of all) {
    ringStart.push(positions.length);
    for (const p of r.pts) {
      positions.push(p);
      weights.push(resolveW(r.w, p));
    }
  }
  for (let k = 0; k < all.length - 1; k++) {
    const a0 = ringStart[k];
    const b0 = ringStart[k + 1];
    for (let i = 0; i < seg; i++) {
      const j = (i + 1) % seg;
      indices.push(a0 + i, a0 + j, b0 + i, a0 + j, b0 + j, b0 + i);
    }
  }
  if (capStart !== 'none') {
    const c = startPole ?? centroid(first.pts);
    const ci = positions.length;
    positions.push(c);
    weights.push(resolveW(first.w, c));
    const a0 = ringStart[0];
    for (let i = 0; i < seg; i++) indices.push(ci, a0 + ((i + 1) % seg), a0 + i);
  }
  if (capEnd !== 'none') {
    const c = endPole ?? centroid(last.pts);
    const ci = positions.length;
    positions.push(c);
    weights.push(resolveW(last.w, c));
    const b0 = ringStart[ringStart.length - 1];
    for (let i = 0; i < seg; i++) indices.push(ci, b0 + i, b0 + ((i + 1) % seg));
  }

  const part: Part = { name, material, slot, hull, positions, weights, indices };

  // 侧面四边形的绕序由「面法线是否背离截面中心」决定，封口与侧面保持同向。
  let score = 0;
  for (let k = 0; k < all.length - 1; k++) {
    const ca = centroid(all[k].pts);
    const cb = centroid(all[k + 1].pts);
    const mid = mul(add(ca, cb), 0.5);
    for (let i = 0; i < seg; i += Math.max(1, Math.floor(seg / 8))) {
      const j = (i + 1) % seg;
      const a = all[k].pts[i];
      const b = all[k].pts[j];
      const c = all[k + 1].pts[i];
      const n = cross(sub(b, a), sub(c, a));
      score += dot(n, sub(mul(add(add(a, b), c), 1 / 3), mid));
    }
  }
  if (score < 0) flipWinding(part);
  return part;
};

export const flipWinding = (part: Part): void => {
  const { indices } = part;
  for (let t = 0; t < indices.length; t += 3) {
    const tmp = indices[t + 1];
    indices[t + 1] = indices[t + 2];
    indices[t + 2] = tmp;
  }
};

/** 参数曲面片（开放曲面，材质双面渲染）。 */
export interface GridPoint {
  p: V3;
  w: Weights;
}

export const gridPart = (
  name: string,
  nu: number,
  nv: number,
  fn: (u: number, v: number) => GridPoint,
  opts: { hull?: number; slot?: number; material?: MaterialId; inside?: V3 } = {},
): Part => {
  const { hull = 0, slot = -1, material = 'body', inside } = opts;
  const positions: V3[] = [];
  const weights: Weights[] = [];
  const indices: number[] = [];
  for (let j = 0; j <= nv; j++) {
    for (let i = 0; i <= nu; i++) {
      const g = fn(i / nu, j / nv);
      positions.push(g.p);
      weights.push(g.w);
    }
  }
  const row = nu + 1;
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const a = j * row + i;
      const b = a + 1;
      const c = a + row;
      const d = c + 1;
      indices.push(a, b, c, b, d, c);
    }
  }
  const part: Part = { name, material, slot, hull, positions, weights, indices };
  if (inside) orientAgainst(part, inside);
  return part;
};

/** 让曲面片法线背离 inside 点。 */
export const orientAgainst = (part: Part, inside: V3): void => {
  let score = 0;
  const { positions, indices } = part;
  for (let t = 0; t < indices.length; t += 3) {
    const a = positions[indices[t]];
    const b = positions[indices[t + 1]];
    const c = positions[indices[t + 2]];
    const n = cross(sub(b, a), sub(c, a));
    const ctr = mul(add(add(a, b), c), 1 / 3);
    score += dot(n, sub(ctr, inside));
  }
  if (score < 0) flipWinding(part);
};

/** 带厚度的壳体：外表面 + 内表面 + 四周侧壁，描边外壳才能在任意角度成立。 */
export const shellPart = (
  name: string,
  nu: number,
  nv: number,
  fn: (u: number, v: number) => GridPoint,
  thickness: number | ((u: number, v: number) => number),
  opts: { hull?: number; slot?: number; material?: MaterialId; inside: V3 },
): Part => {
  const { hull = 0, slot = -1, material = 'body', inside } = opts;
  const row = nu + 1;
  const count = row * (nv + 1);
  const outer: V3[] = [];
  const inner: V3[] = [];
  const weights: Weights[] = [];
  const grid: GridPoint[] = [];
  for (let j = 0; j <= nv; j++) {
    for (let i = 0; i <= nu; i++) {
      const g = fn(i / nu, j / nv);
      grid.push(g);
      weights.push(g.w);
    }
  }
  const at = (i: number, j: number): V3 => grid[Math.min(nv, Math.max(0, j)) * row + Math.min(nu, Math.max(0, i))].p;
  const normals: V3[] = [];
  for (let j = 0; j <= nv; j++) {
    for (let i = 0; i <= nu; i++) {
      const du = sub(at(i + 1, j), at(i - 1, j));
      const dv = sub(at(i, j + 1), at(i, j - 1));
      let n = cross(du, dv);
      if (len(n) < 1e-10) n = sub(at(i, j), inside);
      n = norm(n);
      if (dot(n, sub(at(i, j), inside)) < 0) n = mul(n, -1);
      normals.push(n);
    }
  }
  for (let k = 0; k < count; k++) {
    const t = typeof thickness === 'function' ? thickness((k % row) / nu, Math.floor(k / row) / nv) : thickness;
    outer.push(grid[k].p);
    inner.push(addScaled(grid[k].p, normals[k], -t));
  }
  const positions = [...outer, ...inner];
  const allWeights = [...weights, ...weights];
  const indices: number[] = [];
  for (let j = 0; j < nv; j++) {
    for (let i = 0; i < nu; i++) {
      const a = j * row + i;
      const b = a + 1;
      const c = a + row;
      const d = c + 1;
      indices.push(a, b, c, b, d, c);
      indices.push(count + a, count + c, count + b, count + b, count + c, count + d);
    }
  }
  // 四周侧壁
  const border: number[] = [];
  for (let i = 0; i <= nu; i++) border.push(i);
  for (let j = 1; j <= nv; j++) border.push(j * row + nu);
  for (let i = nu - 1; i >= 0; i--) border.push(nv * row + i);
  for (let j = nv - 1; j >= 1; j--) border.push(j * row);
  for (let k = 0; k < border.length; k++) {
    const a = border[k];
    const b = border[(k + 1) % border.length];
    indices.push(a, count + a, b, b, count + a, count + b);
  }
  const part: Part = { name, material, slot, hull, positions, weights: allWeights, indices };
  // 外表面背离 inside 即可；内表面与侧壁已与外表面同向，翻转整体即可。
  let score = 0;
  for (let k = 0; k < count; k += Math.max(1, Math.floor(count / 24))) {
    const i = k % row;
    const j = Math.floor(k / row);
    const a = outer[k];
    const b = outer[Math.min(nv, j) * row + Math.min(nu, i + 1)];
    const c = outer[Math.min(nv, j + 1) * row + i];
    score += dot(cross(sub(b, a), sub(c, a)), sub(a, inside));
  }
  if (score < 0) flipWinding(part);
  return part;
};

/** 沿折线的细管，用于发丝线、衣褶线等显式边线。 */
export const tubePart = (
  name: string,
  path: Array<{ p: V3; w: Weights }>,
  radius: number | ((t: number) => number),
  opts: { sides?: number; slot?: number; material?: MaterialId } = {},
): Part => {
  const { sides = 4, slot = -1, material = 'edge' } = opts;
  const rings: Ring[] = [];
  let prevUp: V3 = [0, 1, 0];
  for (let k = 0; k < path.length; k++) {
    const p = path[k].p;
    const a = path[Math.max(0, k - 1)].p;
    const b = path[Math.min(path.length - 1, k + 1)].p;
    const t = norm(sub(b, a));
    let side = cross(t, prevUp);
    if (len(side) < 1e-5) side = cross(t, [1, 0, 0]);
    side = norm(side);
    const up = norm(cross(side, t));
    prevUp = up;
    const r = typeof radius === 'function' ? radius(k / (path.length - 1)) : radius;
    rings.push(superRing(p, side, up, r, r, sides, path[k].w));
  }
  return loftPart(name, rings, { capStart: 'flat', capEnd: 'flat', slot, material });
};

/** 平滑法线（面积加权）。重合顶点（例如曲面片的接缝）会合并法线，避免描边外壳在接缝处裂开。 */
export const computeNormals = (positions: V3[], indices: number[]): V3[] => {
  const raw: V3[] = positions.map(() => [0, 0, 0] as V3);
  for (let t = 0; t < indices.length; t += 3) {
    const ia = indices[t];
    const ib = indices[t + 1];
    const ic = indices[t + 2];
    const n = cross(sub(positions[ib], positions[ia]), sub(positions[ic], positions[ia]));
    for (const i of [ia, ib, ic]) raw[i] = add(raw[i], n);
  }
  const key = (p: V3): string =>
    `${Math.round(p[0] * 2e5)}_${Math.round(p[1] * 2e5)}_${Math.round(p[2] * 2e5)}`;
  const merged = new Map<string, V3>();
  for (let i = 0; i < positions.length; i++) {
    const k = key(positions[i]);
    merged.set(k, add(merged.get(k) ?? [0, 0, 0], raw[i]));
  }
  return positions.map((p, i) => {
    const n = merged.get(key(p)) ?? raw[i];
    return len(n) < 1e-12 ? [0, 1, 0] as V3 : norm(n);
  });
};

/** 镜像部件：x → -x，翻转绕序，骨骼名 _L ↔ _R，槽位 左臂 ↔ 右臂。 */
export const mirrorPart = (part: Part, name?: string): Part => {
  const swap = (b: string): string =>
    b.endsWith('_L') ? `${b.slice(0, -2)}_R` : b.endsWith('_R') ? `${b.slice(0, -2)}_L` : b;
  const swapSlot = (s: number): number => (s === 4 ? 5 : s === 5 ? 4 : s);
  const mirrored: Part = {
    name: name ?? part.name.replace(/_L$/, '_R'),
    material: part.material,
    slot: swapSlot(part.slot),
    slotFn: part.slotFn ? (p) => swapSlot(part.slotFn!([-p[0], p[1], p[2]])) : undefined,
    hull: part.hull,
    positions: part.positions.map((p) => [-p[0], p[1], p[2]] as V3),
    weights: part.weights.map((ws) => ws.map(([b, w]) => [swap(b), w] as [string, number])),
    indices: [...part.indices],
  };
  flipWinding(mirrored);
  return mirrored;
};

/** 顶点包围盒。 */
export const bounds = (positions: V3[]): { min: V3; max: V3 } => {
  const min: V3 = [Infinity, Infinity, Infinity];
  const max: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of positions) {
    for (let k = 0; k < 3; k++) {
      if (p[k] < min[k]) min[k] = p[k];
      if (p[k] > max[k]) max[k] = p[k];
    }
  }
  return { min, max };
};
