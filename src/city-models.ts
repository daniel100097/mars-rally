// The colony catalogue. Every building is modelled in code: parts by material, solid shapes to bump into, and what it
// gives or uses. Local axes: +x right, +y up, -z the front, which faces the road.
import {
  BoxGeometry, BufferGeometry, CanvasTexture, CapsuleGeometry, CatmullRomCurve3, CircleGeometry, CylinderGeometry, DoubleSide, IcosahedronGeometry,
  LatheGeometry, MeshStandardMaterial, RepeatWrapping, RingGeometry, SphereGeometry, SRGBColorSpace, TorusGeometry, TubeGeometry, Vector2, Vector3,
} from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

export type MatKey = 'hull' | 'window' | 'glass' | 'metal' | 'steel' | 'dark' | 'stone' | 'green' | 'solar' | 'accent' | 'lamp' | 'beacon' | 'paint' | 'crowd' | 'soil';
type Part = [MatKey, BufferGeometry];
export interface SolidBox { x: number; z: number; long: number; wide: number; tall: number; round?: boolean }
export interface Stats { homes: number; power: number; food: number; water: number }
export interface Building {
  id: string;
  name: string;
  group: 'Homes' | 'Supply' | 'Fun';
  /** Footprint: half width (x) and half depth (z), graded level. */
  w: number;
  d: number;
  stats: Partial<Stats>;
  note: string;
  solids: SolidBox[];
  make: () => Part[];
  ramp?: { long: number; wide: number; rise: number };
  /** A part that comes and goes: the rocket on its pad. */
  rider?: () => Part[];
}

const box = (x: number, y: number, z: number, w: number, h: number, d: number, r = 0) => (r ? new RoundedBoxGeometry(w, h, d, 3, r) : new BoxGeometry(w, h, d)).translate(x, y, z);
const cyl = (x: number, y: number, z: number, r: number, h: number, seg = 32, top = r) => new CylinderGeometry(top, r, h, seg).translate(x, y, z);
const pipe = (pts: number[][], r: number, seg = 24) => new TubeGeometry(new CatmullRomCurve3(pts.map((p) => new Vector3(...p)), false, 'catmullrom', 0.1), seg, r, 8);
const many = <T>(n: number, f: (i: number) => T[]) => Array.from({ length: n }, (_, i) => f(i)).flat();
const spin = (g: BufferGeometry, a: number) => g.rotateY(a);
/** A repeatable random stream, so a model looks the same every time. */
const dice = (seed: number) => () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

/** Scales a face's texture so windows and panels keep one size in metres whatever the wall. */
function metres(g: BufferGeometry, u: number, v: number) {
  const uv = g.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * u, uv.getY(i) * v);
  return g;
}
const wall = (x: number, y: number, z: number, w: number, h: number, d: number) => metres(new BoxGeometry(w, h, d), Math.max(1, Math.round(Math.max(w, d) / 4)), Math.max(1, Math.round(h / 3.5))).translate(x, y, z);

function tree(x: number, y: number, z: number, s: number): Part[] {
  return [
    ['dark', cyl(x, y + s * 0.5, z, 0.09 * s, s, 6)],
    ['green', new IcosahedronGeometry(0.75 * s, 1).scale(1, 1.15, 1).translate(x, y + 1.5 * s, z)],
    ['green', new IcosahedronGeometry(0.5 * s, 1).translate(x + 0.4 * s, y + 1.1 * s, z + 0.25 * s)],
  ];
}

/** Hoops and meridians over a dome. */
function ribs(r: number, h: number, n: number, y: number): Part[] {
  return [
    ...many<Part>(n, (i) => {
      const a = (i / n) * Math.PI * 2;
      return [['metal', pipe(many(9, (k) => { const t = (k / 8) * (Math.PI / 2); return [[Math.cos(a) * Math.cos(t) * r, y + Math.sin(t) * h, Math.sin(a) * Math.cos(t) * r]]; }), 0.07)]];
    }),
    ...[0.32, 0.62, 0.86].map((t): Part => ['metal', new TorusGeometry(r * Math.cos((t * Math.PI) / 2), 0.06, 6, 64).rotateX(Math.PI / 2).translate(0, y + Math.sin((t * Math.PI) / 2) * h, 0)]),
  ];
}
const dome = (r: number, h: number, y: number) => new SphereGeometry(r, 48, 20, 0, Math.PI * 2, 0, Math.PI / 2).scale(1, h / r, 1).translate(0, y, 0);

