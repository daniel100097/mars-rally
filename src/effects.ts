// Dust and grit thrown up by the wheels, and the tracks they leave.
import {
  BufferAttribute, BufferGeometry, CustomBlending, CylinderGeometry, DoubleSide, DynamicDrawUsage, Group, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, NormalBlending,
  ShaderMaterial, SrcColorFactor, Vector3, ZeroFactor, type IUniform,
} from 'three';
import { add, cross, eastNorth, len, norm, R, reject, scale, sub, type Vec } from './math';
import { ATMOSPHERE, SOIL } from './shaders';
import type { Game } from './wasm/core';

const MAX = 2600;

export class Dust {
  readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  private a = new InstancedBufferAttribute(new Float32Array(MAX * 4), 4).setUsage(DynamicDrawUsage); // start, birth
  private b = new InstancedBufferAttribute(new Float32Array(MAX * 4), 4).setUsage(DynamicDrawUsage); // velocity, size
  private c = new InstancedBufferAttribute(new Float32Array(MAX * 4), 4).setUsage(DynamicDrawUsage); // life, kind, seed, density
  private next = 0;
  private from = MAX;
  private to = 0;
  private anchor: Vec = [0, 0, 0];
  private time = { value: 0 };
  private shift = { value: new Vector3() };
  private owed = new Map<number, number>();

  constructor(air: Record<string, IUniform>) {
    const g = new InstancedBufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    g.setAttribute('iA', this.a);
    g.setAttribute('iB', this.b);
    g.setAttribute('iC', this.c);
    g.instanceCount = MAX;
    this.a.array.fill(-1e6);
    this.mesh = new Mesh(g, new ShaderMaterial({
      transparent: true, depthWrite: false, blending: NormalBlending, side: DoubleSide,
      uniforms: { ...air, uTime: this.time, uShift: this.shift },
      vertexShader: /* glsl */ `
        #include <common>
        #include <logdepthbuf_pars_vertex>
        attribute vec4 iA, iB, iC;
        ${SOIL}
        uniform float uTime; uniform vec3 uShift, uUp;
        varying vec2 vP; varying vec4 vF; varying vec3 vW, vSoil;
        void main() {
          float t = uTime - iA.w, k = t / iC.x;
          vSoil = localSoil() * 1.25 + vec3(0.05, 0.022, 0.010); vP = position.xy; vF = vec4(k, iC.y, iC.z, iC.w);
          gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
          if (k < 0.0 || k >= 1.0) return;
          bool grit = iC.y > 0.5;
          // fine dust is stopped by the thin air and hangs; grit flies free in low gravity
          vec3 p = iA.xyz + uShift + (grit ? iB.xyz * t - uUp * (1.855 * t * t) : iB.xyz * (1.0 - exp(-2.2 * t)) / 2.2 + uUp * 0.10 * t);
          float s = grit ? iB.w : iB.w * (0.35 + 1.9 * sqrt(k));
          float a = iC.z * 6.28 + t * (iC.z - 0.5) * 0.8;
          vec2 q = mat2(cos(a), -sin(a), sin(a), cos(a)) * position.xy * s;
          vec4 mv = viewMatrix * vec4(p, 1.0);
          mv.xy += q;
          vW = p;
          gl_Position = projectionMatrix * mv;
          #include <logdepthbuf_vertex>
        }`,
      fragmentShader: /* glsl */ `
        #include <common>
        #include <logdepthbuf_pars_fragment>
        ${ATMOSPHERE}
        varying vec2 vP; varying vec4 vF; varying vec3 vW, vSoil;
        float h2(vec2 p) { p = fract(p * vec2(0.1031, 0.11369)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
        float n2(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
          return mix(mix(h2(i), h2(i + vec2(1, 0)), f.x), mix(h2(i + vec2(0, 1)), h2(i + vec2(1, 1)), f.x), f.y); }
        void main() {
          #include <logdepthbuf_fragment>
          float r = length(vP), sh = dot(uUp, uSun);
          float dist = length(vW);
          vec3 sun = sunlight(sh, uAlt), sky = skylight(sh, uAlt);
          if (vF.y > 0.5) {
            if (r > 0.85) discard;
            gl_FragColor = vec4(vSoil * 0.55 * (sun * 0.7 + sky), 1.0);
            return;
          }
          float n = n2(vP * 1.7 + vF.z * 40.0) * 0.6 + n2(vP * 4.3 + vF.z * 90.0) * 0.4;
          float a = smoothstep(1.0, 0.15, r + (n - 0.5) * 0.75) * vF.w;
          a *= smoothstep(0.0, 0.06, vF.x) * pow(1.0 - vF.x, 1.5) * smoothstep(0.6, 3.5, dist);
          float mu = dot(vW / dist, uSun);
          vec3 c = vSoil * 1.5 * (sun * (0.36 + 0.20 * hg(mu, 0.55)) + sky * 0.85);
          gl_FragColor = vec4(haze(c, vW, uAlt, sh), a);
        }`,
    }));
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 20;
  }

