// 三渲二材质：炭黑主体 + 细灰边线 + 局部品牌色。
// 边线宽度按屏幕像素恒定，并限制在世界尺寸范围内：
// 远看时线条收窄、细节线淡出，轮廓保持干净；拉近后侧脸与手势的线条依然清晰。

import * as THREE from 'three';

export const SLOT_COUNT = 8;

export interface ToonUniforms {
  [uniform: string]: THREE.IUniform;
  uFill: { value: THREE.Color };
  uShade: { value: THREE.Color };
  uEdge: { value: THREE.Color };
  uOutline: { value: THREE.Color };
  uAccent: { value: THREE.Color };
  uLightDir: { value: THREE.Vector3 };
  uRimDir: { value: THREE.Vector3 };
  uTone: { value: number };
  uToneEdge: { value: number };
  uSlotColor: { value: THREE.Vector3[] };
  uSlotAmount: { value: number[] };
  uFocusPos: { value: THREE.Vector3 };
  uFocusColor: { value: THREE.Color };
  uFocusAmount: { value: number };
  uFocusRadius: { value: number };
  uViewport: { value: THREE.Vector2 };
  uPxScale: { value: number };
  uOutlinePx: { value: number };
  uOutlineMin: { value: number };
  uOutlineMax: { value: number };
  uLinePx: { value: number };
  uLineRadius: { value: number };
  uLineMin: { value: number };
  uLineMax: { value: number };
  uLineFade: { value: THREE.Vector2 };
  uLineFadeAmount: { value: number };
}

export const DEFAULT_COLORS = {
  fill: '#18191d',
  shade: '#0f1013',
  edge: '#b4b8bf',
  outline: '#8b9099',
  accent: '#b4b8bf',
};

const VERTEX = /* glsl */ `
#include <common>
#include <skinning_pars_vertex>

attribute float _slot;
#ifdef IS_OUTLINE
attribute float _hull_t;
#endif

uniform vec2 uViewport;
uniform float uPxScale;
uniform float uOutlinePx;
uniform float uOutlineMin;
uniform float uOutlineMax;
uniform float uLinePx;
uniform float uLineRadius;
uniform float uLineMin;
uniform float uLineMax;

varying float vSlot;
varying vec3 vNormalW;
varying vec3 vPosW;

void main() {
  #include <skinbase_vertex>
  vec3 objectNormal = normal;
  #include <skinnormal_vertex>
  vec3 transformed = position;
  #include <skinning_vertex>

  vec4 worldPos = modelMatrix * vec4(transformed, 1.0);
  vec3 worldNormal = normalize(mat3(modelMatrix) * objectNormal);
  vPosW = worldPos.xyz;
  vNormalW = worldNormal;
  vSlot = _slot;

  vec4 mv = viewMatrix * worldPos;
  vec3 nView = normalize(mat3(viewMatrix) * worldNormal);
  // 该深度下 1 像素对应的世界长度
  float pxWorld = max(uPxScale * -mv.z, 1e-6);
  vec2 dir = nView.xy / max(length(nView.xy), 0.3);

  #ifdef IS_OUTLINE
    // 反向外壳：把烘焙的固定厚度换算成屏幕像素宽度
    float want = clamp(uOutlinePx * pxWorld, uOutlineMin, uOutlineMax);
    float extraPx = (want - _hull_t) / pxWorld;
    gl_Position = projectionMatrix * mv;
    gl_Position.xy += dir * extraPx * (2.0 / uViewport.y) * gl_Position.w;
  #else
    #ifdef IS_LINE
      // 细线管：按像素宽度收放半径
      float wantR = clamp(uLinePx * pxWorld * 0.5, uLineMin, uLineMax);
      mv.xyz += nView * (wantR - uLineRadius);
    #endif
    gl_Position = projectionMatrix * mv;
  #endif
}
`;

const SLOT_HELPER = /* glsl */ `
void readSlot(int s, out vec3 c, out float a) {
  c = vec3(0.0);
  a = 0.0;
  for (int i = 0; i < ${SLOT_COUNT}; i++) {
    if (i == s) {
      c = uSlotColor[i];
      a = uSlotAmount[i];
    }
  }
}
`;

