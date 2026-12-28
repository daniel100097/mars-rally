// Towns: what has been built where, how it is drawn, and what it does to the ground and to cars.
import {
  AdditiveBlending, BufferAttribute, BufferGeometry, CanvasTexture, CircleGeometry, Color, ConeGeometry, DoubleSide, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial,
  RepeatWrapping, SRGBColorSpace, Vector3,
} from 'three';
import { byId, lampPost, materials, parts, shuttle, type Building, type MatKey } from './city-models';
import { add, cross, dirOf, dot, latLonOf, len, norm, R, reject, scale, sub, type Vec } from './math';
import { heading, type Planet } from './planet';
import type { Game } from './wasm/core';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export type RoadKind = 'street' | 'avenue' | 'track';
export interface Item { t: string; lat: number; lon: number; a: number; h: number }
export interface Road { k: RoadKind; loop: boolean; p: [number, number, number][] }
export interface Town { id: string; name: string; lat: number; lon: number; items: Item[]; roads: Road[] }

export const ROADS: Record<RoadKind, { name: string; half: number; note: string }> = {
  street: { name: 'Street', half: 4.2, note: 'Two lanes and lamps' },
  avenue: { name: 'Avenue', half: 8, note: 'Four lanes, lit both sides' },
  track: { name: 'Race track', half: 6.5, note: 'Kerbs, no traffic. Close the loop to race it' },
};
const STEP = 4; // metres between a road's stored points

// ---- keeping towns ----
const KEY = 'mars-rally:towns';
export function savedTowns(): Town[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? v.filter(valid) : [];
  } catch {
    return [];
  }
}
export function valid(t: Town): boolean {
  const num = (...n: number[]) => n.every((x) => Number.isFinite(x));
  return !!t && typeof t.name === 'string' && typeof t.id === 'string' && num(t.lat, t.lon) && Array.isArray(t.items) && Array.isArray(t.roads)
    && t.items.length <= 4000 && t.roads.length <= 1000
    && t.items.every((i) => byId.has(i.t) && num(i.lat, i.lon, i.a, i.h)) && t.roads.every((r) => r.k in ROADS && Array.isArray(r.p) && r.p.length > 1 && r.p.length < 20000 && r.p.every((q) => num(...q)));
}
export function saveTown(t: Town): boolean {
  const all = savedTowns().filter((x) => x.id !== t.id);
  if (t.items.length || t.roads.length) all.unshift(t);
  try {
    localStorage.setItem(KEY, JSON.stringify(all));
    return true;
  } catch {
    return false;
  }
}

// ---- changes, as they are undone and as they travel between people building together ----
interface Part { items: Item[]; roads: Road[] }
export interface Edit { add: Part; cut: Part }
/** Things are known by what and where they are, so an edit works on anybody's copy of the town. */
export function applyEdit(t: Town, e: Edit) {
  const swap = <T>(have: T[], cut: T[], more: T[], key: (x: T) => string) => {
    const gone = new Set(cut.map(key)), kept = have.filter((x) => !gone.has(key(x))), there = new Set(kept.map(key));
    return [...kept, ...more.filter((x) => !there.has(key(x)))];
  };
  t.items = swap(t.items, e.cut.items, e.add.items, (i) => `${i.t},${i.lat},${i.lon},${i.a}`);
  t.roads = swap(t.roads, e.cut.roads, e.add.roads, (r) => `${r.k},${r.p.length},${r.p[0]},${r.p[r.p.length >> 1]}`);
}
export const validEdit = (e: Edit) => [e?.add, e?.cut].every((p) => valid({ id: '', name: '', lat: 0, lon: 0, ...p }));
/** The ground an edit touches. */
export function extent(e: Edit): { at: Vec; radius: number } {
  const p = [e.add, e.cut].flatMap((x) => [...x.items.map((i) => dirOf(i.lat, i.lon)), ...x.roads.flatMap((r) => r.p.map((q) => dirOf(q[0], q[1])))]);
  const at = norm(p.reduce((a, b) => add(a, b), [0, 0, 0]));
  return { at, radius: Math.max(...p.map((q) => len(sub(q, at)) * R)) + 90 };
}
const SHARED = '~shared';
/** Someone else's town gets a name tag of its own, so that keeping it never replaces one of yours. */
export const adopt = (t: Town): Town => ({ ...t, id: t.id.replace(SHARED, '') + SHARED });
/** Changed by yourself later on, it becomes a town of your own. */
export function own(t: Town) {
  if (!t.id.endsWith(SHARED)) return;
  saveTown({ ...t, items: [], roads: [] });
  t.id = String(Date.now());
}

