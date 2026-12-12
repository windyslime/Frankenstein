import * as THREE from 'three';
import type { ModelCharacterId } from '../modelCharacters';

// The eyes are painted directly into the atlas, with no eyelid bones or
// morphs. Measure each pair on the normalized 1.9 m model, before skinning.
// X is signed, Y is height, Z separates the face from the fringe (all in mm).
type Eye = [x: number, y: number, z: number];
interface Face {
  right: Eye;
  left: Eye;
  radii: [horizontal: number, vertical: number];
  skin: number;
  lash: number;
  chin: number;
}

const FACES: Record<ModelCharacterId, Face> = {
  deepseek: { right: [-55, 1667, 73], left: [47, 1667, 74], radii: [30, 19], skin: 0xfbeae7, lash: 0x412b38, chin: 1575 },
  claude:   { right: [-48, 1709, 66], left: [51, 1712, 70], radii: [29, 19], skin: 0xfce3db, lash: 0x6b2923, chin: 1610 },
  gpt:      { right: [-48, 1635, 85], left: [46, 1642, 86], radii: [26, 17], skin: 0xf5e5e6, lash: 0x68435e, chin: 1546 },
  gemini:   { right: [-49, 1646, 77], left: [61, 1653, 80], radii: [30, 20], skin: 0xfbdedc, lash: 0x301430, chin: 1553 },
  glm:      { right: [-54, 1686, 93], left: [38, 1692, 99], radii: [25, 17], skin: 0xf6e5e9, lash: 0x392b3b, chin: 1602 },
  grok:     { right: [-43, 1644, 75], left: [44, 1649, 76], radii: [26, 16], skin: 0xf5dcd1, lash: 0x493335, chin: 1558 },
  qwen:     { right: [-48, 1671, 94], left: [41, 1675, 98], radii: [25, 18], skin: 0xf5e4e5, lash: 0x39304c, chin: 1586 },
  kimi:     { right: [-64, 1684, 94], left: [35, 1700, 104], radii: [27, 17], skin: 0xfbecef, lash: 0x582d44, chin: 1606 },
  minimax:  { right: [-55, 1669, 108], left: [53, 1669, 108], radii: [29, 19], skin: 0xffded2, lash: 0x531517, chin: 1563 },
  doubao:   { right: [-64, 1675, 164], left: [70, 1672, 164], radii: [38, 24], skin: 0xf4cdbf, lash: 0x281a1b, chin: 1546 },
};

export class Blink {
  value = 0;
  private time = -2.25;

  update(dt: number, reduced: boolean) {
    if (reduced) {
      this.value = 0;
      this.time = -2.25;
      return;
    }
    this.time += dt;
    // Quick close, a short contact, then a slower release.
    if (this.time > .27) this.time = -2.8 - Math.random() * 2.5;
    this.value = THREE.MathUtils.smoothstep(this.time, 0, .09)
      * (1 - THREE.MathUtils.smoothstep(this.time, .125, .27));
  }
}

const faceShader = /* glsl */ `
  varying vec3 vRest;
  uniform vec3 rightEye, leftEye, lidColor, lashColor;
  uniform vec2 eyeRadii;
  uniform float blink, chin, forehead;

  float eyeDepthMask(float depth) {
    return smoothstep(-51.0, -32.0, depth) * (1.0 - smoothstep(14.0, 21.0, depth));
  }

  // Shade the lids on the curved face itself. This remains attached through
  // head turns and is occluded by hair like the original painted eyes.
  vec3 eyelids(vec3 paint, out float lid) {
    vec3 eye = vRest.x < 0.0 ? rightEye : leftEye;
    vec2 p = (vRest.xy - eye.xy) / eyeRadii;
    p.x *= sign(eye.x);
    float depth = vRest.z - eye.z + 0.32 * p.x * eyeRadii.x;
    float curve = p.x * p.x;
    float corner = smoothstep(0.5, 1.0, p.x);
    float outline = length(p * vec2(0.97 - 0.17 * corner, 0.89));
    float mask = (1.0 - smoothstep(0.95, 1.23, outline))
               * (1.0 - smoothstep(0.95, 1.25, p.y + 0.36 * curve - 0.13 * p.x))
               * eyeDepthMask(depth)
               * smoothstep(0.0, 0.22, blink);
    float closed = -0.49 + 0.32 * curve + 0.07 * p.x + 0.08 * corner;
    float upper = mix(0.68 - 0.59 * curve + 0.15 * p.x, closed, blink);
    float lower = mix(-1.1 + 0.65 * curve, closed, blink);
    float aa = max(0.035, fwidth(p.y) * 0.55);
    float cover = smoothstep(-aa, aa, max(p.y - upper, lower - p.y));
    vec3 skin = lidColor * mix(vec3(0.91, 0.79, 0.8), vec3(1.0), smoothstep(0.0, 1.1, abs(p.y - upper)));
    float width = 0.095 * (1.0 - 0.6 * curve + 0.42 * p.x);
    float line = (1.0 - smoothstep(width - aa, width + aa, abs(p.y - upper)))
               * (1.0 - smoothstep(0.86, 1.06, abs(p.x) - 0.08 * corner));
    lid = mask * max(cover, line);
    return mix(paint, mix(mix(paint, skin, cover), lashColor, line), mask);
  }
`;

