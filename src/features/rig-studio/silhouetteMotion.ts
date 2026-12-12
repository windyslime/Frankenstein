import hub from '../../assets/rig-poses/hub.webp';
import presets from '../../assets/rig-poses/presets.webp';
import head from '../../assets/rig-poses/head.webp';
import eyes from '../../assets/rig-poses/eyes.webp';
import chest from '../../assets/rig-poses/chest.webp';
import arms from '../../assets/rig-poses/arms.webp';
import torso from '../../assets/rig-poses/torso.webp';
import verify from '../../assets/rig-poses/verify-gold.webp';
import type { AnatomicalSlotId } from '../../types/domain';

export type RigStage = 'hub' | 'presets' | 'configure';
export type CameraShotId = 'hub' | 'presets' | AnatomicalSlotId;
export type TransitionDir = 'forward' | 'backward' | 'up' | 'down';

type Point = readonly [x: number, y: number];

interface SilhouetteShot {
  src: string;
  label: string;
  center: Point;
  height: number;
  maxWidth: number;
  joint: Point;
  displacement: Point;
  mirror?: boolean;
}

// Joint coordinates are measured on the cropped Gemini illustrations.
export const SILHOUETTE_SHOTS: Record<CameraShotId, SilhouetteShot> = {
  hub: { src: hub, label: '全身 · 伫立', center: [.30, .54], height: .81, maxWidth: .36, joint: [.91, .21], displacement: [.03, .11] },
  presets: { src: presets, label: '全身 · 伸手', center: [.73, .53], height: .76, maxWidth: .50, joint: [.22, .18], displacement: [.12, .09] },
  head: { src: head, label: '头部特写 · 决策', center: [.44, .53], height: .69, maxWidth: .40, joint: [.22, .37], displacement: [-.055, .16] },
  eyes: { src: eyes, label: '侧脸特写 · 监督', center: [.44, .53], height: .69, maxWidth: .38, joint: [.22, .55], displacement: [.05, .115] },
  throat: { src: eyes, label: '摊掌 · 追问', center: [.43, .49], height: .74, maxWidth: .37, joint: [.22, .55], displacement: [-.06, .12] },
  chest: { src: chest, label: '上身近景 · 规划', center: [.44, .54], height: .72, maxWidth: .40, joint: [.74, .35], displacement: [.065, .13] },
  right_arm: { src: arms, label: '伸手 · 主执行', center: [.45, .54], height: .72, maxWidth: .44, joint: [.19, .16], displacement: [.145, .085] },
  left_arm: { src: arms, label: '分掌 · 并行执行', center: [.43, .55], height: .74, maxWidth: .43, joint: [.19, .16], displacement: [.145, .09], mirror: true },
  torso: { src: torso, label: '抱臂 · 审查', center: [.44, .55], height: .78, maxWidth: .36, joint: [.64, .29], displacement: [.015, .07] },
  legs: { src: verify, label: '展臂 · 核验', center: [.42, .54], height: .72, maxWidth: .40, joint: [.74, .35], displacement: [.065, .13] },
};

export interface SilhouetteLayer {
  id: CameraShotId;
  opacity: number;
  drift: number;
  push: number;
  gesture: number;
}

export function stillSilhouette(id: CameraShotId): SilhouetteLayer {
  return { id, opacity: 1, drift: 0, push: 0, gesture: 0 };
}

function smoothstep(start: number, end: number, progress: number) {
  const t = Math.min(1, Math.max(0, (progress - start) / (end - start)));
  return t * t * (3 - 2 * t);
}

function mix(from: number, to: number, progress: number) {
  return from + (to - from) * progress;
}

/** Start from the composited frame, including any artwork still visible from a previous switch. */
export function sampleSilhouette(
  from: readonly SilhouetteLayer[],
  to: CameraShotId,
  progress: number,
  direction: number,
): SilhouetteLayer[] {
  if (progress >= 1) return [stillSilhouette(to)];

  const weight = smoothstep(.19, .54, progress);
  const camera = smoothstep(.11, .93, progress);
  const action = smoothstep(0, .66, progress);
  const overshoot = Math.sin(Math.PI * smoothstep(.6, 1, progress)) * .055;
  const target = from.find(({ id }) => id === to) ?? {
    id: to,
    opacity: 0,
    drift: direction,
    push: -.13,
    gesture: 1,
  };

  return [
    ...from.filter(({ id, opacity }) => id !== to && opacity > 0).map((layer) => ({
      ...layer,
      opacity: layer.opacity * (1 - weight),
      drift: mix(layer.drift, -direction, camera),
      push: mix(layer.push, .14, camera),
      gesture: mix(layer.gesture, -.64, action),
    })),
    {
      id: to,
      opacity: mix(target.opacity, 1, weight),
      drift: mix(target.drift, 0, camera),
      push: mix(target.push, 0, camera),
      gesture: mix(target.gesture, 0, action) - overshoot,
    },
  ];
}
