// What marks a course on the ground: the blue guide line, light pylons along both edges, and gates to drive through.
import {
  BoxGeometry, BufferAttribute, BufferGeometry, CanvasTexture, CylinderGeometry, DoubleSide, DynamicDrawUsage, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, PlaneGeometry, Quaternion, ShaderMaterial, SRGBColorSpace, Vector3,
} from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { add, cross, norm, R, scale, sub, type Vec } from './math';
import type { Game } from './wasm/core';

export const HALF_WIDTH = 7.5;
const RIBBON = 110, STEP = 2.6;

interface Gate { root: Group; s: number }

export class CourseView {
  readonly group = new Group();
  gates: Gate[] = [];
  total = 0;
  closed = false;
  guide = true;
  private anchor: Vec = [0, 0, 0];
  private ribbon: Mesh<BufferGeometry, ShaderMaterial>;
  private rp = new BufferAttribute(new Float32Array(RIBBON * 2 * 3), 3).setUsage(DynamicDrawUsage);
  private re = new BufferAttribute(new Float32Array(RIBBON * 2 * 3), 3).setUsage(DynamicDrawUsage);
  private poles: InstancedMesh[];
  private last = -1;

  constructor() {
    const g = new BufferGeometry(), idx: number[] = [];
    for (let i = 0; i < RIBBON - 1; i++) idx.push(i * 2, i * 2 + 1, i * 2 + 2, i * 2 + 2, i * 2 + 1, i * 2 + 3);
    g.setIndex(idx);
    g.setAttribute('position', this.rp);
    g.setAttribute('aT', this.re);
    this.ribbon = new Mesh(g, new ShaderMaterial({
      transparent: true, depthWrite: false, side: DoubleSide, polygonOffset: true, polygonOffsetFactor: -8, polygonOffsetUnits: -16,
      uniforms: { uTime: { value: 0 } },
      vertexShader: `
        #include <common>
        #include <logdepthbuf_pars_vertex>
        attribute vec3 aT; varying vec3 vT; void main() { vT = aT; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        #include <logdepthbuf_vertex>
        }`,
      fragmentShader: `
        #include <common>
        #include <logdepthbuf_pars_fragment>
        varying vec3 vT; uniform float uTime;
        void main() {
          #include <logdepthbuf_fragment>
          float x = abs(vT.x), e = smoothstep(1.0, 0.82, x);
          float c = fract((vT.y + x * 1.3) / 9.0 - uTime * 0.9);
          float chev = smoothstep(0.0, 0.04, c) * smoothstep(0.22, 0.17, c);
          vec3 blue = vec3(0.05, 0.26, 0.95);
          gl_FragColor = vec4(mix(blue, vec3(0.75, 0.88, 1.0), chev * 0.8 + 0.5 * smoothstep(0.72, 0.9, x) * e), e * vT.z * (0.42 + 0.35 * chev));
        }`,
    }));
    this.ribbon.renderOrder = 6;
    this.ribbon.frustumCulled = false;
    const pole = new CylinderGeometry(0.035, 0.05, 1.7, 8).translate(0, 0.85, 0);
    const foot = new CylinderGeometry(0.16, 0.20, 0.10, 12).translate(0, 0.05, 0);
    const cap = new CylinderGeometry(0.075, 0.075, 0.34, 12).translate(0, 1.68, 0);
    const dark = new MeshStandardMaterial({ color: 0xd8d2c8, roughness: 0.6, metalness: 0.3 });
    const glow = (color: number, emissive: number) => new MeshStandardMaterial({ color, emissive, emissiveIntensity: 2.4, roughness: 0.4 });
    this.poles = [
      new InstancedMesh(mergeGeometries([pole, foot])!, dark, 80),
      new InstancedMesh(cap, glow(0xff6a1f, 0xff4a08), 40),
      new InstancedMesh(cap, glow(0x3aa0ff, 0x1a7cff), 40),
    ];
    for (const p of this.poles) {
      p.frustumCulled = false;
      p.castShadow = p === this.poles[0];
      this.group.add(p);
    }
    this.group.add(this.ribbon);
    this.group.visible = false;
  }