  private emit(p: Vec, v: Vec, size: number, life: number, grit: boolean, density: number) {
    const i = this.next, q = sub(p, this.anchor);
    this.next = (i + 1) % MAX;
    this.a.setXYZW(i, q[0], q[1], q[2], this.time.value);
    this.b.setXYZW(i, v[0], v[1], v[2], size);
    this.c.setXYZW(i, life, grit ? 1 : 0, Math.random(), density);
    this.from = Math.min(this.from, i);
    this.to = Math.max(this.to, i + 1);
  }

  /** One car's wheels for this frame; `s` is its slice of Game.cars(). */
  wheels(car: number, s: Float64Array, dt: number, near: number) {
    const pos: Vec = [s[0], s[1], s[2]], vel: Vec = [s[7], s[8], s[9]], up = norm(pos), v = len(vel);
    for (let i = 0; i < 4; i++) {
      const o = 18 + i * 9;
      if (!s[o + 5]) continue;
      const slip = s[o + 4], at: Vec = [s[o + 6], s[o + 7], s[o + 8]];
      const rate = Math.min(70, v * 1.05 + slip * 70) * near * (v > 1.5 || slip > 0.3 ? 1 : 0);
      const id = car * 4 + i;
      let n = (this.owed.get(id) ?? 0) + rate * dt;
      const back = scale(vel, -0.10), side = norm(cross(vel, up));
      while (n >= 1) {
        n--;
        const r = () => Math.random() - 0.5;
        const grit = Math.random() < 0.30 + slip * 0.2;
        let u = add(add(back, side, r() * (1.5 + v * 0.05)), up, 0.4 + Math.random() * (0.6 + v * 0.045 + slip * 2));
        if (grit) u = add(scale(u, 1.5), up, Math.random() * 2.2);
        else u = add(u, vel, 0.30);
        this.emit(add(add(at, up, 0.08), side, r() * 0.35), u, grit ? 0.010 + Math.random() * 0.022 : 0.45 + Math.random() * 0.7 + v * 0.012, grit ? 1.6 + Math.random() : 1.6 + Math.random() * 2.6, grit, 0.13 + 0.16 * Math.min(1, slip + v / 60));
      }
      this.owed.set(id, n);
    }
  }
  /** A landing or a knock. */
  burst(p: Vec, strength: number) {
    const up = norm(p);
    for (let i = 0; i < 16 + strength * 5; i++) {
      const d = norm(reject([Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5], up));
      const grit = i % 3 === 0;
      this.emit(add(add(p, up, -0.6), d, Math.random() * 1.4), add(scale(d, 1 + Math.random() * strength * 0.6), up, Math.random() * strength * 0.25), grit ? 0.012 + Math.random() * 0.03 : 0.6 + Math.random() * 0.9, 2 + Math.random() * 2, grit, 0.26);
    }
  }

  /** Ground dust driven outward by a rocket. */
  blast(p: Vec, k: number) {
    const up = norm(p);
    for (let i = 0; i < 4; i++) {
      const d = norm(reject([Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5], up)), size = 3 + Math.random() * 6;
      this.emit(add(add(p, d, 8 + Math.random() * 6), up, size * 0.8), add(scale(d, 18 + Math.random() * 62 * k), up, 3 + Math.random() * 15), size, 2.5 + Math.random() * 4.5, false, 0.13 * k + 0.03);
    }
  }

  update(cam: Vec, dt: number) {
    this.time.value += dt;
    if (len(sub(cam, this.anchor)) > 3000) {
      // move the reference point and carry live particles across
      const d = sub(this.anchor, cam);
      for (let i = 0; i < MAX; i++) this.a.setXYZ(i, this.a.getX(i) + d[0], this.a.getY(i) + d[1], this.a.getZ(i) + d[2]);
      this.anchor = [...cam];
      [this.from, this.to] = [0, MAX];
    }
    this.shift.value.set(...sub(this.anchor, cam));
    if (this.to > this.from) {
      for (const x of [this.a, this.b, this.c]) {
        x.clearUpdateRanges();
        x.addUpdateRange(this.from * 4, (this.to - this.from) * 4);
        x.needsUpdate = true;
      }
      [this.from, this.to] = [MAX, 0];
    }
  }
}

/** Dust devils: tall, slow whirlwinds that wander the plains by day. */
export class Devils {
  readonly group = new Group();
  private list: { mesh: Mesh<BufferGeometry, ShaderMaterial>; at: Vec; way: number; h: number }[] = [];
  private time = { value: 0 };

