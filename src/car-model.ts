// The rally buggy, modelled in code: hull, canopy, cage, fenders, sprung wheels with paddle treads, and thrusters.
import {
  AdditiveBlending, BoxGeometry, BufferGeometry, CanvasTexture, CatmullRomCurve3, Color, ConeGeometry, CylinderGeometry, DoubleSide, ExtrudeGeometry,
  Group, InstancedMesh, LatheGeometry, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial, PlaneGeometry, Quaternion, Shape, SRGBColorSpace,
  TorusGeometry, TubeGeometry, Vector2, Vector3,
} from 'three';
import { mergeGeometries, toCreasedNormals } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

export const WHEEL_R = 0.52;
const TRAVEL = 0.46;
const MOUNTS = [[-1.08, 0.12, -1.55], [1.08, 0.12, -1.55], [-1.08, 0.12, 1.45], [1.08, 0.12, 1.45]] as const;

export interface Livery { base: number; accent: number; name: string; number: string }
export const LIVERIES: Livery[] = [
  { base: 0xf1efe9, accent: 0xe4501b, name: 'You', number: '01' },
  { base: 0x1b2a41, accent: 0x35c2d6, name: 'Ares', number: '17' },
  { base: 0xf2b21d, accent: 0x1c1c1e, name: 'Tharsis', number: '08' },
  { base: 0x24262b, accent: 0xd92b3a, name: 'Phobos', number: '66' },
  { base: 0x2f6b4f, accent: 0xf0ead8, name: 'Utopia', number: '23' },
  { base: 0x7a7f87, accent: 0xc6f135, name: 'Viking', number: '76' },
];

const merge = (g: BufferGeometry[]) => {
  const m = mergeGeometries(g.map((x) => {
    const y = x.index ? x.toNonIndexed() : x;
    for (const k of Object.keys(y.attributes)) if (!['position', 'normal', 'uv'].includes(k)) y.deleteAttribute(k);
    return y;
  }));
  if (!m) throw new Error('car parts do not merge');
  return m;
};

/** Side profile (z, y) pulled out to a width across x, then shaped by `form`. */
function hull(profile: [number, number][], width: number, bevel: number, form: (v: Vector3) => void) {
  const s = new Shape(profile.map(([z, y]) => new Vector2(z, y)));
  const g = new ExtrudeGeometry(s, { depth: width - bevel * 2, bevelThickness: bevel, bevelSize: bevel, bevelOffset: -bevel, bevelSegments: 3, steps: 8 });
  g.rotateY(-Math.PI / 2);
  g.translate(width / 2 - bevel, 0, 0);
  const p = g.getAttribute('position'), v = new Vector3();
  for (let i = 0; i < p.count; i++) {
    form(v.fromBufferAttribute(p, i));
    p.setXYZ(i, v.x, v.y, v.z);
  }
  return toCreasedNormals(g, 0.55);
}
const tube = (pts: number[][], r: number) => new TubeGeometry(new CatmullRomCurve3(pts.map((p) => new Vector3(...p)), false, 'catmullrom', 0.25), pts.length * 8, r, 8);
const mirror = (f: (s: number) => BufferGeometry[]) => [...f(-1), ...f(1)];
const at = (g: BufferGeometry, x: number, y: number, z: number) => g.translate(x, y, z);

