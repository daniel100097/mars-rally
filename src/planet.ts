// Mars as a quadtree of ground tiles. Rust picks the tiles, two workers build them, this file puts them on screen.
import {
  BufferAttribute, BufferGeometry, DataTexture, Group, InterleavedBuffer, InterleavedBufferAttribute, LinearFilter, LinearMipmapLinearFilter, Mesh,
  RedFormat, ShaderMaterial, Sphere, UniformsLib, UniformsUtils, UnsignedByteType, Vector2, Vector3, Vector4, type IUniform, type WebGLRenderer,
} from 'three';
import { file, layers, planetMap } from './assets';
import { cross, dot, latLonOf, norm, R, scale, sub, type Vec } from './math';
import { demTile } from './net';
import type { PhotoReply } from './photo.worker';
import { TERRAIN_FRAG, TERRAIN_VERT } from './shaders';
import type { TerrainReply, TerrainRequest } from './terrain.worker';
import { tile_indices, type Game } from './wasm/core';

const N = 64;
const VERTS = (N + 1) ** 2 + 4 * (N + 1);
const FACE_M = (R * Math.PI) / 2;
const FACE_AXES: [Vec, Vec][] = [
  [[0, 1, 0], [0, 0, 1]],
  [[-1, 0, 0], [0, 0, 1]],
  [[0, -1, 0], [0, 0, 1]],
  [[1, 0, 0], [0, 0, 1]],
  [[0, 1, 0], [-1, 0, 0]],
  [[0, 1, 0], [1, 0, 0]],
];
const EMPTY = new Uint8Array(0);
const PHOTO_MAX = 12, PHOTO_MIN = 4;
const S19 = 2 ** 19, S38 = 2 ** 38, S43 = 2 ** 43;

export const keyParts = (k: number) => ({ face: Math.floor(k / S43), level: Math.floor(k / S38) % 32, x: Math.floor(k / S19) % S19, y: k % S19 });
const keyOf = (face: number, level: number, x: number, y: number) => face * S43 + level * S38 + x * S19 + y;

interface Tile {
  mesh: Mesh<BufferGeometry, ShaderMaterial>;
  center: Vec;
  level: number;
  face: number;
  x: number;
  y: number;
  photo: number;
  shown: number;
}
interface Photo { tex: DataTexture | null; used: number }

export interface Quality { detail: number; maxLevel: number; keep: number; shadow: number; ground: boolean; aniso: number }

export class Planet {
  readonly group = new Group();
  /** Uniforms shared by everything lit by this sky. */
  readonly air: Record<string, IUniform> = {
    uSun: { value: new Vector3(1, 0, 0) },
    uUp: { value: new Vector3(0, 0, 1) },
    uAlt: { value: 0 },
    uTau: { value: 0.36 },
    uShadowFar: { value: 0 },
    uTraced: { value: 1 },
    uLamp: { value: [new Vector4(), new Vector4()] },
    uLampDir: { value: new Vector3(1, 0, 0) },
    uColor: { value: null },
    uGround: { value: new Vector2() },
  };
  private ground: Record<string, IUniform> = {};
  private tiles = new Map<number, Tile>();
  private photos = new Map<number, Photo>();
  private photoBusy = new Set<number>();
  private workers: Worker[] = [];
  private load: number[] = [];
  private photoWorker!: Worker;
  private arrived: Extract<TerrainReply, { t: 'tile' }>[] = [];
  private jobs = new Map<number, (line: Float64Array) => void>();
  private shape = new BufferGeometry();
  private frame = 0;
  private epoch = 0;
  private rev = 0;
  private retry: { key: number; at: number }[] = [];
  private blank!: DataTexture;
  drawn = 0;
  pending = 0;

  constructor(private game: Game, public quality: Quality) {}