const BODY_FRAGMENT = /* glsl */ `
uniform vec3 uFill;
uniform vec3 uShade;
uniform vec3 uLightDir;
uniform vec3 uRimDir;
uniform float uTone;
uniform float uToneEdge;
uniform vec3 uSlotColor[${SLOT_COUNT}];
uniform float uSlotAmount[${SLOT_COUNT}];
uniform vec3 uFocusPos;
uniform vec3 uFocusColor;
uniform float uFocusAmount;
uniform float uFocusRadius;

varying float vSlot;
varying vec3 vNormalW;
varying vec3 vPosW;

${SLOT_HELPER}

void main() {
  vec3 N = normalize(vNormalW);
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(cameraPosition - vPosW);

  // 两段式色阶：默认几乎为纯色剪影，只保留极轻的明暗交界
  float ndl = dot(N, uLightDir);
  float lit = smoothstep(uToneEdge - 0.04, uToneEdge + 0.04, ndl);
  vec3 col = mix(uShade, uFill, mix(1.0, lit, uTone));

  int s = int(clamp(vSlot + 0.5, 0.0, ${SLOT_COUNT - 1}.0));
  vec3 slotCol;
  float slotAmt;
  readSlot(s, slotCol, slotAmt);
  float fres = 1.0 - abs(dot(N, V));
  // 品牌色只落在朝向轮廓光的一侧边缘
  float rim = smoothstep(0.58, 0.9, fres) * smoothstep(-0.1, 0.5, dot(N, uRimDir));
  col = mix(col, slotCol, rim * slotAmt * 0.92);

  // 焦点：围绕锚点的一小团边缘光
  vec3 d = vPosW - uFocusPos;
  float focus = exp(-dot(d, d) / (uFocusRadius * uFocusRadius));
  col = mix(col, uFocusColor, focus * uFocusAmount * (0.18 + 0.82 * rim));

  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}
`;

const OUTLINE_FRAGMENT = /* glsl */ `
uniform vec3 uOutline;
uniform vec3 uSlotColor[${SLOT_COUNT}];
uniform float uSlotAmount[${SLOT_COUNT}];
uniform vec3 uFocusPos;
uniform vec3 uFocusColor;
uniform float uFocusAmount;
uniform float uFocusRadius;

varying float vSlot;
varying vec3 vPosW;

${SLOT_HELPER}

void main() {
  int s = int(clamp(vSlot + 0.5, 0.0, ${SLOT_COUNT - 1}.0));
  vec3 slotCol;
  float slotAmt;
  readSlot(s, slotCol, slotAmt);
  vec3 col = mix(uOutline, slotCol, slotAmt);
  vec3 d = vPosW - uFocusPos;
  float focus = exp(-dot(d, d) / (uFocusRadius * uFocusRadius));
  col = mix(col, uFocusColor, focus * uFocusAmount);
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}
`;

const EDGE_FRAGMENT = /* glsl */ `
uniform vec3 uEdge;
uniform vec3 uFill;
uniform vec2 uLineFade;
uniform float uLineFadeAmount;
uniform vec3 uSlotColor[${SLOT_COUNT}];
uniform float uSlotAmount[${SLOT_COUNT}];
uniform vec3 uFocusPos;
uniform vec3 uFocusColor;
uniform float uFocusAmount;
uniform float uFocusRadius;

varying float vSlot;
varying vec3 vPosW;

${SLOT_HELPER}

void main() {
  int s = int(clamp(vSlot + 0.5, 0.0, ${SLOT_COUNT - 1}.0));
  vec3 slotCol;
  float slotAmt;
  readSlot(s, slotCol, slotAmt);
  float dist = length(cameraPosition - vPosW);
  // 远看时细节线融进主体，轮廓保持干净
  float fade = smoothstep(uLineFade.x, uLineFade.y, dist) * uLineFadeAmount;
  vec3 col = mix(uEdge, uFill, fade);
  col = mix(col, slotCol, slotAmt);
  vec3 d = vPosW - uFocusPos;
  float focus = exp(-dot(d, d) / (uFocusRadius * uFocusRadius));
  col = mix(col, uFocusColor, focus * uFocusAmount);
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}
`;

