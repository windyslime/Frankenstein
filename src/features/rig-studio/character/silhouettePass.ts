import * as THREE from 'three';

// The offscreen texture carries lighting, face shadow and grazing angle in
// RGB, plus coverage in alpha. Composite in the final sRGB palette here.
const fragment = /* glsl */ `
  varying vec2 vUv;
  uniform sampler2D figure;
  uniform vec2 resolution;
  uniform float anchor, time, eclipse, direction;
  uniform float exchange, incoming, exchangeDir;
  const vec3 amber = vec3(1., .62, .16);
  const vec3 lightGold = vec3(1., .86, .49);

  float hash(vec2 p) {
    vec3 q = fract(vec3(p.xyx) * vec3(.1031, .103, .0973));
    q += dot(q, q.yzx + 33.33);
    return fract((q.x + q.y) * q.z);
  }

  float dust(vec2 p, float scale, float speed) {
    vec2 cell = p * scale + vec2(.13, -1.) * time * speed;
    float seed = hash(floor(cell));
    vec2 offset = fract(cell) - .15 - .7 * vec2(seed, fract(seed * 81.3));
    float spark = 1. - smoothstep(.002, .043, length(offset));
    return spark * step(.61, seed) * (.55 + .4 * sin(seed * 180. + time * 1.64));
  }

  vec3 backdrop(vec2 p, float pixel) {
    float r = length(p);
    float a = atan(p.y, p.x + .00001);
    float arc = .34 + .014 * sin(.4 * time) + .14 * eclipse;
    float orbit = 1. - smoothstep(.0002, pixel * 1.6, abs(r - arc));
    float trim = 1. - smoothstep(.0001, pixel * 1.3, abs(r - arc - .019));
    float beam = pow(.5 + .5 * cos(a * 3. + .18 * time), 10.);
    float ticks = (1. - smoothstep(.006, .006 + pixel, abs(r - arc - .01)))
                * smoothstep(.988, 1., cos(120. * a - time * 1.5));
    vec3 bg = vec3(.058, .056, .069) + vec3(.139, .093, .038) * exp(-4. * r * r);
    bg += amber * (.07 + .28 * beam) * (orbit + .4 * trim + .53 * ticks);
    bg += amber * (.16 + .2 * eclipse) * exp(-5.2 * abs(r - .24)) * (.2 + .8 * beam);
    bg += lightGold * (.55 * dust(p, 21., .25) + .32 * dust(p, 42., .18));
    return bg;
  }

  void main() {
    vec2 p = (vUv - vec2(anchor, .52)) * vec2(resolution.x / resolution.y, 1.);
    float pixel = 1. / resolution.y;
    vec4 model = texture2D(figure, vUv);
    vec3 data = model.rgb / max(.001, model.a);
    // Sample coverage at screen-space distances so fingers and wisps stay
    // legible at both portrait and full length framing.
    vec2 delta = max(1., resolution.y / 780.) / resolution;
    vec4 nearAlpha = vec4(
      texture2D(figure, vUv + vec2(delta.x, 0.)).a,
      texture2D(figure, vUv - vec2(delta.x, 0.)).a,
      texture2D(figure, vUv + vec2(0., delta.y)).a,
      texture2D(figure, vUv - vec2(0., delta.y)).a
    );
    vec2 slope = vec2(nearAlpha.y - nearAlpha.x, nearAlpha.w - nearAlpha.z);
    float edge = min(1., length(slope));
    float side = clamp(.53 + .47 * dot(slope, vec2(.8, .6)), .1, 1.);
    float glow = 0.;
    for (int i = 0; i < 8; ++i) {
      float angle = float(i) * .785398;
      vec2 d = vec2(cos(angle), sin(angle)) * delta;
      glow += abs(model.a - texture2D(figure, vUv + d * 4.).a) * .075;
      glow += abs(model.a - texture2D(figure, vUv + d * 10.).a) * .036;
    }
    float sweep = p.x * direction + .28 * p.y + .15 * sin(time * .73);
    float gleam = exp(-9. * abs(sweep - .1));
    float shade = mix(.19, .4, smoothstep(.14, .22, data.r))
                + .19 * smoothstep(.46, .59, data.r) + .18 * data.r;
    shade *= 1. - .98 * data.g;
    vec3 foil = mix(vec3(.105, .09, .095), vec3(.98, .82, .48), shade);
    foil += lightGold * (.05 + .18 * gleam) * shade;
    vec3 ink = mix(foil, vec3(.083, .076, .078), eclipse);
    float rim = smoothstep(.55, .96, data.b) * (.32 + .56 * eclipse);
    ink += lightGold * rim * (1. - data.g);
    vec3 col = backdrop(p, pixel) * (1. - model.a) + ink * model.a;
    col += amber * glow * (.45 + .85 * eclipse + .45 * gleam);
    col = mix(col, vec3(1., .89, .56), edge * side * (.69 + .31 * eclipse));
    col += edge * side * lightGold * (.33 * eclipse + .13 * gleam);
    col += vec3(1., .68, .18) * (.49 + .34 * eclipse) * exp(-10. * vUv.y - 4. * p.x * p.x);
    // During a change of identity the second pose replaces the first along
    // one curved front, never a double exposure of two whole characters.
    float alpha = 1.;
    if (exchange < 1.) {
      float phase = smoothstep(.08, .97, exchange);
      float radius = length(vec2(1.6 + p.x * exchangeDir, p.y + .13));
      float front = mix(.9, 2.42, phase);
      float d = radius - front;
      float energy = smoothstep(.04, .28, exchange) * (1. - smoothstep(.75, 1., exchange));
      float sparks = dust(vec2(d, p.y + time * .06), 48., .48);
      col += energy * amber * (.43 * exp(-22. * abs(d)) + .09 * exp(-8. * abs(d)));
      col += energy * lightGold * (1.1 * exp(-350. * abs(d))
          + .43 * exp(-580. * abs(d - .024)) + 2.4 * sparks * exp(-11. * abs(d)));
      if (incoming > .5) {
        float reveal = 1. - smoothstep(-.018, .018, d);
        alpha = mix(reveal, 1., smoothstep(.88, 1., exchange));
      }
    }
    col += (hash(gl_FragCoord.xy) - .5) * .023;
    gl_FragColor = vec4(col, alpha);
  }
`;