/** Lattice mast up to height h. */
function lattice(h: number, base: number, top: number, bays: number): Part[] {
  const out: Part[] = [];
  const at = (y: number, i: number) => {
    const r = base + (top - base) * (y / h), a = (i / 4) * Math.PI * 2 + Math.PI / 4;
    return [Math.cos(a) * r, y, Math.sin(a) * r];
  };
  for (let i = 0; i < 4; i++) {
    out.push(['metal', pipe([at(0, i), at(h, i)], 0.11, 1)]);
    for (let b = 0; b < bays; b++) {
      const y0 = (h * b) / bays, y1 = (h * (b + 1)) / bays;
      out.push(['metal', pipe([at(y0, i), at(y1, i + 1)], 0.05, 1)], ['metal', pipe([at(y0, i + 1), at(y1, i)], 0.05, 1)], ['metal', pipe([at(y1, i), at(y1, i + 1)], 0.06, 1)]);
    }
  }
  return out;
}
const dish = (x: number, y: number, z: number, r: number, yaw: number, pitch: number): Part[] => {
  const place = (g: BufferGeometry) => g.rotateX(pitch).rotateY(yaw).translate(x, y, z);
  return [
    ['hull', place(new LatheGeometry(many(9, (i) => [new Vector2((i / 8) * r, (i / 8) ** 2 * r * 0.34)]), 32).rotateX(-Math.PI / 2))],
    ['dark', place(new CylinderGeometry(0.03 * r, 0.03 * r, r * 0.6, 6).rotateX(Math.PI / 2).translate(0, 0, -r * 0.3))],
    ['accent', place(new SphereGeometry(0.09 * r, 10, 8).translate(0, 0, -r * 0.62))],
  ];
};

/** A lying pressure hull with end caps, portholes and legs. */
function can(x: number, z: number, len: number, r: number, yaw: number): Part[] {
  const p = (g: BufferGeometry) => g.rotateY(yaw).translate(x, 0, z);
  return [
    ['hull', p(new CapsuleGeometry(r, len - r * 0.8, 8, 32).rotateX(Math.PI / 2).translate(0, r + 0.7, 0))],
    ...[-0.32, 0, 0.32].map((k): Part => ['accent', p(new TorusGeometry(r + 0.01, 0.07, 6, 40).translate(0, r + 0.7, k * len))]),
    ...many<Part>(3, (i) => [-1, 1].map((s): Part => ['window', p(new CylinderGeometry(0.42, 0.42, 0.12, 20).rotateZ(Math.PI / 2).translate(s * r * 0.985, r + 1.0, (i - 1) * len * 0.22))])),
    ...many<Part>(2, (i) => [-1, 1].map((s): Part => ['dark', p(new CylinderGeometry(0.12, 0.18, 1.5, 8).rotateZ(s * 0.35).translate(s * r * 0.72, 0.55, (i - 0.5) * len * 0.6))])),
  ];
}

const rocket = (): Part[] => [
      ['steel', new LatheGeometry([[0, 3], [4.4, 3], [4.5, 3.2], [4.5, 36], [4.3, 40], [3.6, 44.5], [2.3, 48.4], [0.9, 50.6], [0, 51]].map(([a, b]) => new Vector2(a, b)), 56)],
      ['dark', new CylinderGeometry(4.53, 4.53, 33, 40, 1, true, Math.PI * 0.6, Math.PI * 0.8).translate(0, 20, 0)],
      ...[-1, 1].flatMap((s): Part[] => [['dark', box(s * 5.6, 8.5, 0.6, 3.2, 8.5, 0.55, 0.2)], ['dark', box(s * 4.6, 42.4, 0.4, 2.3, 4.6, 0.45, 0.18)]]),
      ...many<Part>(6, (i) => { const a = (i / 6) * 6.283; return [['steel', pipe([[Math.cos(a) * 4, 3.4, Math.sin(a) * 4], [Math.cos(a) * 5.4, 0.3, Math.sin(a) * 5.4]], 0.2, 1)], ['dark', cyl(Math.cos(a) * 2.3, 2.2, Math.sin(a) * 2.3, 1.1, 1.7, 20, 0.6)]]; }),
      ['window', new CylinderGeometry(3.75, 4.05, 1.5, 24, 1, true, Math.PI * 0.85, Math.PI * 0.3).translate(0, 42.6, 0)],
];