const squeeze = async (b: Uint8Array<ArrayBuffer>, s: GenericTransformStream) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(s)).arrayBuffer());
export async function pack(t: Town): Promise<string> {
  const z = await squeeze(new TextEncoder().encode(JSON.stringify(t)), new CompressionStream('deflate-raw'));
  let s = '';
  for (const b of z) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export async function unpack(s: string): Promise<Town | null> {
  try {
    const raw = Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
    const t = JSON.parse(new TextDecoder().decode(await squeeze(raw, new DecompressionStream('deflate-raw'))));
    return valid(t) ? t : null;
  } catch {
    return null;
  }
}

// ---- geometry of roads ----
const pos = (p: [number, number, number], lift = 0): Vec => scale(dirOf(p[0], p[1]), R + p[2] + lift);
const near = (v: number, d: number) => Math.round(v * 10 ** d) / 10 ** d;

/** A curve through clicked points, then a grade a car can take: cut into the rises, filled over the dips. */
export function layRoad(game: Game, town: Town | null, k: RoadKind, clicks: Vec[], loop: boolean): Road | null {
  const pts = clicks.filter((p, i) => i === 0 || len(sub(p, clicks[i - 1])) > 3);
  if (pts.length < 2) return null;
  const n = pts.length, at = (i: number) => (loop ? pts[((i % n) + n) % n] : pts[Math.min(n - 1, Math.max(0, i))]);
  const fine: Vec[] = [];
  for (let i = 0; i < (loop ? n : n - 1); i++) {
    const [a, b, c, d] = [at(i - 1), at(i), at(i + 1), at(i + 2)], m = Math.max(2, Math.ceil(len(sub(c, b)) / 2));
    for (let j = 0; j < m; j++) {
      const t = j / m, t2 = t * t, t3 = t2 * t;
      // Catmull-Rom, a little tightened so straight clicks give straight roads
      const w = [-0.42 * t3 + 0.84 * t2 - 0.42 * t, 1.58 * t3 - 2.58 * t2 + 1, -1.58 * t3 + 2.16 * t2 + 0.42 * t, 0.42 * t3 - 0.42 * t2];
      fine.push([0, 1, 2].map((q) => a[q] * w[0] + b[q] * w[1] + c[q] * w[2] + d[q] * w[3]) as Vec);
    }
  }
  if (!loop) fine.push(pts[n - 1]);
  const out: Vec[] = [];
  let run = 0;
  fine.forEach((p, i) => {
    if (i) run += len(sub(p, fine[i - 1]));
    if (i === 0 || run >= STEP || (!loop && i === fine.length - 1)) { out.push(norm(p)); run = 0; }
  });
  if (out.length < 3) return null;
  const h = out.map((p) => game.ground(...p));
  if (h.some(Number.isNaN)) return null;
  const pin = out.map((p) => (town ? roadHeight(town, p) : null));
  pin.forEach((v, i) => { if (v !== null) h[i] = v; });
  const m = out.length, idx = (i: number) => (loop ? (i + m) % m : Math.min(m - 1, Math.max(0, i)));
  for (let r = 0; r < 90; r++) {
    const q = h.slice();
    for (let i = 0; i < m; i++) if (pin[i] === null && (loop || (i > 0 && i < m - 1))) h[i] = 0.25 * q[idx(i - 1)] + 0.5 * q[i] + 0.25 * q[idx(i + 1)];
  }
  const most = STEP * 0.17;
  for (let r = 0; r < 6; r++) {
    for (let i = 1; i < m; i++) if (pin[i] === null) h[i] = Math.min(h[i - 1] + most, Math.max(h[i - 1] - most, h[i]));
    for (let i = m - 2; i >= 0; i--) if (pin[i] === null) h[i] = Math.min(h[i + 1] + most, Math.max(h[i + 1] - most, h[i]));
  }
  return { k, loop, p: out.map((p, i) => { const [la, lo] = latLonOf(p); return [near(la, 7), near(lo, 7), near(h[i], 2)]; }) };
}

export interface OnRoad { road: Road; i: number; at: Vec; h: number; dir: Vec; off: number }
/** The nearest point of any road's middle line within `reach` metres past its edge. */
export function nearestRoad(town: Town, p: Vec, reach: number): OnRoad | null {
  const q = scale(norm(p), R);
  let best: OnRoad | null = null;
  for (const road of town.roads) {
    const n = road.p.length, edge = ROADS[road.k].half + reach;
    let prev = scale(dirOf(road.p[0][0], road.p[0][1]), R);
    for (let i = 1; i < n + (road.loop ? 1 : 0); i++) {
      const c = road.p[i % n], cur = scale(dirOf(c[0], c[1]), R), ab = sub(cur, prev), l = len(ab);
      const t = Math.min(1, Math.max(0, dot(sub(q, prev), ab) / (l * l || 1))), at = add(prev, ab, t), off = len(sub(q, at));
      if (off < edge && (!best || off < best.off)) best = { road, i: i - 1, at, h: road.p[i - 1][2] + (c[2] - road.p[i - 1][2]) * t, dir: norm(ab), off };
      prev = cur;
    }
  }
  return best;
}
const roadHeight = (town: Town, p: Vec): number | null => {
  const r = nearestRoad(town, p, -1.5);
  return r ? r.h : null;
};

export function stats(t: Town) {
  const s = { homes: 0, made: 0, used: 0, food: 0, water: 0, drink: 0, buildings: t.items.length, road: 0 };
  for (const i of t.items) {
    const b = byId.get(i.t)!.stats;
    s.homes += b.homes ?? 0;
    if ((b.power ?? 0) > 0) s.made += b.power!;
    else s.used -= b.power ?? 0;
    s.food += b.food ?? 0;
    if ((b.water ?? 0) > 0) s.water += b.water!;
    else s.drink -= b.water ?? 0;
  }
  s.road = t.roads.reduce((a, r) => a + r.p.length * STEP, 0) / 1000;
  const share = (a: number, b: number) => (b <= 0 ? 1 : Math.min(1, a / b));
  const power = share(s.made, s.used), water = share(s.water, s.drink), food = share(s.food, s.homes);
  return { ...s, power, people: Math.round(s.homes * Math.min(power, water, food)) };
}

function roadTexture(k: RoadKind) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 512;
  const g = c.getContext('2d')!, w = 256, h = 512;
  g.fillStyle = k === 'track' ? '#3b3634' : '#4d443f';
  g.fillRect(0, 0, w, h);
  for (let i = 0; i < 9000; i++) { g.fillStyle = `rgba(${Math.random() < 0.5 ? '20,14,12' : '170,130,105'},${Math.random() * 0.16})`; g.fillRect(Math.random() * w, Math.random() * h, 1 + Math.random() * 2, 1 + Math.random() * 3); }
  // dust blown in from the sides
  for (const s of [0, 1]) { const q = g.createLinearGradient(s * w, 0, s ? w - 46 : 46, 0); q.addColorStop(0, 'rgba(150,86,52,0.95)'); q.addColorStop(1, 'rgba(150,86,52,0)'); g.fillStyle = q; g.fillRect(0, 0, w, h); }
  g.fillStyle = '#e9ddcb';
  if (k === 'track') {
    for (let i = 0; i < 8; i++) for (const x of [16, w - 32]) { g.fillStyle = i % 2 ? '#d8421c' : '#efe8dc'; g.fillRect(x, i * 64, 16, 64); }
    g.fillStyle = 'rgba(20,16,15,0.35)';
    g.fillRect(74, 0, 34, h);
    g.fillRect(148, 0, 34, h);
  } else {
    for (const x of [24, w - 28]) g.fillRect(x, 0, 4, h);
    if (k === 'street') { g.fillRect(w / 2 - 2, 0, 4, h * 0.3); g.fillRect(w / 2 - 2, h / 2, 4, h * 0.3); }
    else {
      g.fillStyle = '#ffb347';
      g.fillRect(w / 2 - 5, 0, 3, h);
      g.fillRect(w / 2 + 2, 0, 3, h);
      g.fillStyle = '#e9ddcb';
      for (const x of [w * 0.29, w * 0.71]) for (const y of [0, h / 2]) g.fillRect(x - 1.5, y, 3, h * 0.26);
    }
  }
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  t.wrapT = RepeatWrapping;
  t.anisotropy = 8;
  return t;
}