  private gate(title: string, sub: string, color: string): Group {
    const g = new Group(), w = HALF_WIDTH + 1.4, h = 6.2;
    const metal = new MeshStandardMaterial({ color: 0xcfc9bf, roughness: 0.45, metalness: 0.7 });
    const parts: BufferGeometry[] = [];
    const bar = (x: number, y: number, z: number, sx: number, sy: number, sz: number, rz = 0) => parts.push(new BoxGeometry(sx, sy, sz).rotateZ(rz).translate(x, y, z));
    for (const s of [-1, 1]) {
      for (const dz of [-0.28, 0.28]) for (const dx of [-0.28, 0.28]) bar(s * w + dx, h / 2 - 1, dz, 0.07, h + 2, 0.07);
      for (let i = 0; i < 7; i++) for (const dz of [-0.28, 0.28]) bar(s * w, 0.3 + i * 0.9, dz, 0.80, 0.045, 0.045, i % 2 ? 0.72 : -0.72);
      parts.push(new CylinderGeometry(0.75, 0.95, 0.35, 16).translate(s * w, 0.05, 0));
    }
    for (const dz of [-0.28, 0.28]) for (const y of [h - 1.45, h]) bar(0, y, dz, w * 2 + 0.6, 0.08, 0.08);
    const frame = new Mesh(mergeGeometries(parts)!, metal);
    frame.castShadow = true;
    g.add(frame);
    const c = document.createElement('canvas');
    c.width = 1024;
    c.height = 96;
    const x = c.getContext('2d')!;
    x.fillStyle = '#0d0f13';
    x.fillRect(0, 0, 1024, 96);
    x.fillStyle = color;
    x.fillRect(0, 0, 14, 96);
    x.fillRect(1010, 0, 14, 96);
    x.fillStyle = '#fff';
    x.font = '800 58px "Helvetica Neue", Arial, sans-serif';
    x.textBaseline = 'middle';
    x.fillText(title, 44, 51);
    x.textAlign = 'right';
    x.fillStyle = color;
    x.fillText(sub, 980, 51);
    const t = new CanvasTexture(c);
    t.colorSpace = SRGBColorSpace;
    t.anisotropy = 8;
    const face = new MeshBasicMaterial({ map: t, fog: true });
    face.color.setScalar(1.15);
    for (const s of [1, -1]) {
      const p = new Mesh(new PlaneGeometry(w * 2 - 0.4, 1.36), face);
      p.position.set(0, h - 0.72, s * 0.34);
      if (s < 0) p.rotation.y = Math.PI;
      g.add(p);
    }
    const lamp = new Mesh(new BoxGeometry(w * 2, 0.07, 0.07), new MeshBasicMaterial({ color }));
    (lamp.material as MeshBasicMaterial).color.multiplyScalar(5);
    lamp.position.set(0, h - 1.52, 0);
    g.add(lamp);
    this.group.add(g);
    return g;
  }

  set(game: Game, total: number, closed: boolean, startS: number) {
    this.clear();
    this.total = total;
    this.closed = closed;
    const a = game.course_at(0);
    this.anchor = [a[0], a[1], a[2]];
    this.group.visible = true;
    if (closed) this.gates.push({ root: this.gate('START / FINISH', 'MARS RALLY', '#ff5a1f'), s: 0 });
    else {
      this.gates.push({ root: this.gate('START', 'MARS RALLY', '#ff5a1f'), s: startS });
      this.gates.push({ root: this.gate('FINISH', 'MARS RALLY', '#ff5a1f'), s: total - 12 });
    }
    const from = closed ? 0 : startS, span = (closed ? total : total - 12) - from;
    const n = Math.max(1, Math.min(60, Math.round(span / (total > 20000 ? 4000 : 650))));
    for (let i = 1; i < n; i++) this.gates.push({ root: this.gate(`CHECKPOINT ${i}`, `${((span * (n - i)) / n / 1000).toFixed(1)} KM TO GO`, '#3aa0ff'), s: from + (span * i) / n });
    this.gates.sort((x, y) => x.s - y.s);
    this.last = -1;
  }
  clear() {
    for (const g of this.gates) {
      this.group.remove(g.root);
      g.root.traverse((o) => {
        const m = o as Mesh;
        m.geometry?.dispose();
        const t = m.material as MeshBasicMaterial | undefined;
        t?.map?.dispose();
        t?.dispose?.();
      });
    }
    this.gates = [];
    this.group.visible = false;
  }