  constructor(air: Record<string, IUniform>, count = 3) {
    const g = new CylinderGeometry(1, 0.30, 1, 40, 24, true).translate(0, 0.5, 0);
    for (let i = 0; i < count; i++) {
      const m = new Mesh(g, new ShaderMaterial({
        transparent: true, depthWrite: false, side: DoubleSide,
        uniforms: { ...air, uTime: this.time, uSeed: { value: i * 7.31 } },
        vertexShader: `${SOIL}
          #include <common>
          #include <logdepthbuf_pars_vertex>
          uniform float uTime, uSeed; varying vec3 vW, vN, vSoil; varying vec2 vP;
          void main() {
            vec3 p = position; float y = p.y;
            // it leans and snakes, more with height
            p.xz += vec2(sin(y * 4.0 + uTime * 0.5 + uSeed), cos(y * 3.1 + uTime * 0.37 + uSeed)) * y * 0.8;
            vP = vec2(uv.x, y); vSoil = localSoil() * 1.2 + vec3(0.06, 0.03, 0.014);
            vec4 w = modelMatrix * vec4(p, 1.0); vW = w.xyz; vN = normalize(mat3(modelMatrix) * vec3(position.x, 0.0, position.z));
            gl_Position = projectionMatrix * viewMatrix * w;
            #include <logdepthbuf_vertex>
          }`,
        fragmentShader: `
          #include <common>
          #include <logdepthbuf_pars_fragment>
          ${ATMOSPHERE}
          uniform float uTime, uSeed; varying vec3 vW, vN, vSoil; varying vec2 vP;
          float h2(vec2 p) { p = fract(p * vec2(0.1031, 0.11369)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
          float n2(vec2 p, float m) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f); float a = mod(i.x, m), b = mod(i.x + 1.0, m);
            return mix(mix(h2(vec2(a, i.y)), h2(vec2(b, i.y)), f.x), mix(h2(vec2(a, i.y + 1.0)), h2(vec2(b, i.y + 1.0)), f.x), f.y); }
          void main() {
            #include <logdepthbuf_fragment>
            float d = length(vW), sh = dot(uUp, uSun);
            vec2 q = vec2(vP.x + uTime * 0.09 + vP.y * 0.7, vP.y - uTime * 0.02);
            float n = n2(q * vec2(9.0, 16.0) + uSeed, 9.0) * 0.6 + n2(q * vec2(23.0, 40.0) + uSeed, 23.0) * 0.4;
            float face = pow(abs(dot(normalize(vN), vW / d)), 1.4);
            float a = face * smoothstep(1.0, 0.45, vP.y) * smoothstep(0.20, 0.75, n + 0.25 * (1.0 - vP.y)) * 0.40 * smoothstep(20.0, 120.0, d) * smoothstep(0.05, 0.2, sh);
            vec3 c = mix(vSoil, vec3(0.40, 0.27, 0.18), 0.45) * 1.6 * (sunlight(sh, uAlt) * (0.40 + 0.2 * hg(dot(vW / d, uSun), 0.5)) + skylight(sh, uAlt) * 0.85);
            gl_FragColor = vec4(haze(c, vW, uAlt, sh), a);
          }`,
      }));
      m.frustumCulled = false;
      m.renderOrder = 15 + i;
      this.group.add(m);
      this.list.push({ mesh: m, at: [0, 0, 0], way: 0, h: 300 });
    }
  }
  update(game: Game, cam: Vec, dt: number, show: boolean) {
    this.group.visible = show;
    if (!show) return;
    this.time.value += dt;
    const up = norm(cam), [e, n] = eastNorth(up);
    for (const d of this.list) {
      const far = len(sub(d.at, cam));
      if (far > 5200) {
        const a = Math.random() * 6.283, r = 700 + Math.random() * 2600;
        d.at = add(add(cam, e, Math.cos(a) * r), n, Math.sin(a) * r);
        d.way = Math.random() * 6.283;
        d.h = 160 + Math.random() * 420;
      }
      d.way += (Math.random() - 0.5) * dt * 0.8;
      d.at = add(add(d.at, e, Math.cos(d.way) * 7 * dt), n, Math.sin(d.way) * 7 * dt);
      const g = game.ground(...d.at), u = norm(d.at);
      d.at = scale(u, R + (Number.isNaN(g) ? 0 : g) - 3);
      d.mesh.position.set(...sub(d.at, cam));
      d.mesh.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), new Vector3(...u));
      d.mesh.scale.set(d.h * 0.12, d.h, d.h * 0.12);
    }
  }
}

const SEG = 700;
class Track {
  readonly mesh: Mesh<BufferGeometry, ShaderMaterial>;
  private p = new BufferAttribute(new Float32Array(SEG * 2 * 3), 3).setUsage(DynamicDrawUsage);
  private e = new BufferAttribute(new Float32Array(SEG * 2 * 3), 3).setUsage(DynamicDrawUsage); // side, distance, strength
  private i = 0;
  private count = 0;
  private last: Vec | null = null;
  private run = 0;
  anchor: Vec = [0, 0, 0];