/** Seconds of a flight: up and away, a while in orbit, then back down onto the pad. */
const UP = 34, AWAY = 26, DOWN = 30;
const flight = (t: number) => (t < 3 ? 0 : t < UP ? 2.6 * (t - 3) ** 2 * (1 + (t - 3) / 9) : t < UP + AWAY ? 1e6 : 2.1 * Math.max(0, UP + AWAY + DOWN - t) ** 2.05);

interface Mover { r: Road; s: number; way: 1 | -1; v: number }

export class City {
  readonly group = new Group();
  town: Town | null = null;
  /** Solid things that are not part of the town. */
  extra: number[] = [];
  /** Changes to the ground that are not part of the town: the track of the course being raced. */
  track: number[] = [];
  anchor: Vec = [0, 0, 0];
  private mats = materials();
  private roadMat: Record<RoadKind, MeshStandardMaterial>;
  private models: InstancedMesh[] = [];
  private roads = new Map<Road, Mesh>();
  private cars: InstancedMesh[] = [];
  private movers: Mover[] = [];
  private pool: MeshBasicMaterial;
  private rockets: { items: Item[]; meshes: InstancedMesh[]; at: Matrix4[] } = { items: [], meshes: [], at: [] };
  private flights = new Map<string, number>();
  private flame: Mesh<BufferGeometry, MeshBasicMaterial>;
  private nextLaunch = 45;
  /** Rocket exhaust and dust: position, strength 0..1. */
  onBlast: (p: Vec, k: number) => void = () => {};
  private power = 1;
  private tracked = false;