  async init(renderer: WebGLRenderer) {
    const aniso = Math.min(this.quality.aniso, renderer.capabilities.getMaxAnisotropy());
    const [base, color, alb, srf] = await Promise.all([
      fetch(file('data/base-dem.bin')).then((r) => {
        if (!r.ok) throw new Error(`base elevation: HTTP ${r.status}`);
        return r.arrayBuffer();
      }),
      planetMap('textures/mars-color.jpg'),
      layers('textures/ground-albedo.jpg', true, aniso),
      layers('textures/ground-surface.jpg', false, aniso),
    ]);
    this.air.uColor.value = color;
    this.ground = { uAlbedo: { value: alb.texture }, uSurface: { value: srf.texture }, uMean: { value: alb.mean } };
    this.blank = new DataTexture(new Uint8Array([0]), 1, 1, RedFormat, UnsignedByteType);
    this.blank.needsUpdate = true;

    const idx = new BufferAttribute(tile_indices(), 1);
    const st = new Float32Array(VERTS * 2);
    let o = 0;
    for (let j = 0; j <= N; j++) for (let i = 0; i <= N; i++) { st[o++] = i / N; st[o++] = j / N; }
    for (const [fx, fy] of [[-1, 0], [-1, 1], [0, -1], [1, -1]]) for (let i = 0; i <= N; i++) { st[o++] = fx < 0 ? i / N : fx; st[o++] = fy < 0 ? i / N : fy; }
    this.shape.setIndex(idx);
    this.shape.setAttribute('aSt', new BufferAttribute(st, 2));

    const count = (navigator.hardwareConcurrency || 4) >= 6 ? 2 : 1;
    await Promise.all(
      Array.from({ length: count }, (_, i) => new Promise<void>((ok, bad) => {
        const w = new Worker(new URL('./terrain.worker.ts', import.meta.url), { type: 'module' });
        this.workers.push(w);
        this.load.push(0);
        w.onerror = (e) => bad(new Error(`terrain worker: ${e.message}`));
        w.onmessage = (e: MessageEvent<TerrainReply>) => (e.data.t === 'ready' ? ok() : this.receive(e.data, i));
        w.postMessage({ t: 'init', base } satisfies TerrainRequest);
      })),
    );
    this.photoWorker = new Worker(new URL('./photo.worker.ts', import.meta.url), { type: 'module' });
    this.photoWorker.onmessage = (e: MessageEvent<PhotoReply>) => e.data.t === 'photo' && this.receivePhoto(e.data.key, e.data.data);
  }

  /** Turns the sun. Traced shadows must be redone: from scratch, or with `keep` while the old ground stays in view. */
  setSun(dir: Vec, keep = false) {
    this.air.uSun.value.set(...dir);
    this.epoch++;
    this.workers.forEach((w) => w.postMessage({ t: 'sun', dir, epoch: this.epoch } satisfies TerrainRequest));
    if (keep) {
      const redo = [...this.tiles].filter(([, t]) => t.level >= 6).sort((a, b) => b[1].shown - a[1].shown || b[1].level - a[1].level);
      for (const [k] of redo) this.send({ t: 'build', key: k });
      return;
    }
    this.arrived.length = 0;
    this.game.reset_from(6);
    this.pending = 0;
    this.drop();
  }

  /** Hands the builders everything people have built (records in core/src/edits.rs) and redoes the ground around a place. */
  setEdits(list: Float64Array, around: Vec, radius: number) {
    const rev = ++this.rev;
    this.workers.forEach((w) => w.postMessage({ t: 'edits', list, rev } satisfies TerrainRequest));
    const redo: [number, number][] = [];
    for (const [k, t] of this.tiles) {
      if (t.level < 13) continue;
      const d = Math.hypot(...sub(t.center, around));
      if (d < radius + FACE_M / 2 ** t.level + 70) redo.push([d + t.level * -200 + (t.mesh.visible ? 0 : 1e5), k]);
    }
    for (const [, k] of redo.sort((a, b) => a[0] - b[0])) this.send({ t: 'build', key: k });
  }

  private receive(m: TerrainReply, worker: number) {
    if (m.t === 'need') {
      const send = (data: ArrayBuffer | null) => this.workers[worker].postMessage({ t: 'dem', id: m.id, data } satisfies TerrainRequest);
      demTile(...m.id).then(send, () => send(null));
    } else if (m.t === 'tile') {
      this.load[worker]--;
      if (m.epoch === this.epoch) this.arrived.push(m);
      else this.game.fail_tile(m.key); // lit by an old sun: ask again
    } else if (m.t === 'course') {
      this.jobs.get(m.job)?.(m.line);
      this.jobs.delete(m.job);
    }
  }

  private send(m: TerrainRequest) {
    const i = this.load.indexOf(Math.min(...this.load));
    this.load[i]++;
    this.workers[i].postMessage(m);
  }

  private job(make: (job: number) => TerrainRequest): Promise<Float64Array> {
    const id = Math.floor(Math.random() * 2 ** 50);
    return new Promise((ok) => {
      this.jobs.set(id, ok);
      this.workers[this.workers.length - 1].postMessage(make(id));
    });
  }
  /** Plans a course: 0 circuit (size = radius), 1 sprint (size = length), 2 through all the points. */
  course(kind: number, points: number[], size: number, seed: number) {
    return this.job((job) => ({ t: 'course', job, kind, points, size, seed }));
  }
  smoothLine(points: number[]) {
    return this.job((job) => ({ t: 'smooth', job, points }));
  }

