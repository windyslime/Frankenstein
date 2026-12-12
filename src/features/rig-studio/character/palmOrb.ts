import * as THREE from 'three';
import type { CameraShotId } from '../silhouetteMotion';
import type { ModelRig } from './modelRig';

// Offset the centre along the hand's bind axis, not along the camera.
// This also works for the native skeleton whose wrist has a different basis.
function palm(rig: ModelRig, side: 'L' | 'R') {
  const hand = rig[`hand_${side}`];
  const position = hand.getWorldPosition(new THREE.Vector3());
  const elbow = rig[`forearm_${side}`].getWorldPosition(new THREE.Vector3());
  const offset = hand.worldToLocal(position.addScaledVector(position.clone().sub(elbow).normalize(), .078));
  return { hand, offset };
}

export class PalmOrb {
  private readonly light = { value: 0 };
  readonly mesh = new THREE.Mesh(new THREE.IcosahedronGeometry(1, 1), new THREE.ShaderMaterial({
    uniforms: { light: this.light },
    vertexShader: `
      varying vec3 point, local;
      void main() {
        vec4 p = modelViewMatrix * vec4(position, 1.);
        point = p.xyz;
        local = position;
        gl_Position = projectionMatrix * p;
      }`,
    fragmentShader: `
      varying vec3 point, local;
      uniform float light;
      void main() {
        vec3 n = normalize(cross(dFdx(point), dFdy(point)));
        float facet = .5 + .5 * dot(n, normalize(vec3(-1., .9, -.2)));
        vec3 face = normalize(cross(dFdx(local), dFdy(local)));
        float fire = .5 + .5 * sin(dot(face, vec3(19., 71., 13.)));
        float value = mix(.01 + .09 * facet, .37 + .45 * facet, light) + (.08 + .27 * light) * fire;
        gl_FragColor = vec4(value, .5, 0., 1.);
      }`,
  }));
  private readonly left;
  private readonly right;
  private size = 0;
  private lift = 0;
  private forward = 0;
  private active;
  private readonly point = new THREE.Vector3();

  constructor(private root: THREE.Group, rig: ModelRig) {
    this.left = palm(rig, 'L');
    this.right = palm(rig, 'R');
    this.active = this.left;
    this.mesh.name = 'palm-orb';
    this.mesh.visible = false;
    root.add(this.mesh);
  }

  update(shot: CameraShotId, dt: number, time: number | null) {
    const target = shot === 'hub' || shot === 'left_arm' ? this.left
      : shot === 'presets' || shot === 'right_arm' ? this.right : null;
    // Retract before exchanging hands, so no sphere flies through the torso.
    if (target && (time === null || this.size < .002)) this.active = target;
    const visible = target === this.active;
    const speed = time === null ? 1 : 1 - Math.exp(-(visible ? 10 : 27) * dt);
    const radius = shot === 'hub' ? .077 : shot === 'presets' ? .095 : .082;
    this.size = THREE.MathUtils.lerp(this.size, visible ? radius : 0, speed);
    this.mesh.visible = this.size > .001;
    if (!this.mesh.visible) return;
    const { hand, offset } = this.active;
    const position = this.root.worldToLocal(hand.localToWorld(this.point.copy(offset)));
    this.lift = THREE.MathUtils.lerp(this.lift, shot === 'hub' ? .075 : .046, speed);
    this.forward = THREE.MathUtils.lerp(this.forward, shot === 'presets' ? .09 : .035, speed);
    position.y += this.size + this.lift + .008 * Math.sin((time ?? 0) * 2.35);
    position.z += this.forward;
    this.mesh.position.copy(position);
    this.mesh.scale.setScalar(this.size);
    this.mesh.rotation.set(.35, (time ?? 0) * .36, .16);
    this.light.value = THREE.MathUtils.lerp(this.light.value, shot === 'presets' ? 1 : 0, speed);
  }
}