export const BUILDINGS: Building[] = [
  {
    id: 'dome', name: 'Garden dome', group: 'Homes', w: 16, d: 17, stats: { homes: 40, power: -30, food: 14, water: -8 }, note: 'Homes round a garden',
    solids: [{ x: 0, z: 0, long: 14.6, wide: 14.6, tall: 6, round: true }, { x: 0, z: -15.5, long: 2.4, wide: 2.2, tall: 3.6 }],
    make: () => {
      const r = dice(11);
      return [
        ['stone', new CylinderGeometry(14.4, 15, 1.7, 64, 1, true).translate(0, 0.85, 0)], ['hull', new TorusGeometry(14.2, 0.34, 10, 72).rotateX(Math.PI / 2).translate(0, 1.75, 0)],
        ['green', cyl(0, 0.9, 0, 13.6, 0.3, 48)], ['glass', dome(14, 9.5, 1.75)], ...ribs(14.02, 9.52, 12, 1.75),
        ...many<Part>(6, (i) => {
          const a = (i / 6) * Math.PI * 2 + 0.3, x = Math.cos(a) * 8.6, z = Math.sin(a) * 8.6, h = 3 + r() * 2.4;
          return [['window', spin(wall(0, 1 + h / 2, 0, 4.2, h, 3.2), -a).translate(x, 0, z)], ['hull', spin(box(0, 1.1 + h, 0, 4.7, 0.28, 3.7, 0.08), -a).translate(x, 0, z)]];
        }),
        ...many<Part>(13, () => { const a = r() * 6.28, d = r() * 5.4; return tree(Math.cos(a) * d, 1, Math.sin(a) * d, 1.1 + r() * 1.2); }),
        ['lamp', cyl(0, 1.6, 0, 0.25, 1.4, 10)],
        ['hull', box(0, 1.9, -15.4, 4, 3.2, 4.4, 0.5)], ['window', box(0, 1.75, -17.62, 2.2, 2.3, 0.08)], ['accent', box(0, 3.62, -15.4, 4.1, 0.24, 3.6, 0.1)],
      ];
    },
  },
  {
    id: 'cluster', name: 'First habitat', group: 'Homes', w: 13, d: 11, stats: { homes: 12, power: -8, water: -2, food: -0 }, note: 'Landed modules, joined up',
    solids: [{ x: -6.4, z: 0, long: 7.4, wide: 2.7, tall: 6 }, { x: 6.4, z: 0, long: 7.4, wide: 2.7, tall: 6 }, { x: 0, z: 2, long: 2.6, wide: 5, tall: 5 }],
    make: () => [
      ...can(-6.4, 0, 14, 2.5, 0), ...can(6.4, 0, 14, 2.5, 0), ...can(0, 2, 9, 1.8, Math.PI / 2),
      ['hull', cyl(0, 5.1, 2, 1.1, 1.6, 24, 0.9)], ['window', cyl(0, 5.35, 2, 1.06, 0.6, 24)], ...dish(-6.4, 7.0, 3.4, 1.2, 0.8, 0.7),
      ['solar', box(6.4, 6.15, 0, 3.4, 0.08, 8)], ['metal', box(6.4, 5.9, 0, 0.2, 0.5, 6)],
      ['dark', box(-6.4, 0.9, -8.4, 1.6, 0.12, 2.6)], ['window', box(-6.4, 3.2, -7.82, 1.2, 1.7, 0.14)],
    ],
  },
  {
    id: 'block', name: 'Terrace block', group: 'Homes', w: 13, d: 10, stats: { homes: 90, power: -55, food: -0, water: -14 }, note: 'Stacked flats with roof garden',
    solids: [{ x: 0, z: 0, long: 8, wide: 11.6, tall: 16 }],
    make: () => {
      const r = dice(5);
      return [
        ['stone', box(0, 0.6, 0, 24, 1.2, 17)],
        ...many<Part>(4, (f) => {
          const w = 22 - f * 3.4, y = 1.2 + f * 3.5, x = -f * 0.9;
          return [['window', wall(x, y + 1.75, 0, w, 3.1, 14 - f)], ['hull', box(x, y + 3.42, 0, w + 1.1, 0.34, 15 - f, 0.1)], ['metal', box(x, y + 0.7, -(14 - f) / 2 - 0.9, w, 0.06, 0.06)], ['hull', box(x, y + 0.12, -(14 - f) / 2 - 0.5, w, 0.2, 1.1)]];
        }),
        ...many<Part>(7, () => tree(1.5 + r() * 6 - 8, 15.2, (r() - 0.5) * 7, 0.8 + r() * 0.6)),
        ['hull', box(9.4, 9.0, 3.6, 3.4, 15.6, 5.2, 0.5)], ['window', box(9.4, 9, 0.98, 1.4, 13, 0.1)], ['accent', box(9.4, 17.0, 3.6, 3.5, 0.4, 5.3, 0.15)],
        ['window', box(-2, 2.6, -7.1, 3.4, 2.6, 0.2)], ['accent', box(-2, 4.2, -8.0, 5, 0.2, 2.2, 0.08)],
      ];
    },
  },
  {
    id: 'tower', name: 'Sky tower', group: 'Homes', w: 14, d: 14, stats: { homes: 420, power: -210, water: -60 }, note: '96 metres: easy in low gravity',
    solids: [{ x: 0, z: 0, long: 11, wide: 11, tall: 96, round: true }],
    make: () => {
      const rad = (t: number) => 9.6 - 5.4 * t ** 1.4 + 1.1 * Math.sin(t * 5.2);
      const out: Part[] = [['stone', cyl(0, 0.7, 0, 12.4, 1.4, 48, 11.8)], ['hull', cyl(0, 3.1, 0, 10.9, 3.6, 48, 10.1)], ['window', box(0, 2.7, -10.6, 5, 2.8, 0.6)], ['accent', box(0, 4.5, -11.4, 7.5, 0.3, 3, 0.1)]];
      const n = 22;
      for (let i = 0; i < n; i++) {
        const t = i / n, y = 5 + i * 3.8, a = rad(t), b = rad(t + 1 / n);
        out.push(['window', metres(new CylinderGeometry(b, a, 3.4, 40, 1, true), Math.round(a * 1.6), 1).translate(0, y + 1.7, 0)], ['hull', new CylinderGeometry(b + 0.42, b + 0.42, 0.42, 40).translate(0, y + 3.6, 0)]);
      }
      for (let i = 0; i < 5; i++) {
        const a0 = (i / 5) * Math.PI * 2;
        out.push(['hull', pipe(many(24, (k) => { const t = k / 23, a = a0 + t * 1.5, q = rad(t) + 0.5; return [[Math.cos(a) * q, 4 + t * 85, Math.sin(a) * q]]; }), 0.34, 60)]);
      }
      const top = 5 + n * 3.8;
      out.push(['glass', dome(rad(1) + 0.2, 4.6, top)], ['green', cyl(0, top + 0.1, 0, rad(1), 0.3, 32)], ...tree(1, top, 0.6, 1.4), ...tree(-1.4, top, -0.8, 1.1), ['metal', cyl(0, top + 8, 0, 0.16, 10, 8, 0.05)], ['beacon', new SphereGeometry(0.42, 12, 10).translate(0, top + 13, 0)]);
      return out;
    },
  },
  {
    id: 'greenhouse', name: 'Greenhouse', group: 'Supply', w: 8, d: 20, stats: { food: 170, power: -18, water: -22 }, note: 'Feeds a neighbourhood',
    solids: [{ x: 0, z: 0, long: 18, wide: 5.6, tall: 5 }],
    make: () => {
      const r = dice(9);
      return [
        ['stone', box(0, 0.45, 0, 11.6, 0.9, 36.4)], ['glass', new CylinderGeometry(5.2, 5.2, 35, 32, 1, true, Math.PI / 2, Math.PI).rotateX(-Math.PI / 2).rotateZ(Math.PI).translate(0, 0.9, 0)],
        ...many<Part>(11, (i) => [['metal', new TorusGeometry(5.22, 0.075, 6, 32, Math.PI).translate(0, 0.9, -17.5 + i * 3.5)]]),
        ...[0, 0.6, -0.6, 1.15, -1.15].map((a): Part => ['metal', cyl(0, 0, 0, 0.05, 35, 6).rotateX(Math.PI / 2).translate(Math.sin(a) * 5.22, 0.9 + Math.cos(a) * 5.22, 0)]),
        ...[-1, 1].map((s): Part => ['hull', new CircleGeometry(5.2, 32, 0, Math.PI).rotateY(s < 0 ? Math.PI : 0).translate(0, 0.9, s * 17.5)]),
        ['window', box(0, 2.2, -17.65, 2.2, 2.5, 0.2)],
        ...[-3.3, -1.1, 1.1, 3.3].flatMap((x): Part[] => [['soil', box(x, 1.05, 0, 1.4, 0.4, 33)], ...many<Part>(20, (i) => [['green', new IcosahedronGeometry(0.42 + r() * 0.3, 0).scale(1, 0.9 + r() * 0.9, 1).translate(x + (r() - 0.5) * 0.4, 1.5, -15.8 + i * 1.66)]])]),
        ...[-2.2, 2.2].map((x): Part => ['lamp', box(x, 4.7, 0, 0.16, 0.08, 32)]),
      ];
    },
  },
  {
    id: 'solar', name: 'Solar field', group: 'Supply', w: 20, d: 13, stats: { power: 90 }, note: 'Quiet power',
    solids: many(3, (j) => [{ x: 0, z: -8 + j * 8, long: 1.2, wide: 18, tall: 2.4 }]),
    make: () => many<Part>(3, (j) => many<Part>(6, (i) => {
      const x = -15 + i * 6, z = -8 + j * 8, tilt = (g: BufferGeometry) => g.rotateX(-0.42).translate(x, 2.1, z);
      return [['solar', tilt(metres(new BoxGeometry(5.6, 0.07, 3.8), 2, 1))], ['metal', tilt(new BoxGeometry(5.75, 0.12, 0.12).translate(0, -0.08, 1.9))], ['metal', tilt(new BoxGeometry(5.75, 0.12, 0.12).translate(0, -0.08, -1.9))], ['metal', cyl(x, 1, z, 0.13, 2.1, 10)], ['stone', cyl(x, 0.12, z, 0.5, 0.3, 12)]];
    })),
  },
  {
    id: 'reactor', name: 'Reactor', group: 'Supply', w: 13, d: 13, stats: { power: 900, water: -6 }, note: 'Runs a whole town',
    solids: [{ x: 0, z: 0, long: 6.4, wide: 6.4, tall: 20, round: true }, { x: 8.8, z: 5, long: 3, wide: 2.4, tall: 5 }],
    make: () => [
      ['stone', cyl(0, 1.2, 0, 7.2, 2.4, 40, 6.6)],
      ['hull', new LatheGeometry([[6.2, 2.4], [5.3, 6], [4.4, 11], [4.2, 14], [4.7, 18.5], [4.45, 18.5], [3.9, 14]].map(([a, b]) => new Vector2(a, b)), 48)],
      ['accent', new TorusGeometry(4.75, 0.16, 8, 48).rotateX(Math.PI / 2).translate(0, 18.4, 0)], ['accent', new CylinderGeometry(4.72, 4.9, 1.1, 48, 1, true).translate(0, 9.6, 0)], ['lamp', cyl(0, 14.2, 0, 3.7, 0.1, 32)],
      ...many<Part>(10, (i) => [['metal', spin(box(0, 3.6, -7.4, 0.12, 4.6, 2.6), (i / 10) * Math.PI * 2)]]),
      ['hull', box(8.8, 2.4, 5, 4.6, 4.8, 5.8, 0.3)], ['window', box(8.8, 3.2, 2.05, 3.2, 1.2, 0.12)], ['metal', pipe([[5, 1.4, 3], [7, 1.4, 4], [8, 1.4, 4.5]], 0.4)], ['metal', pipe([[5, 2.6, 2], [7, 2.8, 3.4], [8, 2.6, 4]], 0.28)],
      ['beacon', new SphereGeometry(0.3, 10, 8).translate(4.6, 19, 0)],
    ],
  },
  {
    id: 'well', name: 'Ice well', group: 'Supply', w: 12, d: 11, stats: { water: 210, power: -40 }, note: 'Melts buried ice',
    solids: [{ x: -4, z: 0, long: 3.2, wide: 3.2, tall: 16, round: true }, { x: 5.6, z: -4, long: 2.9, wide: 2.9, tall: 6, round: true }, { x: 5.6, z: 4, long: 2.9, wide: 2.9, tall: 6, round: true }],
    make: () => [
      ...lattice(17, 3.2, 1.1, 5).map(([m, g]): Part => [m, g.translate(-4, 0, 0)]), ['dark', cyl(-4, 8, 0, 0.28, 16, 10)], ['accent', box(-4, 17.2, 0, 2.6, 0.7, 2.6, 0.15)], ['stone', cyl(-4, 0.4, 0, 3.8, 0.8, 24)], ['metal', cyl(-4, 2.6, 0, 0.9, 3.4, 20)],
      ...[-4, 4].flatMap((z): Part[] => [['hull', new SphereGeometry(2.7, 32, 20).translate(5.6, 3.9, z)], ['accent', new TorusGeometry(2.72, 0.08, 6, 40).rotateX(Math.PI / 2).translate(5.6, 3.9, z)], ...many<Part>(5, (i) => { const a = (i / 5) * 6.283; return [['metal', pipe([[5.6 + Math.cos(a) * 2.9, 0, z + Math.sin(a) * 2.9], [5.6 + Math.cos(a) * 2.5, 3.4, z + Math.sin(a) * 2.5]], 0.11, 1)]]; })]),
      ['metal', pipe([[-3.2, 1.5, 0], [0, 1.2, 0], [3, 1.4, 1.4], [4.4, 2.0, 3]], 0.22)], ['metal', pipe([[0, 1.2, 0], [3, 1.4, -1.4], [4.4, 2.0, -3]], 0.22)], ['beacon', new SphereGeometry(0.24, 10, 8).translate(-4, 18, 0)],
    ],
  },
  {
    id: 'pad', name: 'Launch pad', group: 'Supply', w: 24, d: 24, stats: { power: -20, food: 320, water: 40 }, note: 'Select it to launch the rocket',
    rider: rocket,
    solids: [{ x: 0, z: 0, long: 5.6, wide: 5.6, tall: 52, round: true }, { x: 14, z: 10, long: 2.4, wide: 2.4, tall: 40, round: true }],
    make: () => [
      ['stone', cyl(0, 0.03, 0, 23, 0.3, 72)], ['paint', new RingGeometry(15.5, 16.3, 72).rotateX(-Math.PI / 2).translate(0, 0.2, 0)], ['paint', new RingGeometry(20.6, 20.9, 72).rotateX(-Math.PI / 2).translate(0, 0.2, 0)],
      ...many<Part>(8, (i) => [['paint', spin(new BoxGeometry(0.7, 0.02, 4).translate(0, 0.2, -12.4), (i / 8) * 6.283)]]), ...many<Part>(20, (i) => { const a = (i / 20) * 6.283; return [['lamp', cyl(Math.cos(a) * 22.2, 0.3, Math.sin(a) * 22.2, 0.16, 0.28, 10)]]; }),
      ...lattice(40, 2.0, 1.6, 10).map(([m, g]): Part => [m, g.translate(14, 0, 10)]), ['accent', box(9.6, 36, 7, 9.5, 0.6, 1.4).rotateY(0)], ['beacon', new SphereGeometry(0.36, 10, 8).translate(14, 41, 10)],
    ],
  },
  {
    id: 'mast', name: 'Comms mast', group: 'Supply', w: 5, d: 5, stats: { power: -4 }, note: 'Talks to Earth',
    solids: [{ x: 0, z: 0, long: 2.4, wide: 2.4, tall: 44, round: true }],
    make: () => [['stone', box(0, 0.35, 0, 6, 0.7, 6)], ...lattice(42, 2.0, 0.6, 12), ...dish(0, 27, -1.2, 2.6, 0.5, 0.35), ...dish(1, 33, 0.4, 1.8, -2.2, 0.3), ...dish(-0.6, 20, 1.2, 1.5, 2.6, 0.2), ['hull', box(2.2, 1.7, 1.8, 2.4, 2.2, 2.2, 0.2)], ['metal', cyl(0, 45, 0, 0.07, 6, 8, 0.03)], ['beacon', new SphereGeometry(0.34, 10, 8).translate(0, 42.4, 0)], ['beacon', new SphereGeometry(0.22, 10, 8).translate(0, 21, -1.4)]],
  },
  {
    id: 'garage', name: 'Drive-through hangar', group: 'Fun', w: 11, d: 14, stats: { power: -12 }, note: 'Open at both ends: drive in',
    solids: [{ x: -8.4, z: 0, long: 12, wide: 1.2, tall: 8 }, { x: 8.4, z: 0, long: 12, wide: 1.2, tall: 8 }],
    make: () => [
      ['hull', new CylinderGeometry(9, 9, 24, 40, 1, true, Math.PI / 2, Math.PI).rotateX(-Math.PI / 2).rotateZ(Math.PI)], ...many<Part>(9, (i) => [['metal', new TorusGeometry(8.9, 0.16, 6, 40, Math.PI).translate(0, 0, -12 + i * 3)]]),
      ...[-12, 12].map((z): Part => ['accent', new TorusGeometry(9.02, 0.34, 8, 48, Math.PI).translate(0, 0, z)]), ...[-3.6, 0, 3.6].map((x): Part => ['lamp', box(x, 8.1 - Math.abs(x) * 0.22, 0, 0.24, 0.1, 21)]),
      ...[-1, 1].flatMap((s): Part[] => [['stone', box(s * 8.6, 0.5, 0, 1.4, 1, 24.6)], ['dark', box(s * 7.3, 1.1, 5, 1.2, 1.8, 4, 0.1)], ['accent', box(s * 7.3, 1.3, -4, 1.1, 2.2, 1.8, 0.1)], ['metal', cyl(s * 7.2, 0.9, 0, 0.5, 1.6, 16)]]),
    ],
  },
  {
    id: 'stand', name: 'Grandstand', group: 'Fun', w: 16, d: 8, stats: { power: -10 }, note: 'A crowd for your race track',
    solids: [{ x: 0, z: 1, long: 6.5, wide: 15, tall: 9 }],
    make: () => {
      const r = dice(21);
      return [
        ...many<Part>(8, (i) => [['stone', box(0, 0.5 + i * 0.45, -4.6 + i * 1.35, 29, 1 + i * 0.9, 1.35)], ['accent', box(0, 1.12 + i * 0.9, -4.75 + i * 1.35, 28.4, 0.12, 0.5)]]),
        ...many<Part>(8, (i) => many<Part>(27, (k) => (r() < 0.78 ? [['crowd', metres(new CapsuleGeometry(0.2, 0.42, 3, 6), 0.02, 0.02).translate(-13.6 + k * 1.05 + r() * 0.2, 1.62 + i * 0.9, -4.55 + i * 1.35)]] : []))).map(([m, g]): Part => { const uv = g.getAttribute('uv'), u = r(), v = r(); for (let i = 0; i < uv.count; i++) uv.setXY(i, u, v); return [m, g]; }),
        ['hull', box(0, 12.4, 0.8, 31, 0.3, 14, 0.1).rotateX(0.05)], ...[-14, -5, 5, 14].map((x): Part => ['metal', pipe([[x, 0, 6.4], [x, 11, 6.8], [x, 12.3, 1], [x, 12.0, -5]], 0.17)]), ['lamp', box(0, 11.9, -5.4, 28, 0.14, 0.3)], ['glass', box(0, 1.9, -5.7, 29, 1.6, 0.06)],
      ];
    },
  },
  {
    id: 'ramp', name: 'Stunt ramp', group: 'Fun', w: 5, d: 11, stats: {}, note: 'Third gravity, long flight', solids: [], ramp: { long: 20, wide: 9, rise: 4.2 },
    make: () => {
      // the ground itself rises; this is the deck laid on it
      const n = 24, out: Part[] = [];
      const y = (t: number) => { const k = Math.min(1, Math.max(0, t / 0.5)), s = k * k * (3 - 2 * k); return 4.2 * t * (t + (1 - t) * s); };
      for (let i = 0; i < n; i++) {
        const a = i / n, b = (i + 1) / n, z0 = 10 - a * 20, z1 = 10 - b * 20, h0 = y(a), h1 = y(b), l = Math.hypot(z1 - z0, h1 - h0);
        out.push([Math.floor(i / 3) % 2 ? 'accent' : 'dark', new BoxGeometry(9.1, 0.1, l + 0.02).rotateX(Math.atan2(h1 - h0, z0 - z1)).translate(0, (h0 + h1) / 2 + 0.1, (z0 + z1) / 2)]);
      }
      for (const s of [-1, 1]) out.push(['lamp', pipe(many(13, (i) => [[s * 4.6, y(i / 12) + 0.22, 10 - (i / 12) * 20]]), 0.07)], ['metal', pipe([[s * 4.6, 0, -10.05], [s * 4.6, 4.3, -10.05]], 0.12, 1)]);
      return out;
    },
  },
  {
    id: 'arch', name: 'Welcome arch', group: 'Fun', w: 12, d: 4, stats: { power: -3 }, note: 'Spans an avenue',
    solids: [{ x: -11, z: 0, long: 1.6, wide: 1.4, tall: 14 }, { x: 11, z: 0, long: 1.6, wide: 1.4, tall: 14 }],
    make: () => [
      ['hull', new TubeGeometry(new CatmullRomCurve3([[-11, 0, 0], [-10.4, 6, 0], [-6.5, 12.5, 0], [0, 15.4, 0], [6.5, 12.5, 0], [10.4, 6, 0], [11, 0, 0]].map((p) => new Vector3(...p))), 60, 1.0, 14)],
      ['lamp', new TubeGeometry(new CatmullRomCurve3([[-9.9, 0.4, 0], [-9.3, 5.8, 0], [-5.9, 11.4, 0], [0, 14.1, 0], [5.9, 11.4, 0], [9.3, 5.8, 0], [9.9, 0.4, 0]].map((p) => new Vector3(...p))), 60, 0.12, 8)],
      ...[-11, 11].map((x): Part => ['stone', box(x, 0.5, 0, 3.4, 1.4, 3.8, 0.2)]), ['steel', new SphereGeometry(1.7, 32, 24).translate(0, 18.2, 0)], ['accent', new TorusGeometry(2.5, 0.1, 8, 48).rotateX(1.2).translate(0, 18.2, 0)],
    ],
  },
];
export const byId = new Map(BUILDINGS.map((b) => [b.id, b]));