function wheel() {
  const profile = [[0.33, -0.17], [0.43, -0.205], [0.475, -0.19], [0.492, -0.12], [0.498, 0], [0.492, 0.12], [0.475, 0.19], [0.43, 0.205], [0.33, 0.17]];
  const tyre = new LatheGeometry(profile.map(([r, x]) => new Vector2(r, x)), 48);
  tyre.rotateZ(Math.PI / 2);
  const tread: BufferGeometry[] = [tyre];
  const n = 26;
  for (let i = 0; i < n; i++) for (const s of [-1, 1]) {
    const b = new BoxGeometry(0.22, 0.034, 0.046);
    b.rotateY(s * 0.42);
    b.translate(s * 0.098, 0.505, 0);
    b.rotateX(((i + (s > 0 ? 0.5 : 0)) / n) * Math.PI * 2);
    tread.push(b);
  }
  const metal: BufferGeometry[] = [];
  const rim = new LatheGeometry([[0.30, -0.16], [0.345, -0.175], [0.35, -0.15], [0.325, -0.10], [0.325, 0.10], [0.35, 0.15], [0.345, 0.175], [0.30, 0.16]].map(([r, x]) => new Vector2(r, x)), 40);
  rim.rotateZ(Math.PI / 2);
  metal.push(rim, new CylinderGeometry(0.085, 0.105, 0.30, 20).rotateZ(Math.PI / 2));
  for (let i = 0; i < 9; i++) for (const s of [-1, 1]) {
    // sprung, curved spokes like a rover's
    const c = new CatmullRomCurve3([new Vector3(s * 0.10, 0.08, 0), new Vector3(s * 0.125, 0.19, 0.045), new Vector3(s * 0.12, 0.325, 0.01)]);
    const t = new TubeGeometry(c, 8, 0.013, 6);
    t.scale(1, 1, 2.1);
    t.rotateX((i / 9) * Math.PI * 2);
    metal.push(t);
  }
  const accent = mirror((s) => [new TorusGeometry(0.347, 0.011, 8, 44).rotateY(Math.PI / 2).translate(s * 0.172, 0, 0), new CylinderGeometry(0.05, 0.06, 0.03, 16).rotateZ(Math.PI / 2).translate(s * 0.165, 0, 0)]);
  return { tread: merge(tread), metal: merge(metal), accent: merge(accent) };
}

