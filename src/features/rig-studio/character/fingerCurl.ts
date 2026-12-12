import * as THREE from 'three';
import type { ModelCharacterId } from '../modelCharacters';
import type { ModelRig } from './modelRig';

// In the forearm frame, measured in mm on the normalized 1.9 m models.
// The knuckle row, palm depth and roll vary even when the wrists coincide.
const PALMS: Record<ModelCharacterId, [knuckle: number, depth: number, roll: number]> = {
  deepseek: [101, -7, .32], claude: [83, -19, .48], gpt: [99, -20, .25],
  gemini: [101, -20, .32], glm: [91, 2, .29], grok: [86, -42, .34],
  qwen: [89, 6, .38], kimi: [92, -14, .39], minimax: [95, -3, .38], doubao: [94, 13, .36],
};

// Build one hand-only blend shape before skinning. This also works on the
// imported skeleton and preserves the bind pose, UV seams and glove geometry.
export function bindFingerCurl(root: THREE.Group, rig: ModelRig, id: ModelCharacterId) {
  const [knuckle, depth, roll] = PALMS[id];
  const hands = (['L', 'R'] as const).map(side => {
    const hand = rig[`hand_${side}`];
    const wrist = hand.getWorldPosition(new THREE.Vector3());
    const axis = wrist.clone().sub(rig[`forearm_${side}`].getWorldPosition(new THREE.Vector3())).normalize();
    const inward = new THREE.Vector3(axis.y, -axis.x, 0).normalize();
    if (side === 'R') inward.negate();
    const across = inward.clone().cross(axis);
    if (side === 'R') across.negate();
    const palm = inward.clone().addScaledVector(across, roll).normalize();
    return { hand, wrist, axis, across, inward, palm };
  });

  const targets: { influences: number[]; index: number }[] = [];
  root.traverse(mesh => {
    if (!(mesh instanceof THREE.SkinnedMesh)) return;
    const { geometry, skeleton } = mesh;
    const hinges = [[56, .29], [32, .53], [0, .34]];
    const { position, skinIndex, skinWeight } = geometry.attributes;
    const handBones = new Set<number>();
    for (const { hand } of hands) hand.traverse(node => {
      if (node instanceof THREE.Bone) handBones.add(skeleton.bones.indexOf(node));
    });
    const delta = new THREE.Vector3();
    const local = new THREE.Matrix3().setFromMatrix4(mesh.matrixWorld).invert();
    const point = new THREE.Vector3();
    let offsets: Float32Array | undefined;
    for (let i = 0; i < position.count; i++) {
      let weight = 0;
      for (let j = 0; j < 4; j++) {
        if (handBones.has(skinIndex.getComponent(i, j))) weight += skinWeight.getComponent(i, j);
      }
      if (weight < .5) continue;
      point.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld);
      const { wrist, axis, across, inward, palm } = hands[point.x > 0 ? 0 : 1];
      point.sub(wrist).multiplyScalar(1000);
      const along = point.dot(axis);
      const lateral = point.dot(across);
      const height = point.dot(inward) - depth;
      if (along < knuckle - 16 || along > 230 || Math.abs(lateral) > 110) continue;

      // Thumb is on the raised, radial side of the palm. Keep the webbing
      // still, while the little and ring fingers flex more than the index.
      const thumb = THREE.MathUtils.smoothstep(lateral, 12, 40) * THREE.MathUtils.smoothstep(height, 2, 33);
      const curl = (1 - thumb) * (.65 + .42 * THREE.MathUtils.smoothstep(-lateral, 0, 65));
      const base = knuckle - 10 * THREE.MathUtils.smoothstep(-lateral, 32, 65);
      let x = along;
      let y = (height + roll * (lateral + 18)) / Math.hypot(1, roll);
      const initialY = y;
      // Rotate from fingertip to base so each hinge inherits its parent's turn.
      for (const [offset, angle] of hinges) {
        const joint = base + offset;
        const a = angle * curl * THREE.MathUtils.smoothstep(along - joint, -11, 12);
        const c = Math.cos(a), s = Math.sin(a);
        const dx = x - joint;
        x = joint + dx * c - y * s;
        y = dx * s + y * c;
      }
      // Close the wide bind-pose fan just past the knuckles without welding the tips.
      const fan = -.25 * (lateral + 21) * (1 - thumb) * THREE.MathUtils.smoothstep(along, base, base + 70);
      const lift = thumb * THREE.MathUtils.smoothstep(along, 58, 125);
      delta.copy(axis).multiplyScalar(x - along - 17 * lift).addScaledVector(palm, y - initialY)
        .addScaledVector(across, fan + 26 * lift)
        .multiplyScalar(.001).applyMatrix3(local);
      offsets ??= new Float32Array(position.count * 3);
      delta.toArray(offsets, i * 3);
    }
    if (!offsets) return;
    geometry.morphTargetsRelative = true;
    const shapes = geometry.morphAttributes.position ??= [];
    const shape = new THREE.BufferAttribute(offsets, 3);
    shape.name = 'fingerCurl';
    const index = shapes.push(shape) - 1;
    mesh.updateMorphTargets();
    targets.push({ influences: mesh.morphTargetInfluences!, index });
  });
  return (amount: number) => {
    for (const target of targets) target.influences[target.index] = amount;
  };
}
