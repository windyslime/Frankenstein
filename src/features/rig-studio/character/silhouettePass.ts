import * as THREE from 'three';

// The offscreen texture carries tone, material mask and relative depth in
// RGB, plus coverage in alpha. Composite in the final sRGB palette here.
const fragment = /* glsl */ `
  varying vec2 vUv;
  uniform sampler2D figure;
  uniform vec2 resolution;
  uniform vec3 orb;
  uniform vec3 pulse;
  uniform vec4 seal;
  uniform float blue;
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
    vec3 cobalt = vec3(.012, .024, .084) + vec3(.036, .085, .29) * exp(-5. * r * r);
    cobalt += vec3(.044, .22, .63) * exp(-13. * abs(p.y + .32) - 5. * p.x * p.x);
    bg = mix(bg, cobalt, blue);
    vec3 radiance = mix(amber, vec3(.22, .62, 1.), blue);
    bg += radiance * (.07 + .28 * beam) * (orbit + .4 * trim + .53 * ticks);
    bg += radiance * (.16 + .2 * eclipse) * exp(-5.2 * abs(r - .24)) * (.2 + .8 * beam);
    bg += mix(lightGold, vec3(.69, .86, 1.), blue) * (.55 * dust(p, 21., .25) + .32 * dust(p, 42., .18));
    // Concentrate flecks along soft, radiating bands.
    float trail = pow(.5 + .5 * cos(14. * a - 2. * r + time * .13), 14.);
    bg += lightGold * trail * (.05 + .22 * pow(hash(gl_FragCoord.xy), 7.)) * exp(-3. * r);
    return bg;
  }

  // A dark enamel medallion with a six-sided bezel and a compass star.
  // It belongs to the pose, independent of any real test status or score.
  vec3 medallion(vec3 col, float pixel) {
    vec2 q = (vUv - seal.xy) * vec2(resolution.x / resolution.y, 1.) / seal.z;
    float r = length(q);
    float aa = pixel / seal.z;
    vec3 glow = mix(amber, vec3(.18, .62, 1.), blue);
    vec3 gold = mix(vec3(.84, .59, .22), vec3(1., .94, .63), smoothstep(-.9, .7, q.y));
    // A low pool of reflected light rises under the arms at the reveal.
    float pool = exp(-.17 * q.x * q.x - 1.3 * pow(abs(q.y + 2.25), 2.));
    col += glow * pool * (.32 + .3 * (1. - seal.w));
    float wave = seal.w;
    float arc = abs(r - 1. - wave * 3.8);
    col += glow * (.8 * exp(-1.65 * abs(r - .96)) + .23 * exp(-10. * abs(q.y) - .45 * r));
    col += mix(lightGold, vec3(.56, .87, 1.), blue) * (1. - smoothstep(.15, 1., wave))
         * (.8 * (1. - smoothstep(.036, .04 + aa, arc)) + .3 * exp(-4. * arc));
    vec2 a = abs(q);
    float hex = max(a.x, dot(a, vec2(.5, .866)));
    float star = min(a.x + 3.6 * a.y, a.y + 3.6 * a.x);
    float line = min(abs(hex - .54) - .036, abs(r - .93) - .018);
    line = min(line, abs(r - .793) - .01 + .1 * step(.1, min(a.x, a.y)));
    line = min(line, star - .408);
    vec3 enamel = mix(vec3(.075, .067, .058), vec3(.025, .058, .145), blue);
    enamel += gold * (.11 * (1. - r) + .08 * smoothstep(-.5, .9, q.y));
    enamel = mix(enamel, gold, 1. - smoothstep(-aa * .65, aa * .65, line));
    col = mix(col, enamel, 1. - smoothstep(1. - aa, 1. + aa, r));
    float wing = abs(q.y) * 1.6 + max(0., abs(a.x - 1.14) - .19);
    return mix(col, gold, 1. - smoothstep(.049 - aa, .05 + aa, wing));
  }

  void main() {
    vec2 p = (vUv - vec2(anchor, .52)) * vec2(resolution.x / resolution.y, 1.);
    float pixel = 1. / resolution.y;
    vec4 model = texture2D(figure, vUv);
    vec3 data = model.rgb / max(.001, model.a);
    // Sample coverage at screen-space distances so fingers and wisps stay
    // legible at both portrait and full length framing.
    vec2 delta = max(.78, resolution.y / 940.) / resolution;
    vec4 l = texture2D(figure, vUv - vec2(delta.x, 0.));
    vec4 r = texture2D(figure, vUv + vec2(delta.x, 0.));
    vec4 t = texture2D(figure, vUv + vec2(0., delta.y));
    vec4 b = texture2D(figure, vUv - vec2(0., delta.y));
    vec2 slope = vec2(l.a - r.a, b.a - t.a);
    float edge = min(1., length(slope));
    float side = clamp(.62 + .38 * dot(slope, vec2(.8, .6)), .2, 1.);
    // A fine, single-sided seam between the dark inlays and pale gold.
    float seam = max(0., max(max(l.g, r.g), max(t.g, b.g)) - model.g);
    float sweep = p.x * direction + .28 * p.y + .15 * sin(time * .73);
    float gleam = exp(-9. * abs(sweep - .1));
    float shade = data.r * (1. - .98 * data.g);
    vec3 foil = mix(vec3(.158, .136, .09), vec3(.96, .845, .524), shade);
    foil += lightGold * (.03 + .096 * gleam) * shade;
    vec3 ice = vec3(.52, .86, 1.);
    vec3 blueFoil = mix(vec3(.036, .06, .14), vec3(.56, .68, .975), shade);
    blueFoil += ice * (.028 + .135 * gleam) * shade;
    vec3 ink = mix(foil, blueFoil, blue);
    ink = mix(ink, mix(vec3(.085, .076, .068), vec3(.028, .056, .126), blue), eclipse);
    float gap = max(max(l.b, r.b), max(t.b, b.b)) - data.b;
    float rim = smoothstep(.012, .033, gap) * (1. - data.g);
    ink += lightGold * rim * (.4 + .65 * eclipse);
    ink += lightGold * (.57 + .34 * eclipse) * seam;
    // Tint the inner contours of the fringe, collar and cuffs in warm gold.
    float gild = max(seam, rim * .8) * blue * (1. - eclipse);
    ink = mix(ink, vec3(1., .84, .43), gild);
    vec3 col = mix(backdrop(p, pixel), ink, model.a);
    vec3 outline = mix(vec3(1., .876, .48), ice, blue);
    col = mix(col, outline, edge * side * (.84 + .16 * eclipse));
    col += edge * side * outline * (.69 * eclipse + .09 * gleam);
    if (orb.z > 0.) {
      vec2 pos = (vUv - orb.xy) * vec2(resolution.x / resolution.y, 1.);
      float distanceToOrb = length(pos);
      float d = abs(distanceToOrb - orb.z);
      float aura = smoothstep(.001, .05, orb.z) * (1. - eclipse);
      float disk = 1. - smoothstep(orb.z - pixel, orb.z + pixel, distanceToOrb);
      vec3 crystal = mix(vec3(.076, .052, .019), vec3(1., .83, .34), data.r);
      crystal = mix(crystal, mix(vec3(.02, .12, .58), vec3(.35, .98, 1.), data.r), blue);
      col = mix(col, crystal, disk * model.a * (1. - smoothstep(.06, .25, abs(data.g - .5))));
      col += aura * mix(amber, vec3(.16, .6, 1.), blue) * (.26 * exp(-68. * d) + .10 * exp(-9. * d));
      col += aura * outline * (.82 * exp(-d / (1.55 * pixel))
           + .12 * exp(-190. * abs(pos.y) - 6. * d) + .04 * exp(-410. * abs(d - .042)));
    }
    col += mix(vec3(1., .7, .22), vec3(.03, .5, 1.), blue) * (.49 + .34 * eclipse) * exp(-10. * vUv.y - 4. * p.x * p.x);
    if (seal.z > .0001) col = medallion(col, pixel);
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
      col += energy * mix(amber, vec3(.1, .36, 1.), blue) * (.43 * exp(-22. * abs(d)) + .09 * exp(-8. * abs(d)));
      col += energy * lightGold * (1.1 * exp(-350. * abs(d))
          + .43 * exp(-580. * abs(d - .024)) + 2.4 * sparks * exp(-11. * abs(d)));
      if (incoming > .5) {
        float reveal = 1. - smoothstep(-.018, .018, d);
        alpha = mix(reveal, 1., smoothstep(.88, 1., exchange));
      }
    }
    // Expand two luminous apertures from the LAST visible position of
    // the sphere. Their origin stays fixed as the camera changes direction.
    if (pulse.z < 1.) {
      vec2 lens = (vUv - pulse.xy) * vec2(resolution.x / resolution.y, 1.);
      float radius = length(lens);
      float angle = atan(lens.y, lens.x + .00001);
      float phase = pulse.z;
      float wave = radius - (phase * 1.13 + .055);
      float echo = wave + .29;
      float crest = .5 + .5 * cos(2. * angle + phase * 6. * direction);
      float strength = smoothstep(0., .12, phase) * (1. - smoothstep(.58, 1., phase));
      float band = 1. - smoothstep(.016, .018 + pixel, abs(wave));
      float second = 1. - smoothstep(.008, .011 + pixel, abs(echo));
      col *= 1. - strength * .58 * smoothstep(-.32, -.03, wave) * (1. - step(0., wave));
      col += strength * mix(vec3(1., .94, .77), vec3(.65, .82, 1.), blue) * ((.52 + .78 * crest) * band
          + (.81 - .51 * crest) * second + .27 * exp(-15. * abs(wave)));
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
    blue: { value: 0 }, seal: { value: new THREE.Vector4(0, 0, 0, 0) },
    resolution: { value: new THREE.Vector2(1, 1) },
    orb: { value: new THREE.Vector3() },
    pulse: { value: new THREE.Vector3(0, 0, 1) },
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
  private blueTarget = 0;
  private age = 1;
  private start = 0;
  private hold = .29;

  constructor() {
    const screen = new THREE.Mesh(this.plane, this.material);
    screen.frustumCulled = false;
    this.scene.add(screen);
  }

  setBlue(blue: boolean, immediate: boolean) {
    this.blueTarget = Number(blue);
    if (immediate) this.uniforms.blue.value = this.blueTarget;
  }

  turn(direction: number, aperture: boolean) {
    const { pulse, orb, anchor } = this.uniforms;
    if (!aperture) pulse.value.z = 1;
    else if (orb.value.z > .001) pulse.value.set(orb.value.x, orb.value.y, 0);
    else pulse.value.set(anchor.value, .54, 0);
    this.close(direction);
  }

  private close(direction: number) {
    this.age = 0;
    this.hold = .29;
    this.start = this.uniforms.eclipse.value;
    this.uniforms.direction.value = direction;
  }

  replace(direction: number) {
    this.close(direction);
    this.hold = .39;
    this.uniforms.exchange.value = 0;
    this.uniforms.exchangeDir.value = direction;
  }

  get exchange() { return this.uniforms.exchange.value; }
  get eclipse() { return this.uniforms.eclipse.value; }

  reset() {
    this.age = 1;
    this.uniforms.exchange.value = 1;
    this.uniforms.pulse.value.z = 1;
    this.uniforms.orb.value.z = 0;
    this.uniforms.eclipse.value = 0;
  }

  update(dt: number, time: number, anchor: number, reduced: boolean) {
    this.age = reduced ? 1 : this.age + dt;
    const blue = this.uniforms.blue;
    blue.value += THREE.MathUtils.clamp(this.blueTarget - blue.value, -dt * 4, dt * 4);
    if (reduced) blue.value = this.blueTarget;
    const pulse = this.uniforms.pulse.value;
    pulse.z = reduced ? 1 : Math.min(1, pulse.z + dt / .57);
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

  draw(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.Camera, orb: THREE.Mesh, verification: number, incoming = false) {
    // Composite whole, opaque poses. Fading the individual transparent meshes
    // would reveal back faces through the eyes and the folds of the sleeves.
    try {
      renderer.setRenderTarget(this.target);
      renderer.render(scene, camera);
      renderer.setRenderTarget(null);
      const seal = this.uniforms.seal.value;
      if (verification > .54) {
        // Project a point just in front of the sternum, including lens shift and parallax.
        seal.set(0, 1.415, .25, 1).applyMatrix4(camera.matrixWorldInverse);
        const size = -.064 * camera.projectionMatrix.elements[5] / seal.z;
        seal.applyMatrix4(camera.projectionMatrix);
        seal.set(.5 + .5 * seal.x / seal.w, .5 + .5 * seal.y / seal.w,
          size * THREE.MathUtils.smoothstep(verification, .54, .79),
          THREE.MathUtils.smoothstep(verification, .62, 1.2));
      } else seal.z = 0;
      const center = this.uniforms.orb.value;
      if (orb?.visible) {
        center.setFromMatrixPosition(orb.matrixWorld).applyMatrix4(camera.matrixWorldInverse);
        const radius = -.5 * orb.scale.x * camera.projectionMatrix.elements[5] / center.z;
        center.applyMatrix4(camera.projectionMatrix).multiplyScalar(.5).addScalar(.5);
        center.z = radius;
      } else center.z = 0;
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