  private accept(m: Extract<TerrainReply, { t: 'tile' }>) {
    const { face, level, x, y } = keyParts(m.key);
    const center: Vec = [m.info[0], m.info[1], m.info[2]];
    this.game.insert_tile(m.key, m.heights, ...center, m.rocks);
    if (m.rev !== this.rev && level >= 13) this.send({ t: 'build', key: m.key }); // built before the last change to the ground
    if (m.partial) this.retry.push({ key: m.key, at: performance.now() + 20000 });
    const old = this.tiles.get(m.key);
    if (old) this.remove(m.key, old);

    const g = new BufferGeometry();
    g.setIndex(this.shape.index);
    g.setAttribute('aSt', this.shape.getAttribute('aSt'));
    const buf = m.vertices.buffer as ArrayBuffer;
    const f = new InterleavedBuffer(new Float32Array(buf, 0, VERTS * 5), 5);
    const n = new InterleavedBuffer(new Int8Array(buf, VERTS * 20, VERTS * 8), 8);
    const c = new BufferAttribute(new Uint8Array(buf, VERTS * 28, VERTS * 4), 4, true);
    // once on the graphics card the copies here are only in the way
    for (const b of [f, n, c]) b.onUpload(function (this: { array: ArrayLike<number> }) { this.array = EMPTY; });
    g.setAttribute('position', new InterleavedBufferAttribute(f, 3, 0));
    g.setAttribute('aMorph', new InterleavedBufferAttribute(f, 1, 3));
    g.setAttribute('aElev', new InterleavedBufferAttribute(f, 1, 4));
    g.setAttribute('aN', new InterleavedBufferAttribute(n, 3, 0, true));
    g.setAttribute('aN2', new InterleavedBufferAttribute(n, 4, 4, true));
    g.setAttribute('aMat', c);
    g.boundingSphere = new Sphere(new Vector3(), m.info[3]);

    const size = FACE_M / 2 ** level;
    const up = norm(center);
    const [u, v] = FACE_AXES[face];
    const tangent = (a: Vec) => new Vector3(...norm(sub(a, scale(up, dot(a, up)))));
    const mat = new ShaderMaterial({
      vertexShader: TERRAIN_VERT,
      fragmentShader: TERRAIN_FRAG,
      lights: true,
      uniforms: UniformsUtils.clone(UniformsLib.lights),
    });
    Object.assign(mat.uniforms, this.air, this.ground, {
      uCenter: { value: new Vector3(...center) },
      uMorph: { value: new Vector2() },
      uPhoto: { value: this.blank },
      uPhotoAt: { value: new Vector4(0, 0, 1, 0) },
      uOrigin: { value: new Vector2((x * size) % 64, (y * size) % 64) },
      uSize: { value: size },
      uS: { value: tangent(u) },
      uT: { value: tangent(v) },
      uDetail: { value: this.quality.ground && size < 6000 ? 1 : 0 },
    });
    const mesh = new Mesh(g, mat);
    mesh.matrixAutoUpdate = false;
    mesh.receiveShadow = true;
    mesh.castShadow = level >= 15;
    mesh.visible = false;
    this.group.add(mesh);
    this.tiles.set(m.key, { mesh, center, level, face, x, y, photo: -1, shown: -1 });
  }

  private remove(key: number, t: Tile) {
    this.group.remove(t.mesh);
    // index and grid coordinates are shared: only this tile's own buffers go
    t.mesh.geometry.deleteAttribute('aSt');
    t.mesh.geometry.setIndex(null);
    t.mesh.geometry.dispose();
    t.mesh.material.dispose();
    this.tiles.delete(key);
  }

  private drop() {
    for (const k of this.game.evicted()) {
      const t = this.tiles.get(k);
      if (t) this.remove(k, t);
    }
  }

  private receivePhoto(key: number, data: Uint8Array | null) {
    this.photoBusy.delete(key);
    if (!data) {
      setTimeout(() => this.photos.delete(key), 15000); // ask again later
      this.photos.set(key, { tex: null, used: this.frame });
      return;
    }
    const some = data.some((v) => v > 0);
    let tex: DataTexture | null = null;
    if (some) {
      tex = new DataTexture(data as Uint8Array<ArrayBuffer>, 256, 256, RedFormat, UnsignedByteType);
      tex.magFilter = LinearFilter;
      tex.minFilter = LinearMipmapLinearFilter;
      tex.generateMipmaps = true;
      tex.anisotropy = this.quality.aniso;
      tex.needsUpdate = true;
    }
    this.photos.set(key, { tex, used: this.frame });
  }

