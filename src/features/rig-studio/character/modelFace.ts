import * as THREE from 'three';
import type { ModelCharacterId } from '../modelCharacters';

// Locate the blank face in bind space, before hair and head bones move.
// X is signed, Y is height, Z separates the face from the fringe (all in mm).
type Eye = [x: number, y: number, z: number];
interface Face {
  right: Eye;
  left: Eye;
  temple: number;
  chin: number;
}

const FACES: Record<ModelCharacterId, Face> = {
  deepseek: { right: [-55, 1667, 73], left: [47, 1667, 74], temple: 39, chin: 1575 },
  claude:   { right: [-48, 1709, 66], left: [51, 1712, 70], temple: 37, chin: 1610 },
  gpt:      { right: [-48, 1635, 85], left: [46, 1642, 86], temple: 34, chin: 1546 },
  gemini:   { right: [-49, 1646, 77], left: [61, 1653, 80], temple: 39, chin: 1553 },
  glm:      { right: [-54, 1686, 93], left: [38, 1692, 99], temple: 32, chin: 1602 },
  grok:     { right: [-43, 1644, 75], left: [44, 1649, 76], temple: 34, chin: 1558 },
  qwen:     { right: [-48, 1671, 94], left: [41, 1675, 98], temple: 32, chin: 1586 },
  kimi:     { right: [-64, 1684, 94], left: [35, 1700, 104], temple: 35, chin: 1606 },
  minimax:  { right: [-55, 1669, 108], left: [53, 1669, 108], temple: 37, chin: 1563 },
  doubao:   { right: [-64, 1675, 164], left: [70, 1672, 164], temple: 49, chin: 1546 },
};

const masks = /* glsl */ `
  varying vec3 vRest;
  uniform vec3 rightEye, leftEye;
  uniform float templeWidth, chin, forehead, hairMaterial, brooch, collarBase, fringeDepth;

  float faceMask() {
    vec3 eye = vRest.x < 0. ? rightEye : leftEye;
    float dy = vRest.y - eye.y;
    float side = abs(vRest.x) / (abs(eye.x) + templeWidth);
    float depth = vRest.z - eye.z + (abs(vRest.x) - abs(eye.x)) * .32;
    float jaw = vRest.y - chin - 52. * side * side;
    // Never use the painted features to shade the eye sockets. Only let
    // forward strands of the fringe and side locks break the silhouette.
    float nose = (1. - smoothstep(.25, .7, side)) * smoothstep(0., 18., -dy);
    float fringe = smoothstep(fringeDepth, fringeDepth + 2., depth - .15 * max(0., dy) - 44. * nose);
    return (1. - hairMaterial)
         * (1. - smoothstep(.98, 1.02, side))
         * (1. - smoothstep(forehead - 3., forehead, dy + 43. * side * side))
         * smoothstep(-2., 1., jaw)
         * smoothstep(.34, .46, vRest.z / eye.z)
         * (1. - fringe);
  }
`;

// The atlas is only a selection mask. Light an unpainted maquette and keep
// the final palette independent of the original hair colour and fabric print.
export function bindSilhouetteMaterials(root: THREE.Group, id: ModelCharacterId) {
  const face = FACES[id];
  root.updateMatrixWorld(true);
  root.traverse((mesh) => {
    if (!(mesh instanceof THREE.Mesh)) return;
    const rest = mesh.matrixWorld.clone();
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (!(material instanceof THREE.MeshStandardMaterial)) continue;
      material.onBeforeCompile = (shader) => {
        Object.assign(shader.uniforms, {
          restToStage: { value: rest },
          rightEye: { value: new THREE.Vector3(...face.right) },
          leftEye: { value: new THREE.Vector3(...face.left) },
          templeWidth: { value: face.temple },
          chin: { value: face.chin },
          collarBase: { value: id === 'doubao' ? 1440 : id === 'gemini' || id === 'grok' ? 1426 : 1325 },
          // Keep pale-on-pale pendants readable at full length.
          brooch: { value: id === 'gpt' ? 1457 : id === 'qwen' ? 1450 : 0 },
          // Claude's raised brow sits 20 mm ahead of the eye sockets.
          fringeDepth: { value: id === 'claude' ? 22 : 18 },
          forehead: { value: id === 'doubao' ? 150 : 65 },
          hairMaterial: { value: /hair/i.test(material.name) ? 1 : 0 },
        });
        shader.vertexShader = 'uniform mat4 restToStage; varying vec3 vRest;\n' + shader.vertexShader
          .replace('#include <begin_vertex>', `
            #include <begin_vertex>
            vRest = (restToStage * vec4(position, 1.)).xyz * 1000.;
          `);
        shader.fragmentShader = masks + shader.fragmentShader
          .replace('#include <color_fragment>', `
            #include <color_fragment>
            vec3 paint = diffuseColor.rgb;
            #ifdef USE_MAP
              // A coarser mip removes printed seams from the inlay mask.
              paint = textureLod(map, vMapUv, 1.6).rgb;
            #endif
            diffuseColor.rgb = vec3(.76);
          `)
          .replace('#include <opaque_fragment>', `
            float face = faceMask();
            float y = vRest.y;
            float x = abs(vRest.x);
            float hair = max(hairMaterial, smoothstep(chin - 72., chin + 12., y));
            float light = smoothstep(.32, 1.1, dot(outgoingLight, vec3(.299, .587, .114)));
            float grazing = 1. - abs(dot(normal, normalize(vViewPosition)));
            // Limit dark accents to the collar, chest ornament and waist.
            float maximum = max(paint.r, max(paint.g, paint.b));
            float minimum = min(paint.r, min(paint.g, paint.b));
            float dark = 1. - smoothstep(.12, .16, maximum);
            float accent = 1. - smoothstep(.18, .26, minimum / max(.01, maximum));
            float neckline = collarBase + (collarBase > 1430. ? .52 * x : 0.);
            float neck = (1. - smoothstep(70., 74., x))
                       * smoothstep(neckline, neckline + 4., y)
                       * (1. - smoothstep(chin - 10., chin, y));
            float belt = (1. - smoothstep(51., 54., abs(y - 1050.) + .08 * x))
                       * (1. - smoothstep(160., 164., x));
            float trim = max(dark * belt, max(dark, accent) * neck) * step(12., vRest.z);
            float jewel = abs(y - brooch) + 1.24 * x;
            if (brooch > 0. && vRest.z > 54.) {
              trim = max(trim, (1. - smoothstep(33., 35., jewel)) * smoothstep(6., 8., jewel));
            }
            trim *= 1. - hairMaterial;
            float value = .37 + .15 * light + .12 * smoothstep(750., 1600., y);
            value += .08 * smoothstep(.42, .64, light);
            value = mix(value, .68 + .19 * light, hair);
            value += .16 * smoothstep(.72, .95, grazing);
            // Store relative view depth to trace overlaps (hand, sleeve, hair)
            // without outlining the small folds or the nose.
            float depth = vViewPosition.z + (viewMatrix * vec4(0., 1.32, 0., 1.)).z;
            outgoingLight = vec3(value, max(face, .94 * trim), .5 + depth * .45);
            #include <opaque_fragment>
          `);
      };
    }
  });
}