// ---- materials ----
const canvas = (w: number, h: number, draw: (g: CanvasRenderingContext2D) => void, srgb = true) => {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  draw(c.getContext('2d')!);
  const t = new CanvasTexture(c);
  if (srgb) t.colorSpace = SRGBColorSpace;
  t.wrapS = t.wrapT = RepeatWrapping;
  t.anisotropy = 4;
  return t;
};

export function materials() {
  const std = (color: number, roughness: number, metalness = 0) => new MeshStandardMaterial({ color, roughness, metalness });
  const r = dice(77);
  const facade = canvas(256, 256, (g) => {
    g.fillStyle = '#d9d3ca';
    g.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 4; i++) { g.fillStyle = r() < 0.5 ? '#1d2834' : '#26323e'; g.fillRect(8 + i * 64, 44, 48, 150); g.fillStyle = 'rgba(160,190,215,0.22)'; g.fillRect(8 + i * 64, 44, 48, 40); }
    g.fillStyle = '#b8b1a6';
    g.fillRect(0, 236, 256, 6);
  });
  const lit = canvas(256, 256, (g) => {
    g.fillStyle = '#000';
    g.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 4; i++) if (r() < 0.85) { g.fillStyle = ['#ffcf8e', '#ffe2b8', '#ffb566', '#cfe3ff'][i]; g.fillRect(8 + i * 64, 44, 48, 150); }
  });
  const cells = canvas(256, 256, (g) => {
    g.fillStyle = '#c9ced6';
    g.fillRect(0, 0, 256, 256);
    for (let y = 0; y < 6; y++) for (let x = 0; x < 6; x++) { g.fillStyle = `hsl(${222 + r() * 8} 62% ${13 + r() * 5}%)`; g.fillRect(2 + x * 42.6, 2 + y * 42.6, 39.5, 39.5); }
  });
  const people = canvas(16, 16, (g) => { for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) { g.fillStyle = `hsl(${r() * 360} ${40 + r() * 45}% ${35 + r() * 40}%)`; g.fillRect(x, y, 1, 1); } });
  people.magFilter = 1003;
  people.minFilter = 1003;
  people.generateMipmaps = false;
  const window = new MeshStandardMaterial({ map: facade, emissiveMap: lit, emissive: 0xffffff, emissiveIntensity: 0, roughness: 0.3, metalness: 0.1 });
  const lamp = new MeshStandardMaterial({ color: 0xf4efe6, emissive: 0xffdfae, emissiveIntensity: 0.3 });
  const beacon = new MeshStandardMaterial({ color: 0x7a1410, emissive: 0xff2a14, emissiveIntensity: 1 });
  const all: Record<MatKey, MeshStandardMaterial> = {
    hull: std(0xe9e4db, 0.5, 0.05), window, metal: std(0xa9a49b, 0.42, 0.75), steel: std(0xd4d2ce, 0.22, 0.95), dark: std(0x26272b, 0.65, 0.2), stone: std(0x9a7a66, 0.95), green: std(0x4f8a35, 0.85),
    glass: new MeshStandardMaterial({ color: 0xcfe6ea, roughness: 0.05, metalness: 0.35, transparent: true, opacity: 0.20, depthWrite: false, side: DoubleSide }),
    solar: new MeshStandardMaterial({ map: cells, roughness: 0.18, metalness: 0.55 }), accent: std(0xe4501b, 0.45, 0.05), lamp, beacon, paint: std(0xf3e9d8, 0.8), crowd: new MeshStandardMaterial({ map: people, roughness: 0.9 }), soil: std(0x3c2416, 1),
  };
  return {
    all,
    /** `night` 0..1, `power`: share of the power the town needs that it has; `t` seconds. */
    light(night: number, power: number, t: number) {
      // short of power, everything dims and now and then blinks
      const k = power >= 1 ? 1 : power * 0.6 * (Math.sin(t * 13) + Math.sin(t * 7.3) > 1.7 ? 0.3 : 1);
      window.emissiveIntensity = k * (0.04 + night * 0.9);
      lamp.emissiveIntensity = 0.1 + k * (0.4 + night * 6);
      beacon.emissiveIntensity = (t % 1.6 < 0.5 ? 1 : 0.06) * (1.5 + night * 14);
    },
  };
}