  constructor(private game: Game, private planet: Planet) {
    const mat = (k: RoadKind) => {
      const m = new MeshStandardMaterial({ map: roadTexture(k), roughness: 0.92, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -4 });
      // far off, coarser ground is drawn under the road: raise it a little with distance so it stays on top
      m.onBeforeCompile = (s) => { s.vertexShader = s.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed += normal * min(3.0, 0.0016 * length((modelMatrix * vec4(position, 1.0)).xyz));'); };
      return m;
    };
    this.roadMat = { street: mat('street'), avenue: mat('avenue'), track: mat('track') };
    this.flame = new Mesh(new ConeGeometry(3.4, 46, 28, 1, true).rotateX(Math.PI).translate(0, -20, 0), new MeshBasicMaterial({ color: new Color(3.2, 2.1, 1.1), transparent: true, opacity: 0.75, blending: AdditiveBlending, depthWrite: false, side: DoubleSide, fog: false }));
    this.flame.visible = false;
    this.flame.renderOrder = 40;
    this.flame.frustumCulled = false;
    this.group.add(this.flame);
    const c = document.createElement('canvas');
    c.width = c.height = 128;
    const g = c.getContext('2d')!, q = g.createRadialGradient(64, 64, 2, 64, 64, 64);
    q.addColorStop(0, 'rgba(255,170,84,0.9)');
    q.addColorStop(0.35, 'rgba(255,150,66,0.34)');
    q.addColorStop(1, 'rgba(255,130,50,0)');
    g.fillStyle = q;
    g.fillRect(0, 0, 128, 128);
    this.pool = new MeshBasicMaterial({ map: new CanvasTexture(c), transparent: true, blending: AdditiveBlending, depthWrite: false, fog: false, polygonOffset: true, polygonOffsetFactor: -6, polygonOffsetUnits: -12 });
  }

  /** Shows a town and shapes the ground for it. Pass null to clear away. */
  load(t: Town | null) {
    const old = this.town;
    this.town = t;
    if (!t && !old && !this.track.length && !this.tracked) return this.game.set_solids(new Float64Array(this.extra));
    this.tracked = this.track.length > 0;
    for (const m of this.roads.values()) { this.group.remove(m); m.geometry.dispose(); }
    this.roads.clear();
    if (t) this.anchor = scale(dirOf(t.lat, t.lon), R + (this.game.ground(...dirOf(t.lat, t.lon)) || 0));
    this.sync(this.anchor, 6000);
  }

  /** Call after any change; `around` and `radius` say where the ground must be redone. */
  sync(around: Vec, radius: number) {
    const t = this.town;
    this.draw();
    const e: number[] = [...this.track], s: number[] = [], paved: number[] = [];
    for (const r of t?.roads ?? []) {
      const half = ROADS[r.k].half + 1, p = r.loop ? [...r.p, r.p[0]] : r.p;
      e.push(1, 1 + p.length * 4, half);
      for (const q of p) e.push(...dirOf(q[0], q[1]), q[2]);
      r.p.forEach((q, i) => i % 2 || paved.push(...dirOf(q[0], q[1]), half));
    }
    for (const i of t?.items ?? []) {
      const b = byId.get(i.t)!, d = dirOf(i.lat, i.lon), f = heading(d, i.a), x = cross(f, d);
      if (b.ramp) e.push(2, 10, ...d, i.h, ...f, b.ramp.long, b.ramp.wide, b.ramp.rise);
      else e.push(3, 9, ...d, i.h, ...f, b.d * 2, b.w * 2);
      paved.push(...d, Math.max(b.w, b.d) * 1.1);
      for (const q of b.solids) s.push(...add(add(scale(d, R + i.h), x, q.x), f, -q.z), ...f, q.long, q.wide, q.tall, q.round ? 1 : 0);
    }
    this.game.set_solids(new Float64Array([...s, ...this.extra]));
    this.game.set_paved(new Float64Array(paved));
    this.planet.setEdits(new Float64Array(e), around, radius);
  }

  /** World matrix of a building, relative to the town's middle. */
  matrix(i: Pick<Item, 'lat' | 'lon' | 'a' | 'h'>, m = new Matrix4()): Matrix4 {
    const d = dirOf(i.lat, i.lon), f = heading(d, i.a), x = cross(f, d), p = sub(scale(d, R + i.h), this.anchor);
    return m.makeBasis(new Vector3(...x), new Vector3(...d), new Vector3(...scale(f, -1))).setPosition(...p);
  }

  private put(list: [MatKey, BufferGeometry][], at: Matrix4[], cast = true, to = this.models) {
    if (!at.length) return;
    for (const [k, g] of list) {
      const m = new InstancedMesh(g, this.mats.all[k], at.length);
      at.forEach((x, i) => m.setMatrixAt(i, x));
      m.castShadow = cast && k !== 'glass';
      m.receiveShadow = k !== 'glass';
      m.renderOrder = k === 'glass' ? 8 : 0;
      m.computeBoundingSphere();
      this.group.add(m);
      to.push(m);
    }
  }

  private draw() {
    for (const m of [...this.models, ...this.cars]) { this.group.remove(m); m.dispose(); }
    this.models = [];
    this.cars = [];
    this.movers = [];
    const t = this.town;
    this.group.visible = !!t;
    if (!t) return this.game.set_movers(new Float64Array(0));
    const by = new Map<Building, Matrix4[]>();
    for (const i of t.items) {
      const b = byId.get(i.t)!;
      by.set(b, [...(by.get(b) ?? []), this.matrix(i)]);
    }
    for (const [b, at] of by) this.put(parts(b), at);
    this.rockets = { items: t.items.filter((i) => i.t === 'pad'), meshes: [], at: [] };
    this.rockets.at = this.rockets.items.map((i) => this.matrix(i));
    this.put(parts(byId.get('pad')!, true), this.rockets.at, true, this.rockets.meshes);
    this.models.push(...this.rockets.meshes);
    for (const m of this.rockets.meshes) m.frustumCulled = false;
    this.power = stats(t).power;

    const keep = new Set(t.roads);
    for (const [r, m] of this.roads) if (!keep.has(r)) { this.group.remove(m); m.geometry.dispose(); this.roads.delete(r); }
    const posts: Matrix4[] = [], pools: Matrix4[] = [];
    t.roads.forEach((r, n) => {
      let m = this.roads.get(r);
      if (!m) {
        m = new Mesh(this.ribbon(r), this.roadMat[r.k]);
        m.receiveShadow = true;
        this.group.add(m);
        this.roads.set(r, m);
      }
      m.renderOrder = 1 + n;
      if (r.k === 'track') return;
      const gap = r.k === 'street' ? 9 : 10, half = ROADS[r.k].half;
      for (let i = 4; i < r.p.length - 3; i += gap) for (const side of r.k === 'street' ? [((i / gap) | 0) % 2 ? 1 : -1] : [-1, 1]) {
        const p = pos(r.p[i]), up = norm(p), f = norm(reject(sub(pos(r.p[i + 1]), p), up)), x = scale(cross(f, up), side), at = add(p, x, half + 0.9);
        const other = nearestRoad({ ...t, roads: t.roads.filter((q) => q !== r) }, at, 1);
        if (other || this.blocked(at, 1)) continue;
        // the arm (-z) reaches over the road
        const q = sub(at, this.anchor), X = cross(up, x);
        posts.push(new Matrix4().makeBasis(new Vector3(...X), new Vector3(...up), new Vector3(...x)).setPosition(...q));
        pools.push(new Matrix4().makeBasis(new Vector3(...X), new Vector3(...up), new Vector3(...x)).setPosition(...add(add(q, x, -1.6), up, 0.12)));
      }
    });
    this.put(mergeParts(lampPost()), posts);
    if (pools.length) {
      const m = new InstancedMesh(new CircleGeometry(13, 24).rotateX(-Math.PI / 2), this.pool, pools.length);
      pools.forEach((x, i) => m.setMatrixAt(i, x));
      m.computeBoundingSphere();
      m.renderOrder = 60;
      this.group.add(m);
      this.models.push(m);
    }
    for (const r of t.roads) {
      if (r.k === 'track' || r.p.length < 20) continue;
      const n = Math.min(14, Math.round((r.p.length * STEP) / 130));
      for (let i = 0; i < n && this.movers.length < 70; i++) this.movers.push({ r, s: ((i + 0.3) / n) * (r.p.length - 2) * STEP, way: i % 2 ? 1 : -1, v: 8 });
    }
    this.put(mergeParts(shuttle()), this.movers.map(() => new Matrix4()), true, this.cars);
    for (const c of this.cars) c.frustumCulled = false;
  }

  /** Whether a building stands within `gap` metres of a spot. */
  blocked(p: Vec, gap: number, skip?: Item): Item | null {
    const q = scale(norm(p), R);
    for (const i of this.town?.items ?? []) {
      if (i === skip) continue;
      const b = byId.get(i.t)!, d = dirOf(i.lat, i.lon), v = sub(q, scale(d, R));
      if (Math.abs(v[0]) > 60 || Math.abs(v[1]) > 60 || Math.abs(v[2]) > 60) continue;
      const f = heading(d, i.a);
      if (Math.abs(dot(v, f)) < b.d + gap && Math.abs(dot(v, cross(f, d))) < b.w + gap) return i;
    }
    return null;
  }

  private ribbon(r: Road): BufferGeometry {
    const p = r.loop ? [...r.p, r.p[0]] : r.p, n = p.length, half = ROADS[r.k].half;
    const cols = [[-half - 1.1, -0.5, 0], [-half, 0, 0.06], [0, 0.05, 0.5], [half, 0, 0.94], [half + 1.1, -0.5, 1]];
    const P = new Float32Array(n * 5 * 3), N = new Float32Array(n * 5 * 3), U = new Float32Array(n * 5 * 2), idx: number[] = [];
    let run = 0;
    for (let i = 0; i < n; i++) {
      const c = pos(p[i], 0.07), up = norm(c);
      const a = pos(p[i > 0 ? i - 1 : r.loop ? n - 2 : 0]), b = pos(p[i < n - 1 ? i + 1 : r.loop ? 1 : n - 1]);
      const f = norm(reject(sub(b, a), up)), x = cross(f, up), slope = norm(cross(x, norm(sub(b, a))));
      if (i) run += len(sub(c, pos(p[i - 1], 0.07)));
      cols.forEach(([o, y, u], j) => {
        const k = i * 5 + j, q = sub(add(add(c, x, o), up, y), this.anchor);
        P.set(q, k * 3);
        N.set(slope, k * 3);
        U.set([u, run / (half * 4)], k * 2);
        if (i < n - 1 && j < 4) idx.push(k, k + 1, k + 5, k + 1, k + 6, k + 5);
      });
    }
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(P, 3));
    g.setAttribute('normal', new BufferAttribute(N, 3));
    g.setAttribute('uv', new BufferAttribute(U, 2));
    g.setIndex(idx);
    g.computeBoundingSphere();
    return g;
  }
  /** For showing a road before it is built. */
  preview(r: Road) {
    return this.ribbon(r);
  }

