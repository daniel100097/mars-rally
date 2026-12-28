// The machines people have sent, standing where they really are. Curiosity and Perseverance are still driving: their
// places are read from NASA when the game starts.
import { AdditiveBlending, BoxGeometry, CanvasTexture, CatmullRomCurve3, CylinderGeometry, DoubleSide, Group, LatheGeometry, Matrix4, Mesh, MeshBasicMaterial, SphereGeometry, TubeGeometry, Vector2, Vector3, type BufferGeometry } from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { materials, type MatKey } from './city-models';
import { add, arc, cross, dirOf, len, norm, R, reject, scale, sub, type Vec } from './math';
import { heading } from './planet';
import type { Game } from './wasm/core';

type Part = [MatKey, BufferGeometry];
export interface Robot { id: string; name: string; note: string; fact: string; lat: number; lon: number; yaw: number; model: 'big' | 'mer' | 'wings' | 'disc' | 'viking' | 'petal' | 'beagle'; live?: string }

export const ROBOTS: Robot[] = [
  { id: 'curiosity', name: 'Curiosity', note: 'Driving since 2012', fact: 'Climbing Mount Sharp since 2014', lat: -4.82915, lon: 137.38969, yaw: 139, model: 'big', live: 'MSL' },
  { id: 'perseverance', name: 'Perseverance', note: 'Driving since 2021', fact: 'Collecting rock for a trip to Earth', lat: 18.43556, lon: 77.23274, yaw: -11, model: 'big', live: 'M20' },
  { id: 'opportunity', name: 'Opportunity', note: '2004 to 2018, 45 km', fact: 'Built for 90 days, it drove for 14 years', lat: -2.325, lon: -5.353, yaw: 95, model: 'mer' },
  { id: 'spirit', name: 'Spirit', note: '2004 to 2010', fact: 'Stuck in soft sand at Troy, beside Home Plate', lat: -14.6017, lon: 175.5253, yaw: 200, model: 'mer' },
  { id: 'insight', name: 'InSight', note: '2018 to 2022', fact: 'Listened to more than 1,300 marsquakes', lat: 4.5024, lon: 135.6234, yaw: 0, model: 'disc' },
  { id: 'phoenix', name: 'Phoenix', note: '2008, far north', fact: 'Dug up water ice, then winter buried it', lat: 68.2188, lon: -125.7492, yaw: 0, model: 'disc' },
  { id: 'viking1', name: 'Viking 1', note: '1976 to 1982', fact: 'The first long stay on Mars', lat: 22.27, lon: -47.95, yaw: 140, model: 'viking' },
  { id: 'viking2', name: 'Viking 2', note: '1976 to 1980', fact: 'Photographed frost on Utopia Planitia', lat: 47.64, lon: 134.29, yaw: 30, model: 'viking' },
  { id: 'pathfinder', name: 'Pathfinder', note: '1997, with Sojourner', fact: 'Bounced to a stop in airbags', lat: 19.095, lon: -33.253, yaw: 60, model: 'petal' },
  { id: 'zhurong', name: 'Zhurong', note: '2021 to 2022', fact: 'China\'s first rover on Mars', lat: 25.04, lon: 109.92, yaw: 180, model: 'wings' },
  { id: 'beagle', name: 'Beagle 2', note: '2003, found in 2015', fact: 'Landed safely, but one panel never opened', lat: 11.5265, lon: 90.4295, yaw: 0, model: 'beagle' },
];