export function bindFace(root: THREE.Group, id: ModelCharacterId) {
  const blink = new Blink();
  const face = FACES[id];
  root.updateMatrixWorld(true);
  root.traverse((mesh) => {
    if (!(mesh instanceof THREE.Mesh)) return;
    const rest = mesh.matrixWorld.clone();
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (!(material instanceof THREE.MeshStandardMaterial)) continue;
      material.onBeforeCompile = (shader) => {
        Object.assign(shader.uniforms, {
          restToStage: { value: rest }, blink,
          rightEye: { value: new THREE.Vector3(...face.right) },
          leftEye: { value: new THREE.Vector3(...face.left) },
          eyeRadii: { value: new THREE.Vector2(...face.radii) },
          chin: { value: face.chin },
          forehead: { value: id === 'doubao' ? 150 : 65 },
          lidColor: { value: new THREE.Color(face.skin) },
          lashColor: { value: new THREE.Color(face.lash) },
        });
        shader.vertexShader = 'uniform mat4 restToStage; varying vec3 vRest;\n' + shader.vertexShader
          .replace('#include <begin_vertex>', `
            #include <begin_vertex>
            vRest = (restToStage * vec4(position, 1.0)).xyz * 1000.0;
          `);
        shader.fragmentShader = faceShader + shader.fragmentShader
          .replace('#include <color_fragment>', `
            #include <color_fragment>
            float lid = 0.0;
            if (blink > 0.0) diffuseColor.rgb = eyelids(diffuseColor.rgb, lid);
            // Soften the baked red under-chin shadow without tinting collars.
            float neck = (1.0 - smoothstep(25.0, 48.0, abs(vRest.x)))
                       * (1.0 - smoothstep(15.0, 42.0, abs(vRest.y - chin)))
                       * smoothstep(0.48, 0.83, diffuseColor.r)
                       * smoothstep(0.06, 0.22, diffuseColor.r - diffuseColor.g);
            diffuseColor.rgb = mix(diffuseColor.rgb, lidColor, 0.34 * neck);
          `)
          .replace('#include <opaque_fragment>', `
            // Keep some warm bounce on the jaw and in the sculpted eye sockets.
            float face = (1.0 - smoothstep(60.0, 94.0, abs(vRest.x)))
                       * smoothstep(chin - 32.0, chin + 6.0, vRest.y)
                       * (1.0 - smoothstep(leftEye.y + 15.0, leftEye.y + 48.0, vRest.y))
                       * smoothstep(16.0, 45.0, vRest.z);
            outgoingLight = mix(outgoingLight, diffuseColor.rgb * vec3(1.0, 0.95, 0.93), 0.4 * face + 0.44 * lid);
            // Keep bangs in the light and the face in shadow. Preserve a trace
            // of the blinking eyes under the fringe in the closer views.
            vec3 eye = vRest.x < 0.0 ? rightEye : leftEye;
            float dy = vRest.y - eye.y;
            float depth = vRest.z - eye.z + (abs(vRest.x) - abs(eye.x)) * .32;
            float temple = abs(vRest.x) / (abs(eye.x) + 1.26 * eyeRadii.x);
            float jaw = vRest.y - chin - 52. * temple * temple;
            float fringe = smoothstep(13., 18., depth - .24 * max(0., dy));
            // Separate bangs and temples using the painted skin and the
            // recessed eye surface together. Leave the eyes inside the mask.
            float hair = smoothstep(.26, .49, distance(lidColor, diffuseColor.rgb));
            float brow = smoothstep(15., 21., dy) * smoothstep(4., 12., depth);
            float hairline = dy + 43. * temple * temple;
            float shadow = (1. - smoothstep(.96, 1.02, temple))
                         * (1. - smoothstep(forehead - 8., forehead, hairline))
                         * smoothstep(-3., 2., jaw)
                         * smoothstep(.34, .52, vRest.z / eye.z)
                         * (1. - fringe * smoothstep(-18., 5., dy))
                         * (1. - hair * max(brow, smoothstep(.83, .99, temple)));
            float light = dot(outgoingLight, vec3(.299, .587, .114));
            float grazing = 1. - abs(dot(normal, normalize(vViewPosition)));
            vec2 pupil = (vRest.xy - eye.xy) / eyeRadii;
            float glint = (1. - smoothstep(.44, .72, abs(pupil.x)))
                        * (1. - smoothstep(.015, .09, abs(pupil.y - .14 + .24 * pupil.x * pupil.x)))
                        * eyeDepthMask(depth) * (1. - blink);
            shadow *= 1. - .25 * glint;
            light = max(light, glint * .44);
            outgoingLight = vec3(light, shadow, grazing);
            #include <opaque_fragment>
          `);
      };
    }
  });
  return blink;
}