let shared: ReturnType<typeof build> | undefined;
function build() {
  const body = [
    hull(
      [[-2.12, -0.06], [-2.06, 0.06], [-1.55, 0.22], [-0.95, 0.36], [-0.55, 0.43], [0.75, 0.56], [1.25, 0.60], [1.78, 0.52], [2.0, 0.30], [1.92, 0.02], [1.62, -0.17], [-1.55, -0.22], [-1.95, -0.17]],
      1.42, 0.06,
      (v) => {
        const nose = Math.max(0, (-v.z - 0.5) / 1.65), tail = Math.max(0, (v.z - 0.9) / 1.15);
        v.x *= 1 - 0.50 * nose ** 1.4 - 0.20 * tail ** 1.5;
        v.x *= 1 - 0.16 * Math.max(0, (v.y - 0.12) / 0.5) - 0.18 * Math.max(0, (0.05 - v.y) / 0.27); // tumblehome and tuck
        v.y -= 0.035 * Math.max(0, Math.abs(v.x) - 0.2) * nose;
      },
    ),
    ...mirror((s) => [
      at(new RoundedBoxGeometry(0.34, 0.30, 1.15, 4, 0.07), s * 0.78, 0.13, 0.28),
      at(new RoundedBoxGeometry(0.10, 0.05, 0.75, 3, 0.02).rotateX(-0.13), s * 0.30, 0.375, -1.02),
    ]),
    at(new RoundedBoxGeometry(0.84, 0.09, 0.40, 3, 0.03), 0, 0.665, 1.30),
  ];
  const fender = (() => {
    const s = new Shape();
    s.absarc(0, 0, 0.70, 0.28, 2.62, false);
    s.absarc(0, 0, 0.665, 2.62, 0.28, true);
    const g = new ExtrudeGeometry(s, { depth: 0.42, bevelThickness: 0.012, bevelSize: 0.012, bevelSegments: 2, curveSegments: 22 });
    return g.rotateY(-Math.PI / 2).translate(0.21, 0, 0);
  })();
  const canopy = hull([[-0.92, 0.33], [-0.42, 0.84], [0.0, 1.07], [0.42, 1.14], [0.82, 1.03], [1.12, 0.58], [0.6, 0.40]], 1.12, 0.10, (v) => {
    v.x *= 1 - 0.34 * Math.max(0, (v.y - 0.42) / 0.72) ** 1.3;
    v.x *= 1 - 0.20 * Math.max(0, (-v.z - 0.1) / 0.8);
  });
  const dark = [
    ...mirror((s) => [
      tube([[s * 0.55, 0.36, -0.88], [s * 0.45, 0.90, -0.36], [s * 0.40, 1.17, 0.12], [s * 0.41, 1.22, 0.55], [s * 0.45, 1.08, 0.98], [s * 0.52, 0.62, 1.52]], 0.028),
      tube([[s * 0.42, 1.21, 0.62], [s * 0.60, 0.72, 0.78], [s * 0.72, 0.28, 0.82]], 0.024),
      tube([[s * 0.36, -0.06, -1.98], [s * 0.42, 0.03, -2.26], [s * 0.38, 0.25, -2.16], [s * 0.33, 0.27, -1.72]], 0.026),
      at(new RoundedBoxGeometry(0.10, 0.07, 1.9, 3, 0.03), s * 0.86, -0.13, 0.0),
    ]),
    tube([[-0.42, 0.03, -2.26], [0, 0.04, -2.31], [0.42, 0.03, -2.26]], 0.026),
    tube([[-0.38, 0.25, -2.16], [0, 0.26, -2.21], [0.38, 0.25, -2.16]], 0.026),
    tube([[-0.42, 1.21, 0.10], [0, 1.24, 0.08], [0.42, 1.21, 0.10]], 0.026),
    tube([[-0.42, 1.22, 0.60], [0, 1.25, 0.62], [0.42, 1.22, 0.60]], 0.024),
    // radiator fins over the power unit
    ...Array.from({ length: 11 }, (_, i) => at(new BoxGeometry(0.018, 0.17, 0.46), -0.34 + i * 0.068, 0.71, 1.66)),
    at(new BoxGeometry(0.80, 0.03, 0.50), 0, 0.62, 1.66),
    tube([[0.36, 0.66, 1.36], [0.37, 1.35, 1.44], [0.38, 2.05, 1.56]], 0.007),
  ];
  const metal = [
    ...mirror((s) => [
      // cold-gas bottles for the grip thrusters
      at(new CylinderGeometry(0.095, 0.095, 0.72, 20).rotateX(Math.PI / 2), s * 0.80, 0.385, 0.36),
      at(new ConeGeometry(0.095, 0.10, 20).rotateX(Math.PI / 2), s * 0.80, 0.385, 0.77),
      at(new ConeGeometry(0.095, 0.10, 20).rotateX(-Math.PI / 2), s * 0.80, 0.385, -0.05),
      at(new LatheGeometry([[0.055, 0], [0.07, 0.05], [0.12, 0.20], [0.128, 0.26]].map(([r, z]) => new Vector2(r, z)), 24).rotateX(Math.PI / 2), s * 0.24, 0.27, 1.92),
    ]),
    hull([[-2.10, -0.10], [-1.55, -0.16], [-1.55, -0.25], [-1.98, -0.21]], 0.78, 0.01, () => {}),
    at(new CylinderGeometry(0.11, 0.05, 0.05, 20).rotateX(0.7), -0.33, 0.90, 1.44),
    at(new CylinderGeometry(0.012, 0.012, 0.22, 8), -0.33, 0.80, 1.40),
  ];
  const lamps = [
    ...[-0.30, -0.10, 0.10, 0.30].map((x) => at(new CylinderGeometry(0.062, 0.062, 0.035, 20).rotateX(Math.PI / 2), x, 1.30, 0.045)),
    ...mirror((s) => [at(new RoundedBoxGeometry(0.20, 0.055, 0.05, 3, 0.02).rotateY(s * 0.30), s * 0.30, 0.10, -2.02)]),
  ];
  const lampBack = [-0.30, -0.10, 0.10, 0.30].map((x) => at(new CylinderGeometry(0.075, 0.055, 0.10, 20).rotateX(Math.PI / 2), x, 1.30, 0.10));
  const tail = mirror((s) => [at(new RoundedBoxGeometry(0.24, 0.045, 0.04, 3, 0.015), s * 0.33, 0.45, 1.90)]);
  return {
    body: merge(body), fender, canopy, dark: merge([...dark, ...lampBack]), metal: merge(metal), lamps: merge(lamps), tail: merge(tail), wheel: wheel(),
    arm: new CylinderGeometry(0.024, 0.024, 1, 8), spring: spring(), flame: new ConeGeometry(0.105, 1.5, 20, 1, true).rotateX(Math.PI / 2).translate(0, 0, 0.75),
  };
}

function spring() {
  const pts = Array.from({ length: 90 }, (_, i) => new Vector3(Math.cos(i * 0.62) * 0.055, i / 89 - 0.5, Math.sin(i * 0.62) * 0.055));
  return merge([new TubeGeometry(new CatmullRomCurve3(pts), 180, 0.011, 5), new CylinderGeometry(0.022, 0.022, 1, 8)]);
}

