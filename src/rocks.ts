// Draws every rock Rust has placed: eight scanned shapes, three levels of detail each, one draw call per pair.
import { BufferAttribute, DynamicDrawUsage, Group, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, ShaderMaterial, UniformsLib, UniformsUtils, Vector3, type IUniform } from 'three';
import { file, layers } from './assets';
import shapes from './data/rocks.json';
import { sub, type Vec } from './math';
import { DEPTH_FRAG, ROCK_DEPTH_VERT, ROCK_FRAG, ROCK_VERT } from './shaders';
import type { Game } from './wasm/core';

interface Bucket { mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>; pos: InstancedBufferAttribute; rot: InstancedBufferAttribute; misc: InstancedBufferAttribute; room: number }

export class Rocks {
  readonly group = new Group();
  private buckets: Bucket[] = [];
  private shift = { value: new Vector3() };
  private anchor: Vec = [0, 0, 0];
  private last = 0;
  count = 0;
  quality = 1;
  pebbles = 1;

  constructor(private game: Game, private air: Record<string, IUniform>) {}

  async init() {
    const [bin, alb, nor] = await Promise.all([
      fetch(file('data/rocks.bin')).then((r) => r.arrayBuffer()),
      layers('textures/rocks-albedo.jpg', true, 4),
      layers('textures/rocks-normal.jpg', false, 4),
    ]);
    const mat = new ShaderMaterial({ vertexShader: ROCK_VERT, fragmentShader: ROCK_FRAG, lights: true, uniforms: UniformsUtils.clone(UniformsLib.lights) });
    Object.assign(mat.uniforms, this.air, {
      uRockAlbedo: { value: alb.texture }, uRockNormal: { value: nor.texture }, uRockMean: { value: alb.mean }, uShift: this.shift,
    });
    const depth = new ShaderMaterial({ vertexShader: ROCK_DEPTH_VERT, fragmentShader: DEPTH_FRAG, uniforms: { uShift: this.shift } });
    for (const s of shapes) {
      s.lods.forEach((l, lod) => {
        const v = new Float32Array(bin, l.v, l.nv * 8);
        const pick = (o: number, n: number) => {
          const a = new Float32Array(l.nv * n);
          for (let i = 0; i < l.nv; i++) for (let k = 0; k < n; k++) a[i * n + k] = v[i * 8 + o + k];
          return new BufferAttribute(a, n);
        };
        const g = new InstancedBufferGeometry();
        g.setAttribute('position', pick(0, 3));
        g.setAttribute('normal', pick(3, 3));
        g.setAttribute('uv', pick(6, 2));
        g.setIndex(new BufferAttribute(new Uint16Array(bin, l.i, l.ni), 1));
        g.instanceCount = 0;
        const mesh = new Mesh(g, mat);
        mesh.customDepthMaterial = depth;
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.receiveShadow = true;
        mesh.castShadow = lod < 2;
        this.group.add(mesh);
        this.buckets.push({ mesh, room: 0 } as Bucket);
      });
    }
  }

  /** Refills the instances when the camera has moved a few metres or new ground has come in. */
  update(cam: Vec, now: number, surface: boolean) {
    this.group.visible = surface;
    if (!surface) return;
    const moved = Math.hypot(...sub(cam, this.anchor));
    if (moved > 6 || (now - this.last > 0.25 && this.game.rocks_dirty())) {
      this.anchor = [...cam];
      this.last = now;
      this.count = 0;
      this.game.fill_rocks(...cam, this.quality, this.pebbles);
      this.buckets.forEach((b, i) => {
        const d = this.game.rock_bucket(i);
        const n = d.length / 12;
        this.count += n;
        const g = b.mesh.geometry;
        if (n > b.room) {
          b.room = Math.ceil(n * 1.5) + 64;
          for (const [k, name] of [['pos', 'iPos'], ['rot', 'iRot'], ['misc', 'iMisc']] as const) {
            b[k] = new InstancedBufferAttribute(new Float32Array(b.room * 4), 4);
            b[k].setUsage(DynamicDrawUsage);
            g.setAttribute(name, b[k]);
          }
          g.dispose(); // frees the outgrown buffers; the rest are uploaded again
        }
        g.instanceCount = n;
        b.mesh.visible = n > 0;
        if (!n) return;
        const [p, r, m] = [b.pos.array, b.rot.array, b.misc.array];
        for (let j = 0, o = 0; j < n; j++, o += 12) for (let k = 0; k < 4; k++) {
          p[j * 4 + k] = d[o + k];
          r[j * 4 + k] = d[o + 4 + k];
          m[j * 4 + k] = d[o + 8 + k];
        }
        for (const a of [b.pos, b.rot, b.misc]) {
          a.clearUpdateRanges();
          a.addUpdateRange(0, n * 4);
          a.needsUpdate = true;
        }
      });
    }
    this.shift.value.set(...sub(this.anchor, cam));
  }
}
