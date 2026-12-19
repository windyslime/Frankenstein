import { SILHOUETTE_SHOTS, type SilhouetteLayer } from './silhouetteMotion';

const VERTEX_SHADER = `
  attribute vec2 position;
  varying vec2 uv;
  void main() {
    uv = position * vec2(.5, -.5) + .5;
    gl_Position = vec4(position, 0., 1.);
  }
`;

const FRAGMENT_SHADER = `
  precision mediump float;
  varying vec2 uv;
  uniform sampler2D artwork;
  uniform vec4 bounds;
  uniform vec4 motion;
  uniform vec4 gesture;

  vec4 sampleArt(vec2 point) {
    if (point.x < 0. || point.y < 0. || point.x > 1. || point.y > 1.) return vec4(0.);
    return texture2D(artwork, point);
  }

  void main() {
    vec2 p = (uv - bounds.xy) / bounds.zw + .5;
    p.x = .5 + (p.x - .5) * motion.y;
    p.x += (p.y - .38) * motion.z * .065;

    // Inverse-warp the illustrated hand/limb with a soft falloff around its joint.
    vec2 offset = gesture.zw * motion.w;
    vec2 delta = p - (gesture.xy + offset * .42);
    float influence = exp(-dot(delta, delta) / .062);
    p -= offset * influence;
    p.x += (p.y - .32) * smoothstep(.20, .95, p.y) * motion.w * .058;
    p.y += motion.w * (1. - smoothstep(.03, .39, p.y)) * .041;

    float blur = abs(motion.z) * .007;
    vec4 ink = sampleArt(p) * .64;
    ink += (sampleArt(p + vec2(blur, -blur)) + sampleArt(p - vec2(blur, -blur))) * .18;
    gl_FragColor = ink * motion.x;
  }
`;

function compileShader(gl: WebGLRenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  gl.deleteShader(shader);
  return null;
}

function loadArtwork(src: string) {
  const image = new Image();
  image.src = src;
  return image.decode().then(() => image);
}

export async function createSilhouetteRenderer(canvas: HTMLCanvasElement, signal: AbortSignal) {
  if (typeof WebGLRenderingContext === 'undefined') return null;
  const sources = [...new Set(Object.values(SILHOUETTE_SHOTS).map(({ src }) => src))];
  const images = await Promise.all(sources.map(loadArtwork));
  if (signal.aborted) return null;
  if (!images.every((image) => image.naturalWidth > 0 && image.naturalHeight > 0)) return null;
  const gl = canvas.getContext('webgl', { alpha: true, antialias: false, depth: false });
  if (!gl) return null;

  const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  const program = gl.createProgram();
  const buffer = gl.createBuffer();
  if (!vertex || !fragment || !program || !buffer) {
    if (vertex) gl.deleteShader(vertex);
    if (fragment) gl.deleteShader(fragment);
    if (buffer) gl.deleteBuffer(buffer);
    if (program) gl.deleteProgram(program);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteBuffer(buffer);
    gl.deleteProgram(program);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return null;
  }

  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'position');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  const bounds = gl.getUniformLocation(program, 'bounds');
  const motion = gl.getUniformLocation(program, 'motion');
  const gesture = gl.getUniformLocation(program, 'gesture');
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE);

  const textures = new Map(images.map((image, index) => {
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return [sources[index], { texture, ratio: image.naturalWidth / image.naturalHeight }] as const;
  }));

  return {
    draw(layers: readonly SilhouetteLayer[], width: number, height: number, parallax: readonly [number, number]) {
      if (!width || !height) return;
      const resolution = Math.min(window.devicePixelRatio || 1, 1.6);
      const pixelWidth = Math.round(width * resolution);
      const pixelHeight = Math.round(height * resolution);
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
        gl.viewport(0, 0, pixelWidth, pixelHeight);
      }
      gl.clear(gl.COLOR_BUFFER_BIT);

      for (const layer of layers) {
        if (layer.opacity <= 0) continue;
        const shot = SILHOUETTE_SHOTS[layer.id];
        const art = textures.get(shot.src);
        if (!art) continue;
        const artHeight = Math.min(height * shot.height, width * shot.maxWidth / art.ratio) * (1 + layer.push);
        const artWidth = artHeight * art.ratio;
        gl.bindTexture(gl.TEXTURE_2D, art.texture);
        gl.uniform4f(bounds,
          shot.center[0] + (parallax[0] + layer.drift * 32) / width,
          shot.center[1] + (parallax[1] - layer.drift * 12) / height,
          artWidth / width, artHeight / height);
        gl.uniform4f(motion, layer.opacity, shot.mirror ? -1 : 1, layer.drift, layer.gesture);
        gl.uniform4f(gesture, ...shot.joint, ...shot.displacement);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
    },
    dispose() {
      for (const { texture } of textures.values()) gl.deleteTexture(texture);
      gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}