/** Paint with a two-tone livery, and dust that builds up from the bottom. */
function paint(l: Livery, dust: { value: number }) {
  const m = new MeshStandardMaterial({ color: l.base, roughness: 0.34, metalness: 0.08 });
  m.onBeforeCompile = (s) => {
    s.uniforms.uAccent = { value: new Color(l.accent) };
    s.uniforms.uDust = dust;
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vL;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvL = position;');
    s.fragmentShader = s.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vL; uniform vec3 uAccent; uniform float uDust;
        float h31(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
        float n3(vec3 p) { vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(mix(h31(i), h31(i + vec3(1,0,0)), f.x), mix(h31(i + vec3(0,1,0)), h31(i + vec3(1,1,0)), f.x), f.y),
                     mix(mix(h31(i + vec3(0,0,1)), h31(i + vec3(1,0,1)), f.x), mix(h31(i + vec3(0,1,1)), h31(i + vec3(1,1,1)), f.x), f.y), f.z); }
        float dustOn() { float n = n3(vL * 5.0) * 0.6 + n3(vL * 17.0) * 0.4;
          return clamp(uDust * (smoothstep(0.55, -0.25, vL.y + (n - 0.5) * 0.5) * 0.95 + 0.20 * n), 0.0, 0.92); }`)
      .replace('#include <color_fragment>', `#include <color_fragment>
        float ax = abs(vL.x);
        float e = fwidth(ax) + 1e-4;
        float stripe = smoothstep(0.17 + e, 0.17 - e, ax) * step(0.1, vL.y);
        float pin = smoothstep(e, 0.0, abs(ax - 0.205) - 0.012) * step(0.1, vL.y);
        float edge = 0.02 + 0.10 * vL.z;
        float sill = smoothstep(edge + 0.008, edge - 0.008, vL.y) * step(0.24, ax);
        diffuseColor.rgb = mix(diffuseColor.rgb, uAccent, max(max(stripe, pin), sill));
        float du = dustOn();
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.30, 0.145, 0.075), du);`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.96, dustOn());');
  };
  return m;
}

function plate(l: Livery) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 128;
  const g = c.getContext('2d')!;
  g.font = 'italic 900 118px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillStyle = `#${new Color(l.accent).getHexString()}`;
  g.fillText(l.number, 124, 70);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

export class CarModel {
  readonly root = new Group();
  private wheels: Group[] = [];
  private spins: Group[] = [];
  private arms: InstancedMesh;
  private springs: InstancedMesh;
  private flames: Mesh[] = [];
  private lamp: MeshStandardMaterial;
  private tail: MeshStandardMaterial;
  private dust = { value: 0.25 };
  private body = new Group();