const box = (x: number, y: number, z: number, w: number, h: number, d: number) => new BoxGeometry(w, h, d).translate(x, y, z);
const rod = (a: number[], b: number[], r = 0.03) => new TubeGeometry(new CatmullRomCurve3([new Vector3(...a), new Vector3(...b)]), 1, r, 8);
const wheel = (x: number, z: number, r: number, w: number): Part[] => [
  ['steel', new CylinderGeometry(r, r, w, 24, 1, true).rotateZ(Math.PI / 2).translate(x, r, z)], ['dark', new CylinderGeometry(r * 0.96, r * 0.96, w * 0.7, 24).rotateZ(Math.PI / 2).translate(x, r, z)], ['metal', new CylinderGeometry(r * 0.25, r * 0.25, w * 1.1, 12).rotateZ(Math.PI / 2).translate(x, r, z)],
  ...Array.from({ length: 14 }, (_, i): Part => ['metal', box(0, r, 0, w, 0.02, 0.03).rotateX((i / 14) * 6.283).translate(x, r, z)]),
];
/** Six wheels on rocker and bogie arms: one arm runs forward from the pivot, the other back to a pair of wheels. */
const legs = (w: number, l: number, r: number, h: number): Part[] => [-1, 1].flatMap((s): Part[] => {
  const x = s * (w - r * 0.75), t = r * 0.15, top = r * 2.35, pivot = [x * 0.86, h, 0.12 * l], bogie = [x, top * 1.08, 0.55 * l];
  return [
    ...[-l, 0.08 * l, l].flatMap((z): Part[] => [...wheel(s * w, z, r, r * 0.85), ['metal', rod([x, top, z], [x, r, z], t)], ['metal', rod([x, r, z], [s * w, r, z], t * 0.9)], ['dark', new CylinderGeometry(t * 1.7, t * 1.7, r * 0.45, 12).translate(x, top, z)]]),
    ['metal', rod(pivot, [x, top * 1.25, -l * 0.72], t)], ['metal', rod([x, top * 1.25, -l * 0.72], [x, top, -l], t)], ['metal', rod(pivot, bogie, t)],
    ['metal', rod(bogie, [x, top, 0.08 * l], t * 0.9)], ['metal', rod(bogie, [x, top, l], t * 0.9)],
    ['dark', new CylinderGeometry(t * 2, t * 2, t * 3, 14).rotateZ(Math.PI / 2).translate(x * 0.9, h, 0.12 * l)], ['dark', new CylinderGeometry(t * 1.7, t * 1.7, t * 2.6, 14).rotateZ(Math.PI / 2).translate(x, top * 1.08, 0.55 * l)],
  ];
});
const lathe = (p: number[][], n = 32) => new LatheGeometry(p.map(([a, b]) => new Vector2(a, b)), n);