  /** Hands a tile the sharpest photo there is for it, and lists the one it would like. */
  private assignPhoto(t: Tile): number {
    if (t.level < PHOTO_MIN) return 0;
    let level = Math.min(t.level, PHOTO_MAX), want = 0;
    for (; level >= PHOTO_MIN; level--) {
      const s = 2 ** (t.level - level);
      const k = keyOf(t.face, level, Math.floor(t.x / s), Math.floor(t.y / s));
      const p = this.photos.get(k);
      if (p) p.used = this.frame;
      if (p?.tex) {
        if (t.photo !== k) {
          t.photo = k;
          const u = t.mesh.material.uniforms;
          u.uPhoto.value = p.tex;
          u.uPhotoAt.value.set((t.x % s) / s, (t.y % s) / s, 1 / s, t.level === PHOTO_MIN ? 0.5 : 1);
        }
        return want;
      }
      if (!p && !want) want = k;
    }
    return want;
  }

  /** `cam`, `focus`: planet-centred positions; everything is drawn relative to `cam`. */
  update(cam: Vec, focus: Vec, forward: Vec, budgetMs: number) {
    this.frame++;
    const [lat, lon] = latLonOf(cam);
    this.air.uGround.value.set(lon / 360 + 0.5, lat / 180 + 0.5);
    const t0 = performance.now();
    while (this.arrived.length && performance.now() - t0 < budgetMs) this.accept(this.arrived.shift()!);

    const q = this.quality;
    this.game.select(new Float64Array([...cam, ...focus, ...forward]), q.detail, q.maxLevel, 28 * this.workers.length, q.keep);
    this.drop();
    for (const k of this.game.want()) this.send({ t: 'build', key: k });
    if (this.retry.length && this.retry[0].at < performance.now()) {
      const { key } = this.retry.shift()!;
      if (this.tiles.has(key)) this.send({ t: 'build', key });
    }

    const draw = this.game.draw();
    this.drawn = draw.length;
    const wants = new Map<number, number>();
    for (const k of draw) {
      const t = this.tiles.get(k);
      if (!t) continue;
      t.shown = this.frame;
      const m = t.mesh, p = sub(t.center, cam);
      m.visible = true;
      m.matrix.makeTranslation(p[0], p[1], p[2]);
      m.matrixWorld.copy(m.matrix);
      const parent = (FACE_M / 2 ** t.level) * 2;
      m.material.uniforms.uMorph.value.set(q.detail * parent * 0.72, q.detail * parent);
      const w = this.assignPhoto(t);
      if (w && !this.photoBusy.has(w)) {
        const d = Math.hypot(...p) / parent;
        wants.set(w, Math.min(wants.get(w) ?? 1e9, d - (PHOTO_MAX - t.level) * 0.02));
      }
    }
    for (const t of this.tiles.values()) if (t.shown !== this.frame) t.mesh.visible = false;
    const room = 8 - this.photoBusy.size;
    if (wants.size && room > 0) {
      for (const [k] of [...wants].sort((a, b) => a[1] - b[1]).slice(0, room)) {
        this.photoBusy.add(k);
        this.photoWorker.postMessage({ key: k });
      }
    }
    if (this.photos.size > 460) {
      const old = [...this.photos].filter(([, p]) => p.used < this.frame - 120).sort((a, b) => a[1].used - b[1].used);
      for (const [k, p] of old.slice(0, this.photos.size - 400)) {
        for (const t of this.tiles.values()) if (t.photo === k) {
          t.photo = -1;
          t.mesh.material.uniforms.uPhoto.value = this.blank;
          t.mesh.material.uniforms.uPhotoAt.value.w = 0;
        }
        p.tex?.dispose();
        this.photos.delete(k);
      }
    }
    this.pending = this.load.reduce((a, b) => a + b, 0) + this.arrived.length;
    this.photosWanted = wants.size + this.photoBusy.size;
  }
  photosWanted = 0;
  get photosLoaded() { return this.photos.size; }

  setQuality(q: Quality) {
    this.quality = q;
    for (const t of this.tiles.values()) {
      const m = t.mesh.material;
      m.uniforms.uDetail.value = q.ground && FACE_M / 2 ** t.level < 6000 ? 1 : 0;
    }
    for (const k of ['uAlbedo', 'uSurface']) {
      const t = this.ground[k]?.value;
      if (t && t.anisotropy !== q.aniso) {
        t.anisotropy = q.aniso;
        t.needsUpdate = true;
      }
    }
  }
}

/** Heading vector at `up` for a compass angle (0 north, 90 east). */
export const heading = (up: Vec, deg: number): Vec => {
  const e = norm(Math.hypot(up[0], up[1]) < 1e-9 ? [0, 1, 0] : [-up[1], up[0], 0]);
  const n = cross(up, e);
  const a = (deg * Math.PI) / 180;
  return norm([n[0] * Math.cos(a) + e[0] * Math.sin(a), n[1] * Math.cos(a) + e[1] * Math.sin(a), n[2] * Math.cos(a) + e[2] * Math.sin(a)]);
};