  constructor(readonly livery: Livery) {
    const p = (shared ??= build());
    const std = (color: number, roughness: number, metalness: number) => new MeshStandardMaterial({ color, roughness, metalness });
    const body = paint(livery, this.dust);
    const dark = std(0x17181b, 0.62, 0.35), metal = std(0xb9b4aa, 0.36, 0.85), rubber = std(0x2b2724, 0.92, 0.0), accent = std(livery.accent, 0.4, 0.2);
    const glass = std(0x9a6a2c, 0.10, 0.92); // gold-coated, like a helmet visor
    this.lamp = new MeshStandardMaterial({ color: 0xdfe4ea, emissive: 0xfff1da, emissiveIntensity: 0.4, roughness: 0.2 });
    this.tail = new MeshStandardMaterial({ color: 0x55100c, emissive: 0xff2410, emissiveIntensity: 0.6, roughness: 0.3 });
    const add = (g: BufferGeometry, m: MeshStandardMaterial, to: Group = this.body) => {
      const x = new Mesh(g, m);
      x.castShadow = x.receiveShadow = true;
      to.add(x);
      return x;
    };
    add(p.body, body);
    add(p.canopy, glass);
    add(p.dark, dark);
    add(p.metal, metal);
    add(p.lamps, this.lamp);
    add(p.tail, this.tail);
    const num = new MeshStandardMaterial({ map: plate(livery), transparent: true, roughness: 0.5, side: DoubleSide, polygonOffset: true, polygonOffsetFactor: -2 });
    for (const s of [-1, 1]) {
      const d = new Mesh(new PlaneGeometry(0.62, 0.31), num);
      d.position.set(s * 0.955, 0.14, 0.28);
      d.rotation.y = (s * Math.PI) / 2;
      this.body.add(d);
      const f = new Mesh(p.flame, new MeshBasicMaterial({ color: 0x7fb4ff, transparent: true, opacity: 0.85, blending: AdditiveBlending, depthWrite: false, side: DoubleSide, fog: false }));
      f.position.set(s * 0.24, 0.27, 2.12);
      f.visible = false;
      this.flames.push(f);
      this.body.add(f);
    }
    for (const [x, y, z] of MOUNTS) {
      const hub = new Group(), spin = new Group();
      hub.position.set(x, y, z);
      add(p.wheel.tread, rubber, spin);
      add(p.wheel.metal, metal, spin);
      add(p.wheel.accent, accent, spin);
      hub.add(spin);
      const fender = add(p.fender, body, hub);
      fender.position.y = 0.02;
      fender.scale.x = 1.02;
      if (z > 0) fender.rotation.x = 0.12;
      this.wheels.push(hub);
      this.spins.push(spin);
      this.root.add(hub);
    }
    this.arms = new InstancedMesh(p.arm, dark, 16);
    this.springs = new InstancedMesh(p.spring, accent, 4);
    for (const m of [this.arms, this.springs]) {
      m.castShadow = m.receiveShadow = true;
      m.frustumCulled = false;
      this.root.add(m);
    }
    this.root.add(this.body);
  }

  /** `s`: this car's slice of Game.cars(); see that function for the layout. */
  update(s: Float64Array, dt: number, night: number) {
    const y = new Vector3(0, 1, 0), m = new Matrix4(), q = new Quaternion();
    const link = (mesh: InstancedMesh, i: number, a: Vector3, b: Vector3) => {
      const d = b.clone().sub(a), l = d.length();
      m.compose(a.clone().add(b).multiplyScalar(0.5), q.setFromUnitVectors(y, d.multiplyScalar(1 / l)), new Vector3(1, l, 1));
      mesh.setMatrixAt(i, m);
    };
    for (let i = 0; i < 4; i++) {
      const o = 18 + i * 9, [x, my, z] = MOUNTS[i];
      const h = this.wheels[i];
      h.position.y = my - Math.min(s[o], TRAVEL);
      h.rotation.y = i < 2 ? -s[11] : 0.1 * s[11];
      this.spins[i].rotation.x = -s[o + 1];
      const side = Math.sign(x), hub = new Vector3(x - side * 0.17, h.position.y, z);
      const low = hub.clone().add(new Vector3(0, -0.10, 0)), high = hub.clone().add(new Vector3(0, 0.12, 0));
      link(this.arms, i * 4, new Vector3(side * 0.46, -0.13, z - 0.30), low);
      link(this.arms, i * 4 + 1, new Vector3(side * 0.46, -0.13, z + 0.30), low);
      link(this.arms, i * 4 + 2, new Vector3(side * 0.50, 0.06, z - 0.20), high);
      link(this.arms, i * 4 + 3, new Vector3(side * 0.50, 0.06, z + 0.20), high);
      link(this.springs, i, new Vector3(side * 0.48, 0.42, z), new Vector3(side * 0.76, h.position.y - 0.07, z));
    }
    this.arms.instanceMatrix.needsUpdate = this.springs.instanceMatrix.needsUpdate = true;
    this.lamp.emissiveIntensity = 0.5 + 9 * night;
    this.dust.value = Math.min(1, this.dust.value + Math.abs(s[10]) * dt * 0.00012);
    const on = s[13] > 0;
    for (const f of this.flames) {
      f.visible = on;
      f.scale.set(1, 1, 0.75 + Math.random() * 0.45);
    }
  }
  brake(on: boolean) {
    this.tail.emissiveIntensity = on ? 7 : 0.7;
  }
  hideBody(hide: boolean) {
    this.body.visible = this.springs.visible = this.arms.visible = !hide;
  }
  dispose() {
    this.root.traverse((o) => {
      const m = (o as Mesh).material;
      if (m && !Array.isArray(m)) m.dispose();
    });
  }
}