const MODELS: Record<Robot['model'], () => Part[]> = {
  big: () => [
    ...legs(1.22, 1.1, 0.262, 0.78),
    ['hull', new RoundedBoxGeometry(1.2, 0.44, 1.7, 3, 0.05).translate(0, 1.0, 0.05)], ['metal', new RoundedBoxGeometry(1.34, 0.06, 1.9, 2, 0.02).translate(0, 1.24, 0.05)], ['dark', box(0.1, 1.30, 0.45, 0.62, 0.07, 0.46)], ['accent', box(-0.42, 1.29, 0.62, 0.22, 0.05, 0.22)], ['hull', new CylinderGeometry(0.13, 0.13, 0.16, 18).translate(0.42, 1.34, -0.15)], ['dark', box(0, 0.95, -0.82, 0.7, 0.26, 0.05)], ['metal', rod([0.2, 1.26, 0.8], [0.2, 1.9, 0.86], 0.014)],
    ['dark', new CylinderGeometry(0.32, 0.32, 0.66, 20).rotateX(Math.PI / 2 - 0.55).translate(0, 1.18, 1.28)], ...Array.from({ length: 8 }, (_, i): Part => ['metal', box(0, 0.36, 0, 0.03, 0.2, 0.62).rotateZ((i / 8) * 6.283).rotateX(-0.55).translate(0, 1.18, 1.28)]),
    ['metal', rod([-0.45, 1.24, -0.55], [-0.45, 2.02, -0.6], 0.045)], ['hull', box(-0.45, 2.12, -0.64, 0.42, 0.22, 0.28)], ['dark', new CylinderGeometry(0.07, 0.07, 0.05, 16).rotateX(Math.PI / 2).translate(-0.45, 2.15, -0.79)], ['dark', new CylinderGeometry(0.035, 0.035, 0.05, 12).rotateX(Math.PI / 2).translate(-0.6, 2.08, -0.79)],
    ['metal', rod([0.4, 0.95, -0.85], [0.55, 1.25, -1.6], 0.05)], ['metal', rod([0.55, 1.25, -1.6], [0.15, 0.72, -2.05], 0.045)], ['dark', new CylinderGeometry(0.17, 0.2, 0.34, 14).translate(0.15, 0.62, -2.1)],
    ['metal', new CylinderGeometry(0.2, 0.2, 0.03, 6).rotateX(1.2).translate(0.42, 1.52, 0.55)], ['metal', rod([0.42, 1.25, 0.6], [0.42, 1.5, 0.56], 0.02)],
  ],
  mer: () => [
    ...legs(1.0, 0.68, 0.13, 0.46), ['hull', box(0, 0.58, 0, 0.6, 0.24, 0.85)],
    ['solar', box(0, 0.73, 0.1, 1.1, 0.025, 1.3)], ['solar', box(-0.85, 0.75, -0.02, 0.6, 0.025, 0.8).rotateZ(-0.04)], ['solar', box(0.85, 0.75, -0.02, 0.6, 0.025, 0.8).rotateZ(0.04)], ['solar', box(0, 0.75, 0.98, 0.8, 0.025, 0.42)],
    ['metal', rod([-0.25, 0.73, -0.5], [-0.25, 1.4, -0.5], 0.035)], ['hull', box(-0.25, 1.46, -0.5, 0.34, 0.1, 0.12)], ['metal', new CylinderGeometry(0.14, 0.14, 0.03, 20).rotateX(0.9).translate(0.3, 1.0, 0.1)],
    ['metal', rod([0.1, 0.5, -0.45], [0.15, 0.42, -0.95], 0.03)], ['dark', new CylinderGeometry(0.06, 0.06, 0.16, 10).rotateX(0.5).translate(0.15, 0.36, -1.0)],
  ],
  wings: () => [
    ...legs(0.92, 0.85, 0.15, 0.55), ['hull', box(0, 0.72, 0, 0.8, 0.32, 1.1)], ['solar', box(0, 0.91, 0, 0.85, 0.02, 1.1)],
    ...[-1, 1].flatMap((s): Part[] => [['solar', box(s * 0.98, 1.0, 0.52, 1.0, 0.02, 1.05).rotateZ(s * 0.08)], ['solar', box(s * 0.98, 1.0, -0.56, 1.0, 0.02, 1.0).rotateZ(s * 0.08)]]),
    ['metal', rod([0, 0.9, -0.5], [0, 1.75, -0.55], 0.04)], ['hull', box(0, 1.82, -0.58, 0.5, 0.14, 0.16)], ['accent', box(0, 0.74, -0.56, 0.3, 0.18, 0.02)],
  ],
  disc: () => [
    ['metal', new CylinderGeometry(0.78, 0.78, 0.18, 8).translate(0, 0.95, 0)], ['hull', box(0, 1.14, 0.1, 0.9, 0.24, 0.6)],
    ...[-1, 1].flatMap((s): Part[] => [['solar', new CylinderGeometry(1.08, 1.08, 0.02, 10).translate(s * 2.0, 1.02, 0)], ['metal', rod([s * 0.7, 0.98, 0], [s * 1.1, 1.0, 0], 0.03)]]),
    ...Array.from({ length: 3 }, (_, i): Part[] => { const a = (i / 3) * 6.283 + 0.5, [c, s] = [Math.cos(a), Math.sin(a)]; return [['metal', rod([c * 0.65, 0.9, s * 0.65], [c * 1.25, 0.06, s * 1.25], 0.03)], ['metal', new CylinderGeometry(0.17, 0.17, 0.05, 16).translate(c * 1.25, 0.04, s * 1.25)]]; }).flat(),
    ['metal', rod([0.4, 1.1, -0.6], [0.5, 1.55, -1.1], 0.03)], ['metal', rod([0.5, 1.55, -1.1], [0.35, 0.5, -1.75], 0.03)], ['hull', lathe([[0, 0.34], [0.2, 0.28], [0.32, 0.12], [0.36, 0]], 24).translate(-0.6, 0.02, -1.7)], ['metal', rod([-0.3, 1.2, 0.2], [-0.3, 1.8, 0.2], 0.025)],
  ],
  viking: () => [
    ['hull', new CylinderGeometry(1.25, 1.25, 0.46, 6).translate(0, 1.0, 0)], ['metal', new CylinderGeometry(1.1, 1.1, 0.06, 6).translate(0, 1.26, 0)], ['hull', new SphereGeometry(0.36, 24, 16).translate(1.35, 1.05, 0.5)], ['hull', new SphereGeometry(0.36, 24, 16).translate(-1.35, 1.05, 0.5)],
    ...[-0.5, 0.5].flatMap((x): Part[] => [['dark', new CylinderGeometry(0.29, 0.34, 0.5, 18).translate(x, 1.52, 0.45)], ['metal', new CylinderGeometry(0.13, 0.13, 0.5, 14).translate(x, 1.55, -0.6)], ['dark', new CylinderGeometry(0.14, 0.14, 0.1, 14).translate(x, 1.85, -0.6)]]),
    ...Array.from({ length: 3 }, (_, i): Part[] => { const a = (i / 3) * 6.283 + Math.PI / 2, [c, s] = [Math.cos(a), Math.sin(a)]; return [['metal', rod([c * 1.05, 0.95, s * 1.05], [c * 1.7, 0.1, s * 1.7], 0.05)], ['metal', rod([c * 0.8, 0.78, s * 0.8], [c * 1.65, 0.12, s * 1.65], 0.03)], ['metal', new CylinderGeometry(0.16, 0.16, 0.06, 16).translate(c * 1.7, 0.05, s * 1.7)]]; }).flat(),
    ['metal', rod([0, 1.26, 0.1], [0, 2.2, 0.2], 0.035)], ['hull', lathe([[0, 0], [0.2, 0.03], [0.38, 0.13]], 28).rotateX(1.0).translate(0, 2.25, 0.25)], ['metal', rod([0.2, 1.0, -1.05], [0.25, 0.7, -2.6], 0.03)], ['dark', box(0.25, 0.62, -2.7, 0.14, 0.12, 0.24)],
  ],
  petal: () => [
    ['solar', new CylinderGeometry(0.85, 0.85, 0.05, 3).translate(0, 0.42, 0)], ...Array.from({ length: 3 }, (_, i): Part => ['solar', new CylinderGeometry(0.8, 0.8, 0.04, 3).rotateY(Math.PI).translate(0, 0.3, 1.25).rotateY((i / 3) * 6.283)]),
    ...Array.from({ length: 6 }, (_, i): Part => { const a = (i / 6) * 6.283; return ['stone', new SphereGeometry(0.42, 14, 10).scale(1.3, 0.42, 1).translate(Math.cos(a) * 1.5, 0.1, Math.sin(a) * 1.5)]; }),
    ['hull', box(0, 0.6, 0, 0.45, 0.3, 0.45)], ['metal', rod([0, 0.7, 0], [0, 1.5, 0], 0.03)], ['hull', box(0, 1.56, 0, 0.2, 0.14, 0.16)],
    // Sojourner, no bigger than a microwave oven
    ...legs(0.24, 0.24, 0.065, 0.2).map(([m, g]): Part => [m, g.translate(-2.6, 0, -1.6)]), ['hull', box(-2.6, 0.25, -1.6, 0.36, 0.1, 0.5)], ['solar', box(-2.6, 0.31, -1.6, 0.42, 0.015, 0.6)], ['metal', rod([-2.42, 0.3, -1.4], [-2.42, 0.75, -1.4], 0.008)],
  ],
  beagle: () => [
    ['dark', lathe([[0, 0], [0.36, 0.02], [0.47, 0.14], [0.45, 0.16]], 28)], ['metal', box(0, 0.18, 0, 0.5, 0.12, 0.4)], ['hull', lathe([[0, 0], [0.36, 0.02], [0.47, 0.14]], 28).rotateX(-2.3).translate(0, 0.5, 0.62)],
    ...[0.7, 1.9].map((a): Part => ['solar', new CylinderGeometry(0.3, 0.3, 0.02, 24).translate(Math.sin(a) * 0.8, 0.12, -Math.cos(a) * 0.8)]), ['metal', rod([0.15, 0.2, -0.1], [0.3, 0.55, -0.4], 0.015)],
  ],
};