  /** `s`: how far along the player is. */
  update(game: Game, cam: Vec, s: number, now: number, playing: boolean) {
    if (!this.group.visible) return;
    this.group.position.set(...sub(this.anchor, cam));
    this.ribbon.material.uniforms.uTime.value = now;
    this.ribbon.visible = this.guide;
    if (now - this.last < (playing ? 0.06 : 0.4) && this.last >= 0) return;
    this.last = now;
    const rel = (p: Vec) => sub(p, this.anchor);
    const on = (p: Vec, lift: number): Vec => {
      const h = game.ground(...p);
      return scale(norm(p), R + (Number.isNaN(h) ? 0 : h) + lift);
    };
    const place = (d: number) => {
      const c = game.course_at(this.closed ? ((d % this.total) + this.total) % this.total : d);
      const p: Vec = [c[0], c[1], c[2]], f: Vec = [c[3], c[4], c[5]], up = norm(p);
      return { p, f, up, right: norm(cross(f, up)) };
    };
    if (this.guide) {
      const s0 = Math.floor((s + 4) / STEP) * STEP;
      for (let i = 0; i < RIBBON; i++) {
        const d = s0 + i * STEP, c = place(d);
        const fade = Math.min(1, i / 4) * Math.min(1, (RIBBON - 1 - i) / 30) * (this.closed || d < this.total - 8 ? 1 : 0);
        for (const [k, e] of [[0, -1], [1, 1]]) {
          const q = rel(on(add(c.p, c.right, e * 0.95), 0.13));
          this.rp.setXYZ(i * 2 + k, ...q);
          this.re.setXYZ(i * 2 + k, e, d, fade);
        }
      }
      this.rp.needsUpdate = this.re.needsUpdate = true;
    }
    const m = new Matrix4(), one = new Vector3(1, 1, 1), y = new Vector3(0, 1, 0), q = new Quaternion();
    const gap = 34, first = Math.floor((s - 40) / gap);
    for (let i = 0; i < 40; i++) {
      const d = (first + (i >> 1)) * gap, side = i & 1 ? 1 : -1;
      const c = place(d), ok = this.closed || (d > 0 && d < this.total);
      const at = rel(on(add(c.p, c.right, side * HALF_WIDTH), 0));
      m.compose(new Vector3(...at), q.setFromUnitVectors(y, new Vector3(...c.up)), one.setScalar(ok ? 1 : 0));
      this.poles[0].setMatrixAt(i, m);
      this.poles[side < 0 ? 1 : 2].setMatrixAt(i >> 1, m);
    }
    this.poles[0].count = 40;
    this.poles[1].count = this.poles[2].count = 20;
    for (const p of this.poles) p.instanceMatrix.needsUpdate = true;
    for (const g of this.gates) {
      let ahead = g.s - s;
      if (this.closed) ahead -= Math.round(ahead / this.total) * this.total;
      g.root.visible = Math.abs(ahead) < 2600;
      if (!g.root.visible) continue;
      const c = place(g.s), h = on(c.p, 0);
      // stand on the lower side's ground so neither foot floats
      const [l, r] = [-1, 1].map((e) => game.ground(...add(c.p, c.right, e * HALF_WIDTH)));
      const dip = Math.min(0, Math.min(l, r) - game.ground(...c.p)) || 0;
      g.root.position.set(...rel(add(h, c.up, dip * 0.8)));
      const [X, Y] = [c.right, c.up], Z = cross(X, Y);
      g.root.quaternion.setFromRotationMatrix(m.makeBasis(new Vector3(...X), new Vector3(...Y), new Vector3(...Z)));
    }
  }
}
