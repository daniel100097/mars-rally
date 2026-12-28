// Your best run on a course, driven again beside you.
import { AdditiveBlending, Group, Mesh, MeshBasicMaterial, Quaternion } from 'three';
import type { CarModel } from './car-model';
import { lerp, sub, type Vec } from './math';

const EVERY = 0.2; // seconds between samples
const KEY = 'mars-rally:ghost:';

export class Ghost {
  readonly root = new Group();
  private rec: number[] = [];
  private run: number[] | null = null;
  private key = '';
  private origin: Vec = [0, 0, 0];

  /** Gets ready for a race: a new recording, and the old best if there is one. */
  begin(key: string, origin: Vec) {
    this.key = key;
    this.origin = origin;
    this.rec = [];
    this.run = null;
    try {
      const v = JSON.parse(localStorage.getItem(KEY + key) ?? 'null');
      if (Array.isArray(v?.r) && v.r.length > 14 && Array.isArray(v.o)) { this.run = v.r; this.origin = v.o; }
    } catch { /* no ghost, then */ }
    this.root.visible = false;
  }
  wear(car: CarModel) {
    this.root.clear();
    const m = new MeshBasicMaterial({ color: 0x4da3ff, transparent: true, opacity: 0.16, blending: AdditiveBlending, depthWrite: false, fog: false });
    const c = car.root.clone(true);
    c.position.set(0, 0, 0);
    c.quaternion.identity();
    c.traverse((o) => { if (o instanceof Mesh) { o.material = m; o.castShadow = o.receiveShadow = false; o.renderOrder = 25; } });
    c.visible = true;
    this.root.add(c);
  }
  update(clock: number, s: Float64Array, cam: Vec, racing: boolean) {
    if (racing && clock > this.rec.length / 7 * EVERY) {
      const p = sub([s[0], s[1], s[2]], this.origin);
      this.rec.push(...p.map((v) => Math.round(v * 100) / 100), ...[3, 4, 5, 6].map((i) => Math.round(s[i] * 1000) / 1000));
    }
    const r = this.run, i = Math.floor(clock / EVERY), t = clock / EVERY - i;
    this.root.visible = !!r && clock > 0 && (i + 2) * 7 <= r.length;
    if (!r || !this.root.visible) return;
    const at = (k: number) => r.slice(k * 7, k * 7 + 7), [a, b] = [at(i), at(i + 1)];
    const p = lerp([a[0], a[1], a[2]], [b[0], b[1], b[2]], t);
    const d = sub([p[0] + this.origin[0], p[1] + this.origin[1], p[2] + this.origin[2]], cam);
    this.root.position.set(...d);
    this.root.quaternion.set(a[3], a[4], a[5], a[6]).slerp(new Quaternion(b[3], b[4], b[5], b[6]), t).normalize();
    // fade out rather than fill the screen when it is right on top of you
    const near = Math.hypot(...sub(p, sub([s[0], s[1], s[2]], this.origin)));
    this.root.visible = near > 2.2;
  }
  /** Keeps the run just finished as the one to beat. */
  keep() {
    try { localStorage.setItem(KEY + this.key, JSON.stringify({ o: this.origin, r: this.rec })); } catch { /* full: the time is kept, the ghost is not */ }
  }
}