  private padKey = (i: Item) => `${i.lat},${i.lon}`;
  /** Off when someone else in the room decides when the shuttles fly. */
  timetable = true;
  onLaunch: (pad: string) => void = () => {};
  launch(i: Item) {
    this.lift(this.padKey(i));
    this.onLaunch(this.padKey(i));
  }
  lift(pad: string) {
    if (!this.flights.has(pad) && this.rockets.items.some((i) => this.padKey(i) === pad)) this.flights.set(pad, 0);
  }
  /** Rockets under way. */
  private fly(dt: number) {
    const { items, meshes, at } = this.rockets;
    this.flame.visible = false;
    if (!items.length) return;
    if (this.timetable && (this.nextLaunch -= dt) < 0) {
      this.nextLaunch = 100 + Math.random() * 120;
      this.launch(items[Math.floor(Math.random() * items.length)]);
    }
    if (!this.flights.size) return;
    items.forEach((it, i) => {
      const key = this.padKey(it), t = this.flights.get(key);
      if (t === undefined) return;
      const n = t + dt, done = n > UP + AWAY + DOWN, h = done ? 0 : flight(n), m = at[i].clone(), up = dirOf(it.lat, it.lon);
      if (done) this.flights.delete(key);
      else this.flights.set(key, n);
      m.elements[12] += up[0] * h;
      m.elements[13] += up[1] * h;
      m.elements[14] += up[2] * h;
      for (const g of meshes) { g.setMatrixAt(i, m); g.instanceMatrix.needsUpdate = true; }
      const burning = !done && h < 60000 && (n < UP || n > UP + AWAY + DOWN - 14);
      if (!burning || n < 0.6) return;
      const k = 0.85 + Math.random() * 0.3, y = 4.5;
      this.flame.visible = true;
      this.flame.matrixAutoUpdate = false;
      this.flame.matrix.copy(m).multiply(new Matrix4().makeTranslation(0, y, 0)).multiply(new Matrix4().makeScale(k, h < 40 ? 0.35 + h / 60 : k * 1.05, k));
      if (h < 90) this.onBlast(add(pos([it.lat, it.lon, it.h]), up, 0.6), 1 - h / 90);
    });
  }

