// 角色生成器 · 形体函数
// 头、躯干、下摆、头发都用「高度 y + 绕轴角 θ」的参数曲面描述，θ=0 为正前方，θ=90° 为角色左侧。

import { DEG, V3, addScaled, clamp, cross, norm, smoothstep, sub, superPolar } from './math';
import { MALE_PROFILE, VariantProfile } from './variants';

export const createShapes = (profile: VariantProfile = MALE_PROFILE) => {
  const { body, torsoProfile, skirtProfile, headProfile, faceBump, hairProfile, hairlineDeg } = profile;

  const torsoPoint = (y: number, theta: number): V3 => {
    const { w, f, b, n } = torsoProfile(y);
    const cs = Math.cos(theta);
    const sn = Math.sin(theta);
    const r = superPolar(sn, cs, w, cs >= 0 ? f : b, n);
    return [r * sn, y, r * cs];
  };

  const skirtPoint = (y: number, theta: number): V3 => {
    const { w, f, b } = skirtProfile(y);
    const cs = Math.cos(theta);
    const sn = Math.sin(theta);
    const r = superPolar(sn, cs, w, cs >= 0 ? f : b, 2.3);
    return [r * sn, y, r * cs];
  };

  const headPoint = (y: number, theta: number): V3 => {
    const { f, b, w } = headProfile(y);
    const cs = Math.cos(theta);
    const sn = Math.sin(theta);
    const rw = Math.max(1e-5, Math.abs(w));
    const rz = Math.max(1e-5, cs >= 0 ? Math.abs(f) : Math.abs(b));
    const r = superPolar(sn, cs, rw, rz, y > body.chinY + 0.085 ? 2.25 : 2.0);
    let x = r * sn;
    let z = r * cs;
    if (cs > 0) {
      const bump = faceBump(y);
      // 下颌：越靠近下巴，正面越窄；女版收尖更柔美。
      const jawFactor = profile.id === 'female' ? 0.48 : 0.42;
      const taper = jawFactor * smoothstep(body.chinY + 0.085, body.chinY, y);
      x *= 1 - taper * cs * cs;
      const noseW = 0.0105 + 0.004 * smoothstep(body.eyeY - 0.02, body.eyeY - 0.05, y);
      const g = (s: number): number => Math.exp(-(x * x) / (s * s));
      const eye =
        (profile.faceless ? 0.003 : 0.007) *
        Math.exp(-Math.pow((Math.abs(x) - 0.03) / 0.015, 2)) *
        Math.exp(-Math.pow((y - body.eyeY) / 0.011, 2));
      z += bump.nose * g(noseW) + bump.lips * g(0.019) + bump.chin * g(0.026) + bump.brow * g(0.05) - eye;
    }
    return [x, y, z];
  };

  const hairSurface = (y: number, theta: number): V3 => {
    const { f, b, w } = hairProfile(y);
    const cs = Math.cos(theta);
    const sn = Math.sin(theta);
    const rw = Math.max(1e-5, Math.abs(w));
    const rz = Math.max(1e-5, cs >= 0 ? Math.abs(f) : Math.abs(b));
    const r = superPolar(sn, cs, rw, rz, 2.2);
    // 女版中分顶部发缝微凹
    let yAdj = y;
    if (profile.longHair && y > body.vertexY - 0.01 && cs > -0.2) {
      const partDip = 0.008 * Math.exp(-Math.pow(sn / 0.14, 2)) * smoothstep(body.vertexY - 0.01, profile.hairTopY, y);
      yAdj -= partDip;
    }
    return [r * sn, yAdj, r * cs];
  };

  /** 头发曲面：发际线以内为头发外轮廓，发际线附近逐渐沉入头皮。 */
  const hairPoint = (y: number, theta: number): V3 => {
    const outer = hairSurface(y, theta);
    const start = hairlineDeg(y) * DEG;
    if (start <= 0) return outer;
    const tn = Math.atan2(Math.sin(theta), Math.cos(theta));
    const d = Math.abs(Math.abs(tn) - start);
    const k = smoothstep(0, 20 * DEG, d);
    if (k >= 1) return outer;
    const base = headPoint(Math.min(y, body.vertexY - 0.002), theta);
    const inward = norm([base[0], 0, base[2]]);
    const sunk = addScaled(base, inward, -0.009);
    return [
      sunk[0] + (outer[0] - sunk[0]) * k,
      sunk[1] + (outer[1] - sunk[1]) * k,
      sunk[2] + (outer[2] - sunk[2]) * k,
    ];
  };

  const torsoFrontZ = (x: number, y: number): number => {
    const { w, f, n } = torsoProfile(y);
    const r = clamp(Math.abs(x) / w, 0, 0.999);
    return f * Math.pow(1 - Math.pow(r, n), 1 / n);
  };

  return { torsoPoint, skirtPoint, headPoint, hairSurface, hairPoint, torsoFrontZ };
};

/** 曲面外法线（数值差分）。 */
export const surfaceNormal = (
  fn: (y: number, theta: number) => V3,
  y: number,
  theta: number,
  axis: V3 = [0, y, 0],
): V3 => {
  const dy = 0.002;
  const dt = 0.01;
  const p = fn(y, theta);
  const py = sub(fn(y + dy, theta), fn(y - dy, theta));
  const pt = sub(fn(y, theta + dt), fn(y, theta - dt));
  let n = norm(cross(pt, py));
  if (n[0] * (p[0] - axis[0]) + n[2] * (p[2] - axis[2]) < 0) n = [-n[0], -n[1], -n[2]];
  return n;
};

/** 曲面上浮起 lift 的点（用于显式边线）。 */
export const lifted = (
  fn: (y: number, theta: number) => V3,
  y: number,
  theta: number,
  lift: number,
): V3 => addScaled(fn(y, theta), surfaceNormal(fn, y, theta), lift);

/** 把 x 坐标反解为正面曲面上的 θ（正面半区）。 */
export const thetaAtX = (fn: (y: number, theta: number) => V3, y: number, x: number): number => {
  let lo = 0;
  let hi = Math.PI / 2;
  const sign = x < 0 ? -1 : 1;
  for (let i = 0; i < 28; i++) {
    const mid = (lo + hi) / 2;
    if (fn(y, mid)[0] < Math.abs(x)) lo = mid;
    else hi = mid;
  }
  return sign * clamp((lo + hi) / 2, 0, Math.PI / 2);
};

// 默认男版导出（向后兼容）
const defaultShapes = createShapes(MALE_PROFILE);
export const { torsoPoint, skirtPoint, headPoint, hairSurface, hairPoint, torsoFrontZ } = defaultShapes;