const FOUND = 'mars-rally:found';
export const found = new Set<string>((() => { try { return JSON.parse(localStorage.getItem(FOUND) ?? '[]'); } catch { return []; } })());

export class Robots {
  readonly group = new Group();
  private at: Robot | null = null;
  private spot: Vec = [0, 0, 0];
  private beam: Mesh;
  private mats = materials().all;
  private level = -1;
  onFound: (r: Robot, first: boolean) => void = () => {};

  constructor(private game: Game) {
    const c = document.createElement('canvas');
    c.width = 1;
    c.height = 64;
    const g = c.getContext('2d')!, q = g.createLinearGradient(0, 0, 0, 64);
    q.addColorStop(0, 'rgba(120,190,255,0)');
    q.addColorStop(1, 'rgba(120,190,255,0.55)');
    g.fillStyle = q;
    g.fillRect(0, 0, 1, 64);
    this.beam = new Mesh(new CylinderGeometry(1.1, 0.35, 260, 16, 1, true).translate(0, 132, 0), new MeshBasicMaterial({ map: new CanvasTexture(c), transparent: true, blending: AdditiveBlending, depthWrite: false, side: DoubleSide, fog: false }));
    this.beam.renderOrder = 30;
    this.group.visible = false;
  }

  /** Asks NASA where the two working rovers are today. */
  async locate() {
    await Promise.all(ROBOTS.filter((r) => r.live).map(async (r) => {
      const d = await fetch(`https://mars.nasa.gov/mmgis-maps/${r.live}/Layers/json/${r.live}_waypoints_current.json`, { signal: AbortSignal.timeout(6000) }).then((x) => x.json()).catch(() => null);
      const p = d?.features?.at(-1)?.properties;
      if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon) || arc(dirOf(p.lat, p.lon), dirOf(r.lat, r.lon)) > 60000) return;
      [r.lat, r.lon] = [p.lat, p.lon];
      if (Number.isFinite(p.yaw_rad)) r.yaw = (p.yaw_rad * 180) / Math.PI;
      r.note = `Sol ${Number(p.sol).toLocaleString('en')}, ${(p.dist_total_m / 1000).toFixed(1)} km so far`;
    }));
  }

  /** A good place to start from: 90 m off, looking at it. */
  static approach(r: Robot): { at: Vec; dir: Vec } {
    const d = dirOf(r.lat, r.lon), f = heading(d, r.yaw + 25), at = norm(add(scale(d, R), f, 90));
    return { at, dir: norm(reject(sub(d, at), at)) };
  }

  /** The machine within sight of a place, if any; `solids` go to the town's list of things to bump into. */
  near(place: Vec): number[] {
    const r = ROBOTS.find((x) => arc(place, dirOf(x.lat, x.lon)) < 9000) ?? null;
    if (r === this.at) return r ? this.solid(r) : [];
    this.group.clear();
    this.at = r;
    this.level = -1;
    if (!r) return [];
    const by = new Map<MatKey, BufferGeometry[]>();
    for (const [k, g] of MODELS[r.model]()) {
      const f = g.index ? g.toNonIndexed() : g;
      by.set(k, [...(by.get(k) ?? []), f]);
    }
    for (const [k, g] of by) {
      const m = new Mesh(mergeGeometries(g)!, this.mats[k]);
      m.castShadow = m.receiveShadow = true;
      this.group.add(m);
    }
    this.group.add(this.beam);
    return this.solid(r);
  }
  private solid(r: Robot): number[] {
    const d = dirOf(r.lat, r.lon), s = r.model === 'beagle' ? 0.6 : r.model === 'big' ? 1.6 : 1.3;
    return [...scale(d, R + (this.game.ground(...d) || 0)), ...heading(d, r.yaw), s, s, 2.2, 1];
  }

  update(cam: Vec, player: Vec | null, time: number) {
    const r = this.at;
    this.group.visible = !!r;
    if (!r) return;
    const d = dirOf(r.lat, r.lon), lv = this.game.ground_level(...d);
    if (lv !== this.level) {
      this.level = lv;
      const n = this.game.normal(...d, 1.4) as unknown as Vec, f = norm(reject(heading(d, r.yaw), n)), x = cross(f, n);
      this.spot = scale(d, R + (this.game.ground(...d) || 0));
      this.group.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(new Vector3(...x), new Vector3(...n), new Vector3(...scale(f, -1))));
    }
    this.group.position.set(...sub(this.spot, cam));
    const dist = player ? len(sub(player, this.spot)) : 1e9, far = len(sub(cam, this.spot));
    const m = this.beam.material as MeshBasicMaterial;
    m.opacity = (found.has(r.id) ? 0.35 : 0.8) * Math.min(1, Math.max(0, (far - 25) / 60)) * (0.85 + 0.15 * Math.sin(time * 3));
    this.beam.scale.set(Math.max(1, far / 260), 1, Math.max(1, far / 260));
    if (dist < 13 && !this.told) {
      this.told = true;
      const first = !found.has(r.id);
      found.add(r.id);
      try { localStorage.setItem(FOUND, JSON.stringify([...found])); } catch { /* private window */ }
      this.onFound(r, first);
    } else if (dist > 60) this.told = false;
  }
  private told = false;
  get here() { return this.at; }
}