  constructor(mat: ShaderMaterial) {
    const g = new BufferGeometry(), idx: number[] = [];
    for (let k = 0; k < SEG; k++) {
      const a = k * 2, b = ((k + 1) % SEG) * 2;
      idx.push(a, a + 1, b, b, a + 1, b + 1);
    }
    g.setIndex(idx);
    g.setAttribute('position', this.p);
    g.setAttribute('aT', this.e);
    this.mesh = new Mesh(g, mat);
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = 5;
  }
  add(game: Game, at: Vec, on: boolean, slip: number) {
    if (!on) {
      this.last = null;
      return;
    }
    if (this.last && len(sub(at, this.last)) < 0.45) return;
    if (this.count === 0 || len(sub(at, this.anchor)) > 4000) {
      this.anchor = [...at];
      this.e.array.fill(0);
      this.last = null;
    }
    const n = game.normal(...at, 0.5) as unknown as Vec;
    const dir = this.last ? norm(sub(at, this.last)) : null;
    const start = !this.last;
    if (this.last) this.run += len(sub(at, this.last));
    this.last = [...at];
    if (!dir) return;
    const side = norm(cross(dir, n));
    const q = add(sub(at, this.anchor), n, 0.035);
    for (const [k, s] of [[0, -1], [1, 1]]) {
      const v = add(q, side, s * 0.2);
      this.p.setXYZ(this.i * 2 + k, ...v);
      this.e.setXYZ(this.i * 2 + k, s, this.run, start ? 0 : 0.55 + 0.4 * slip);
    }
    // the segment that runs into the oldest point stays invisible
    const nx = (this.i + 1) % SEG;
    this.e.setZ(nx * 2, 0);
    this.e.setZ(nx * 2 + 1, 0);
    this.i = nx;
    this.count++;
    this.p.needsUpdate = this.e.needsUpdate = true;
  }
  lift() {
    this.last = null;
  }
}

export class Tracks {
  readonly group = new Group();
  private list: Track[] = [];
  private mat = new ShaderMaterial({
    transparent: true, depthWrite: false, side: DoubleSide, blending: CustomBlending, blendSrc: ZeroFactor, blendDst: SrcColorFactor,
    polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -8,
    vertexShader: /* glsl */ `
      #include <common>
      #include <logdepthbuf_pars_vertex>
      attribute vec3 aT; varying vec3 vT; varying float vD;
      void main() { vT = aT; vec4 w = modelMatrix * vec4(position, 1.0); vD = length(w.xyz); gl_Position = projectionMatrix * viewMatrix * w;
        #include <logdepthbuf_vertex>
      }`,
    fragmentShader: /* glsl */ `
      #include <common>
      #include <logdepthbuf_pars_fragment>
      varying vec3 vT; varying float vD;
      void main() {
        #include <logdepthbuf_fragment>
        float x = abs(vT.x);
        // chevrons pressed by the paddles
        float c = smoothstep(0.35, 0.65, abs(fract((vT.y + x * 0.09) / 0.125) - 0.5) * 2.0);
        float a = vT.z * smoothstep(1.0, 0.72, x) * mix(0.40 + 0.6 * c, 0.6, smoothstep(6.0, 26.0, vD)) * (1.0 - smoothstep(120.0, 260.0, vD));
        gl_FragColor = vec4(mix(vec3(1.0), vec3(0.62, 0.58, 0.56), a), 1.0);
      }`,
  });
  update(game: Game, cars: Float64Array, stride: number, cam: Vec) {
    const n = Math.min(cars.length / stride, 13);
    for (let c = 0; c < n; c++) for (let w = 0; w < 4; w++) {
      const id = c * 4 + w, o = c * stride + 18 + w * 9;
      let t = this.list[id];
      if (!t) {
        t = this.list[id] = new Track(this.mat);
        this.group.add(t.mesh);
      }
      const at: Vec = [cars[o + 6], cars[o + 7], cars[o + 8]];
      const p: Vec = [cars[c * stride], cars[c * stride + 1], cars[c * stride + 2]];
      if (Math.hypot(...sub(p, cam)) < 500) t.add(game, at, cars[o + 5] > 0, cars[o + 4]);
      else t.lift();
    }
    for (const t of this.list) {
      const s = sub(t.anchor, cam);
      t.mesh.matrix.makeTranslation(...s);
      t.mesh.matrixWorld.copy(t.mesh.matrix);
    }
  }
  clear() {
    for (const t of this.list) {
      this.group.remove(t.mesh);
      t.mesh.geometry.dispose();
    }
    this.list = [];
  }
}
