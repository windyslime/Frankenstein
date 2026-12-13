import * as THREE from 'three';

// A small monospace alphabet. Each row holds five bits, top to bottom.
// Keep the glyphs independent of local fonts and rasterize only once per stage.
const alphabet = {
  '0': [14, 17, 19, 21, 25, 17, 14],
  '1': [4, 12, 4, 4, 4, 4, 14],
  '2': [14, 17, 1, 2, 4, 8, 31],
  '3': [30, 1, 1, 14, 1, 1, 30],
  '4': [2, 6, 10, 18, 31, 2, 2],
  '7': [31, 1, 2, 4, 8, 8, 8],
  '<': [0, 2, 4, 8, 4, 2, 0],
  '>': [0, 8, 4, 2, 4, 8, 0],
  '{': [3, 4, 4, 8, 4, 4, 3],
  '}': [24, 4, 4, 2, 4, 4, 24],
  '(': [2, 4, 8, 8, 8, 4, 2],
  ')': [8, 4, 2, 2, 2, 4, 8],
  '[': [14, 8, 8, 8, 8, 8, 14],
  ']': [14, 2, 2, 2, 2, 2, 14],
  '/': [1, 1, 2, 4, 8, 16, 16],
  '#': [10, 10, 31, 10, 31, 10, 10],
  '=': [0, 0, 31, 0, 31, 0, 0],
  '+': [0, 4, 4, 31, 4, 4, 0],
  '*': [0, 21, 14, 31, 14, 21, 0],
  ';': [0, 4, 4, 0, 4, 4, 8],
  '!': [4, 4, 4, 4, 4, 0, 4],
  '&': [12, 18, 18, 12, 21, 18, 13],
  'x': [0, 0, 17, 10, 4, 10, 17],
  'f': [3, 4, 4, 15, 4, 4, 4],
  'a': [0, 0, 14, 1, 15, 17, 15],
  'b': [16, 16, 30, 17, 17, 17, 30],
  'i': [4, 0, 12, 4, 4, 4, 14],
  't': [4, 4, 31, 4, 4, 4, 3],
};

export function codeGlyphs() {
  const rows = Object.values(alphabet);
  const width = 8;
  const height = rows.length * 10;
  const pixels = new Uint8Array(width * height);
  rows.forEach((glyph, index) => glyph.forEach((mask, y) => {
    for (let x = 0; x < 5; x++) {
      if (mask & (16 >> x)) pixels[(index * 10 + y + 1) * width + x + 1] = 255;
    }
  }));
  const texture = new THREE.DataTexture(pixels, width, height, THREE.RedFormat);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

// codeSphere.xy is the projected centre, z the radius in viewport heights,
// w the pose clock. Reconstruct the front hemisphere in the silhouette pass.
export const codeSphereShader = /* glsl */ `
  uniform vec4 codeSphere;
  uniform sampler2D glyphs;

  vec3 renderCodeSphere(vec3 col, float pixel) {
    vec2 q = (vUv - codeSphere.xy) * vec2(resolution.x / resolution.y, 1.) / codeSphere.z;
    float r = length(q);
    float aa = pixel / codeSphere.z;
    if (r > 1. + aa) return col;
    float clock = codeSphere.w;

    // Each stream follows a meridian, compressing toward the limb and poles.
    float z = sqrt(max(.00001, 1. - dot(q, q)));
    vec2 arc = vec2(atan(q.x, z), -asin(clamp(q.y, -1., 1.)));
    float density = mix(4., 7.3, smoothstep(22., 96., 1. / aa));
    vec2 grid = arc * vec2(density, density * .77);
    grid.x += .5 + clock * .34;
    float column = floor(grid.x);
    float seed = hash(vec2(column, 17.));
    grid.y -= seed * 31. + clock * (2.1 + 2.7 * seed);
    vec2 cell = floor(grid);
    float tail = mod(-cell.y, 8. + floor(seed * 5.));
    float head = 1. - step(.5, tail);
    float brightness = .06 + .94 * exp(-.27 * tail);

    // Sample within one padded glyph. Select the mip by projected stroke
    // width, since derivatives across two different symbols are unrelated.
    const float count = ${Object.keys(alphabet).length}.;
    float glyph = floor(hash(cell) * count);
    vec2 uv = (fract(grid) + vec2(0., glyph) - vec2(.0625, .05)) / vec2(1., count);
    float lod = log2(aa * density * 8. / max(z, .15));
    float ink = textureLod(glyphs, uv, clamp(lod, 0., 1.)).r;
    float token = hash(cell + 51.);
    // Only the glyphs carry colour. Leave the black substrate and the scene unlit.
    vec3 syntax = token < .18 ? vec3(.74, .61, 1.) : token < .44 ? vec3(.33, .77, 1.) : vec3(.32, .93, .66);
    syntax = mix(syntax, vec3(.94, .97, 1.), head);
    vec3 surface = syntax * ink * brightness * 1.78 * smoothstep(.05, .65, z);
    return mix(col, surface, 1. - smoothstep(1. - aa, 1. + aa, r));
  }
`;