const cache = new Map<string, [MatKey, BufferGeometry][]>();
/** A building's parts, merged so there is one mesh per material; its rider's on request. */
export function parts(b: Building, rider = false): [MatKey, BufferGeometry][] {
  const key = b.id + (rider ? '+' : '');
  let p = cache.get(key);
  if (!p) {
    const by = new Map<MatKey, BufferGeometry[]>();
    for (const [m, g] of rider ? b.rider!() : b.make()) {
      const flat = g.index ? g.toNonIndexed() : g;
      for (const k of Object.keys(flat.attributes)) if (!['position', 'normal', 'uv'].includes(k)) flat.deleteAttribute(k);
      by.set(m, [...(by.get(m) ?? []), flat]);
    }
    p = [...by].map(([m, g]) => {
      const x = mergeGeometries(g);
      if (!x) throw new Error(`${b.id}: ${m} parts do not merge`);
      return [m, x];
    });
    cache.set(key, p);
  }
  return p;
}
export const lampPost = (): Part[] => [['dark', cyl(0, 3.6, 0, 0.09, 7.2, 8, 0.06)], ['dark', box(0, 7.15, -0.9, 0.09, 0.09, 1.9)], ['lamp', box(0, 7.06, -1.6, 0.26, 0.07, 0.75)], ['stone', cyl(0, 0.15, 0, 0.26, 0.35, 10)]];
export const shuttle = (): Part[] => [
  ['hull', new RoundedBoxGeometry(2.1, 1.5, 4.6, 3, 0.45).translate(0, 1.45, 0)], ['window', new RoundedBoxGeometry(2.14, 0.62, 3.5, 2, 0.2).translate(0, 1.75, -0.15)], ['accent', box(0, 0.95, 0, 2.16, 0.18, 4.3)],
  ...many<Part>(6, (i) => [['dark', new CylinderGeometry(0.46, 0.46, 0.34, 18).rotateZ(Math.PI / 2).translate(i % 2 ? 1.05 : -1.05, 0.46, -1.6 + Math.floor(i / 2) * 1.6)]]), ['lamp', box(0, 1.1, -2.31, 1.5, 0.14, 0.06)], ['beacon', box(0, 1.1, 2.31, 1.4, 0.1, 0.05)],
];