  update(cam: Vec, dt: number, night: number, time: number, player: Vec | null) {
    if (!this.town) return;
    this.group.position.set(...sub(this.anchor, cam));
    this.mats.light(night, this.power, time);
    this.fly(dt);
    this.pool.opacity = night * 0.17 * this.power;
    this.pool.visible = night > 0.03;
    if (!this.movers.length || !this.cars.length) return;
    const solid: number[] = [], m = new Matrix4();
    this.movers.forEach((c, i) => {
      const n = c.r.p.length, total = (n - (c.r.loop ? 0 : 1)) * STEP, half = ROADS[c.r.k].half;
      const spot = (s: number) => {
        const w = c.r.loop ? ((s % total) + total) % total : Math.min(total - 0.01, Math.max(0, s)), k = Math.floor(w / STEP), t = w / STEP - k;
        const [a, b] = [pos(c.r.p[k % n]), pos(c.r.p[(k + 1) % n])];
        return { p: add(a, sub(b, a), t), f: norm(sub(b, a)) };
      };
      const { p, f } = spot(c.s), up = norm(p), d = norm(reject(scale(f, c.way), up)), x = cross(d, up);
      const at = add(p, x, half * 0.48);
      // give way to the player, and to whoever is ahead
      const ahead = (q: Vec, r: number) => { const v = sub(q, at), u = dot(v, d); return u > 0 && u < r && Math.abs(dot(v, x)) < 3; };
      const stop = (player && ahead(player, 16)) || this.movers.some((o) => o !== c && o.r === c.r && o.way === c.way && (((o.s - c.s) * c.way + total) % total) < 9);
      c.v += ((stop ? 0 : c.r.k === 'avenue' ? 13 : 8.5) - c.v) * Math.min(1, dt * 2.5);
      c.s += c.way * c.v * dt;
      if (c.r.loop) c.s = (c.s + total) % total;
      else if (c.s < 6 || c.s > total - 6) { c.s = Math.min(total - 6, Math.max(6, c.s)); c.way = -c.way as 1 | -1; }
      m.makeBasis(new Vector3(...x), new Vector3(...up), new Vector3(...scale(d, -1))).setPosition(...sub(add(at, up, 0.08), this.anchor));
      for (const g of this.cars) g.setMatrixAt(i, m);
      if (player && len(sub(player, at)) < 60) solid.push(...at, ...d, 2.4, 1.1, 2.3, 0);
    });
    for (const g of this.cars) g.instanceMatrix.needsUpdate = true;
    this.game.set_movers(new Float64Array(solid));
  }
}

function mergeParts(list: [MatKey, BufferGeometry][]): [MatKey, BufferGeometry][] {
  const by = new Map<MatKey, BufferGeometry[]>();
  for (const [k, g] of list) {
    const f = g.index ? g.toNonIndexed() : g;
    by.set(k, [...(by.get(k) ?? []), f]);
  }
  return [...by].map(([k, g]) => [k, mergeGeometries(g)!]);
}
