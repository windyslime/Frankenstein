// 角色生成器 · 数学基础
// 约定：Y 向上，角色面向 +Z，角色左侧为 +X，单位米；四元数顺序 [x, y, z, w]。

export type V3 = [number, number, number];
export type Quat = [number, number, number, number];

export const DEG = Math.PI / 180;

export const v3 = (x = 0, y = 0, z = 0): V3 => [x, y, z];
export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const mul = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
export const addScaled = (a: V3, b: V3, s: number): V3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
export const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const len = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
export const norm = (a: V3): V3 => {
  const l = len(a);
  return l < 1e-9 ? [0, 0, 0] : [a[0] / l, a[1] / l, a[2] / l];
};
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
export const lerp3 = (a: V3, b: V3, t: number): V3 => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
export const clamp = (x: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, x));
export const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
/** 带符号幂，用于超椭圆截面。 */
export const spow = (v: number, e: number): number => Math.sign(v) * Math.pow(Math.abs(v), e);

/**
 * 超椭圆 |x/a|^n + |y/b|^n = 1 在方向 (dx, dy) 上的极径。
 * 用极角参数化而不是 sgn·|cos|^(2/n)：后者在轴点（dx=0 或 dy=0）处导数无穷，
 * 曲面上会出现一条尖脊，描边外壳沿法线外扩时会在那里裂开露出背景。
 */
export const superPolar = (dx: number, dy: number, a: number, b: number, n: number): number => {
  const d = Math.pow(Math.pow(Math.abs(dx) / a, n) + Math.pow(Math.abs(dy) / b, n), 1 / n);
  return d < 1e-12 ? 0 : 1 / d;
};

// ---------- 四元数 ----------
export const qIdent = (): Quat => [0, 0, 0, 1];

export const qAxisAngle = (axis: V3, deg: number): Quat => {
  const a = norm(axis);
  const h = (deg * DEG) / 2;
  const s = Math.sin(h);
  return [a[0] * s, a[1] * s, a[2] * s, Math.cos(h)];
};

export const qMul = (a: Quat, b: Quat): Quat => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2],
];

export const qConj = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];

export const qNorm = (q: Quat): Quat => {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
};

export const qRotate = (q: Quat, v: V3): V3 => {
  const [x, y, z, w] = q;
  const ix = w * v[0] + y * v[2] - z * v[1];
  const iy = w * v[1] + z * v[0] - x * v[2];
  const iz = w * v[2] + x * v[1] - y * v[0];
  const iw = -x * v[0] - y * v[1] - z * v[2];
  return [
    ix * w + iw * -x + iy * -z - iz * -y,
    iy * w + iw * -y + iz * -x - ix * -z,
    iz * w + iw * -z + ix * -y - iy * -x,
  ];
};

/**
 * 欧拉角（度）：先绕 Y（偏航，向角色左侧为正），再绕 X（俯仰，向前为正），再绕 Z（侧倾，左肩抬起为正）。
 * 结果为 R = Ry · Rx · Rz。
 */
export const qEuler = (pitch: number, yaw: number, roll: number): Quat =>
  qNorm(qMul(qMul(qAxisAngle([0, 1, 0], yaw), qAxisAngle([1, 0, 0], pitch)), qAxisAngle([0, 0, 1], roll)));

/** 由正交基（列向量 x, y, z）构造四元数。 */
export const qFromBasis = (x: V3, y: V3, z: V3): Quat => {
  const m00 = x[0], m10 = x[1], m20 = x[2];
  const m01 = y[0], m11 = y[1], m21 = y[2];
  const m02 = z[0], m12 = z[1], m22 = z[2];
  const tr = m00 + m11 + m22;
  let q: Quat;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    q = [(m21 - m12) / s, (m02 - m20) / s, (m10 - m01) / s, 0.25 * s];
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
  }
  return qNorm(q);
};

/** 以 primary 为主轴、secondary 为副轴（会被正交化）的坐标系。 */
export const frameQuat = (primary: V3, secondary: V3): Quat => {
  const y = norm(primary);
  let x = cross(secondary, y);
  if (len(x) < 1e-6) x = cross(Math.abs(y[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0], y);
  x = norm(x);
  const z = cross(x, y);
  return qFromBasis(x, y, z);
};

export const qSlerp = (a: Quat, b: Quat, t: number): Quat => {
  let [bx, by, bz, bw] = b;
  let cos = a[0] * bx + a[1] * by + a[2] * bz + a[3] * bw;
  if (cos < 0) {
    cos = -cos;
    bx = -bx; by = -by; bz = -bz; bw = -bw;
  }
  if (cos > 0.9995) {
    return qNorm([lerp(a[0], bx, t), lerp(a[1], by, t), lerp(a[2], bz, t), lerp(a[3], bw, t)]);
  }
  const th = Math.acos(cos);
  const s = Math.sin(th);
  const wa = Math.sin((1 - t) * th) / s;
  const wb = Math.sin(t * th) / s;
  return [a[0] * wa + bx * wb, a[1] * wa + by * wb, a[2] * wa + bz * wb, a[3] * wa + bw * wb];
};

/** 把四元数序列化为 glTF 需要的 [x, y, z, w]。 */
export const qArr = (q: Quat): [number, number, number, number] => [q[0], q[1], q[2], q[3]];

// ---------- 缓动 ----------
export type Ease = 'linear' | 'in' | 'out' | 'inOut' | 'outBack' | 'outSoft';

export const applyEase = (e: Ease, t: number): number => {
  const x = clamp(t, 0, 1);
  switch (e) {
    case 'linear': return x;
    case 'in': return x * x * x;
    case 'out': return 1 - Math.pow(1 - x, 3);
    case 'inOut': return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
    case 'outBack': {
      const c1 = 1.15;
      const c3 = c1 + 1;
      return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
    }
    case 'outSoft': return 1 - Math.pow(1 - x, 2);
  }
};

// ---------- 插值曲线 ----------
/** 单调三次（Catmull-Rom 切线限制为单调），用于轮廓曲线，避免过冲。 */
export const curve = (pts: Array<[number, number]>): ((x: number) => number) => {
  const n = pts.length;
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const d: number[] = [];
  for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]));
  const m: number[] = new Array(n).fill(0);
  m[0] = d[0];
  m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / d[i];
      const b = m[i + 1] / d[i];
      const s = a * a + b * b;
      if (s > 9) {
        const t = 3 / Math.sqrt(s);
        m[i] = t * a * d[i];
        m[i + 1] = t * b * d[i];
      }
    }
  }
  return (x: number): number => {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[n - 1]) return ys[n - 1];
    let i = 0;
    while (i < n - 2 && x > xs[i + 1]) i++;
    const h = xs[i + 1] - xs[i];
    const t = (x - xs[i]) / h;
    const t2 = t * t;
    const t3 = t2 * t;
    return (
      (2 * t3 - 3 * t2 + 1) * ys[i] +
      (t3 - 2 * t2 + t) * h * m[i] +
      (-2 * t3 + 3 * t2) * ys[i + 1] +
      (t3 - t2) * h * m[i + 1]
    );
  };
};

/** 周期曲线：控制点覆盖 [0, period]，用于绕轴的角度函数。 */
export const periodicCurve = (pts: Array<[number, number]>, period: number): ((x: number) => number) => {
  const f = curve(pts);
  return (x: number): number => {
    const k = Math.floor(x / period);
    return f(x - k * period);
  };
};