const ACCENT_FRAGMENT = /* glsl */ `
uniform vec3 uAccent;
uniform vec3 uSlotColor[${SLOT_COUNT}];
uniform float uSlotAmount[${SLOT_COUNT}];

varying float vSlot;

${SLOT_HELPER}

void main() {
  int s = int(clamp(vSlot + 0.5, 0.0, ${SLOT_COUNT - 1}.0));
  vec3 slotCol;
  float slotAmt;
  readSlot(s, slotCol, slotAmt);
  vec3 col = mix(uAccent, slotCol, slotAmt);
  gl_FragColor = vec4(col, 1.0);
  #include <colorspace_fragment>
}
`;

export const createToonUniforms = (lineRadius: number): ToonUniforms => ({
  uFill: { value: new THREE.Color(DEFAULT_COLORS.fill) },
  uShade: { value: new THREE.Color(DEFAULT_COLORS.shade) },
  uEdge: { value: new THREE.Color(DEFAULT_COLORS.edge) },
  uOutline: { value: new THREE.Color(DEFAULT_COLORS.outline) },
  uAccent: { value: new THREE.Color(DEFAULT_COLORS.accent) },
  uLightDir: { value: new THREE.Vector3(-0.45, 0.55, 0.7).normalize() },
  uRimDir: { value: new THREE.Vector3(0.8, 0.35, -0.45).normalize() },
  uTone: { value: 0.35 },
  uToneEdge: { value: -0.05 },
  uSlotColor: { value: Array.from({ length: SLOT_COUNT }, () => new THREE.Vector3(0.7, 0.72, 0.75)) },
  uSlotAmount: { value: new Array<number>(SLOT_COUNT).fill(0) },
  uFocusPos: { value: new THREE.Vector3(0, 1.7, 0) },
  uFocusColor: { value: new THREE.Color(DEFAULT_COLORS.accent) },
  uFocusAmount: { value: 0 },
  uFocusRadius: { value: 0.16 },
  uViewport: { value: new THREE.Vector2(1, 1) },
  uPxScale: { value: 0.001 },
  uOutlinePx: { value: 1.5 },
  uOutlineMin: { value: 0.0006 },
  uOutlineMax: { value: 0.003 },
  uLinePx: { value: 1.45 },
  uLineRadius: { value: lineRadius },
  uLineMin: { value: 0.00025 },
  uLineMax: { value: lineRadius },
  uLineFade: { value: new THREE.Vector2(4.2, 8.5) },
  uLineFadeAmount: { value: 0.85 },
});

export interface ToonMaterials {
  body: THREE.ShaderMaterial;
  edge: THREE.ShaderMaterial;
  accent: THREE.ShaderMaterial;
  outline: THREE.ShaderMaterial;
  uniforms: ToonUniforms;
}

export const createToonMaterials = (lineRadius: number): ToonMaterials => {
  const uniforms = createToonUniforms(lineRadius);
  const make = (fragment: string, defines: Record<string, string>, side: THREE.Side): THREE.ShaderMaterial =>
    new THREE.ShaderMaterial({
      uniforms,
      vertexShader: VERTEX,
      fragmentShader: fragment,
      defines,
      side,
    });
  return {
    uniforms,
    body: make(BODY_FRAGMENT, {}, THREE.DoubleSide),
    edge: make(EDGE_FRAGMENT, { IS_LINE: '' }, THREE.DoubleSide),
    accent: make(ACCENT_FRAGMENT, {}, THREE.DoubleSide),
    // 外壳在导出时已翻转绕序，正面渲染即只露出背面那一层
    outline: make(OUTLINE_FRAGMENT, { IS_OUTLINE: '' }, THREE.FrontSide),
  };
};