export class SilhouettePass {
  private readonly target = new THREE.WebGLRenderTarget(1, 1, { samples: 4 });
  private readonly camera = new THREE.OrthographicCamera();
  private readonly scene = new THREE.Scene();
  private readonly uniforms = {
    figure: { value: this.target.texture },
    resolution: { value: new THREE.Vector2(1, 1) },
    anchor: { value: .44 }, time: { value: 0 }, eclipse: { value: 0 },
    direction: { value: 1 }, incoming: { value: 0 },
    exchange: { value: 1 }, exchangeDir: { value: 1 },
  };
  private readonly material = new THREE.ShaderMaterial({
    uniforms: this.uniforms,
    transparent: true, depthWrite: false, depthTest: false, toneMapped: false,
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0., 1.); }',
    fragmentShader: fragment,
  });
  private readonly plane = new THREE.PlaneGeometry(2, 2);
  private age = 1;
  private start = 0;
  private hold = .29;

  constructor() {
    const screen = new THREE.Mesh(this.plane, this.material);
    screen.frustumCulled = false;
    this.scene.add(screen);
  }

  turn(direction: number) {
    this.age = 0;
    this.hold = .29;
    this.start = this.uniforms.eclipse.value;
    this.uniforms.direction.value = direction;
  }

  replace(direction: number) {
    this.turn(direction);
    this.hold = .39;
    this.uniforms.exchange.value = 0;
    this.uniforms.exchangeDir.value = direction;
  }

  get exchange() { return this.uniforms.exchange.value; }
  get eclipse() { return this.uniforms.eclipse.value; }

  reset() {
    this.age = 1;
    this.uniforms.exchange.value = 1;
    this.uniforms.eclipse.value = 0;
  }

  update(dt: number, time: number, anchor: number, reduced: boolean) {
    this.age = reduced ? 1 : this.age + dt;
    this.uniforms.exchange.value = reduced ? 1 : Math.min(1, this.exchange + dt / .64);
    const close = THREE.MathUtils.smoothstep(this.age, 0, .21);
    const open = THREE.MathUtils.smoothstep(this.age, this.hold, .8);
    this.uniforms.eclipse.value = THREE.MathUtils.lerp(this.start, 1, close) * (1 - open);
    this.uniforms.time.value = time;
    this.uniforms.anchor.value = anchor;
  }

  resize(width: number, height: number) {
    this.uniforms.resolution.value.set(width, height);
    this.target.setSize(width, height);
  }

  draw(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, incoming = false) {
    // Composite whole, opaque poses. Fading the individual transparent meshes
    // would reveal back faces through the eyes and the folds of the sleeves.
    try {
      renderer.setRenderTarget(this.target);
      renderer.render(scene, camera);
      renderer.setRenderTarget(null);
      this.uniforms.incoming.value = incoming ? 1 : 0;
      renderer.autoClear = !incoming;
      renderer.render(this.scene, this.camera);
    } finally {
      renderer.autoClear = true;
      renderer.setRenderTarget(null);
    }
  }

  dispose() {
    this.target.dispose();
    this.plane.dispose();
    this.material.dispose();
  }
}
