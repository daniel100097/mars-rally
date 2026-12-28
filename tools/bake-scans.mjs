// Downloads CC0 scans from Poly Haven and packs them for the game.
//   ground: 4 layers -> ground-albedo.jpg (RGB) and ground-surface.jpg (normal x, normal y, height), stacked vertically
//   rocks:  simplified to three levels of detail -> rocks.bin / rocks.json, rocks-albedo.jpg, rocks-normal.jpg
// Usage: node tools/bake-scans.mjs
import fs from 'node:fs';
import sharp from 'sharp';
import { MeshoptSimplifier as S } from 'meshoptimizer';

const out = new URL('../public/', import.meta.url);
const GROUND = ['red_sand', 'gravelly_sand', 'rock_face_03', 'cliff_side'];
const ROCKS = ['moon_rock_01', 'moon_rock_03', 'moon_rock_04', 'moon_rock_06', 'namaqualand_boulder_03', 'namaqualand_boulder_05', 'rock_07', 'rock_09'];
const get = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(`${r.status} ${u}`); return Buffer.from(await r.arrayBuffer()); };
const files = async (id) => JSON.parse(await get(`https://api.polyhaven.com/files/${id}`));
const raw = (b, n, ch) => sharp(b).resize(n, n).toColourspace(ch === 1 ? 'b-w' : 'srgb').removeAlpha().raw().toBuffer({ resolveWithObject: true });

async function ground() {
  const N = 1024, alb = [], srf = [];
  for (const id of GROUND) {
    const f = await files(id);
    const [d, n, h] = await Promise.all([f.Diffuse, f.nor_gl, f.Displacement].map((m) => get(m['1k'].jpg.url)));
    alb.push((await raw(d, N, 3)).data);
    const nr = await raw(n, N, 3), hr = await raw(h, N, 1), s = Buffer.alloc(N * N * 3);
    const hc = hr.info.channels, hist = new Uint32Array(256);
    for (let i = 0; i < N * N; i++) hist[hr.data[i * hc]]++;
    const q = (p) => { let a = 0; for (let v = 0; v < 256; v++) if ((a += hist[v]) >= p * N * N) return v; return 255; };
    const lo = q(0.01), hi = Math.max(q(0.99), lo + 1);
    for (let i = 0; i < N * N; i++) {
      s[i * 3] = nr.data[i * 3]; s[i * 3 + 1] = nr.data[i * 3 + 1];
      s[i * 3 + 2] = Math.max(0, Math.min(255, ((hr.data[i * hc] - lo) * 255) / (hi - lo)));
    }
    srf.push(s);
    console.log('ground', id, f.dimensions ?? '');
  }
  const o = { raw: { width: N, height: N * GROUND.length, channels: 3 } };
  await sharp(Buffer.concat(alb), o).jpeg({ quality: 86 }).toFile(new URL('textures/ground-albedo.jpg', out).pathname);
  await sharp(Buffer.concat(srf), o).jpeg({ quality: 90, chromaSubsampling: '4:4:4' }).toFile(new URL('textures/ground-surface.jpg', out).pathname);
}

const COMP = { 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const NUM = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };

async function rocks() {
  await S.ready;
  const N = 512, alb = [], nor = [], chunks = [], meta = [];
  let off = 0;
  const push = (a) => { const b = Buffer.from(a.buffer, a.byteOffset, a.byteLength); const at = off; chunks.push(b); off += b.length; const pad = (4 - (off % 4)) % 4; if (pad) { chunks.push(Buffer.alloc(pad)); off += pad; } return at; };
  for (const id of ROCKS) {
    const g = (await files(id)).gltf['1k'].gltf;
    const inc = Object.entries(g.include);
    const js = JSON.parse(await get(g.url));
    const bin = await get(inc.find(([k]) => k.endsWith('.bin'))[1].url);
    const tex = async (w) => get(inc.find(([k]) => k.includes(w))[1].url);
    alb.push((await raw(await tex('_diff'), N, 3)).data); nor.push((await raw(await tex('_nor_gl'), N, 3)).data);
    const acc = (i) => {
      const a = js.accessors[i], v = js.bufferViews[a.bufferView], T = COMP[a.componentType], n = NUM[a.type], o = (v.byteOffset ?? 0) + (a.byteOffset ?? 0);
      const st = v.byteStride ?? n * T.BYTES_PER_ELEMENT, r = new T(a.count * n);
      for (let k = 0; k < a.count; k++) r.set(new T(bin.buffer.slice(bin.byteOffset + o + k * st, bin.byteOffset + o + k * st + n * T.BYTES_PER_ELEMENT)), k * n);
      return r;
    };
    const p = js.meshes[0].primitives[0];
    const P = acc(p.attributes.POSITION), Nn = acc(p.attributes.NORMAL), U = acc(p.attributes.TEXCOORD_0), I = new Uint32Array(acc(p.indices)), nv = P.length / 3;
    // centre in xz, unit half-width; y = 0 at the base
    const mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
    for (let i = 0; i < nv; i++) for (let k = 0; k < 3; k++) { mn[k] = Math.min(mn[k], P[i * 3 + k]); mx[k] = Math.max(mx[k], P[i * 3 + k]); }
    const sc = 2 / Math.max(mx[0] - mn[0], mx[2] - mn[2]), c = [(mn[0] + mx[0]) / 2, mn[1], (mn[2] + mx[2]) / 2];
    for (let i = 0; i < nv; i++) for (let k = 0; k < 3; k++) P[i * 3 + k] = (P[i * 3 + k] - c[k]) * sc;
    const at = new Float32Array(nv * 5);
    for (let i = 0; i < nv; i++) at.set([Nn[i * 3], Nn[i * 3 + 1], Nn[i * 3 + 2], U[i * 2], U[i * 2 + 1]], i * 5);
    const lods = [];
    for (const target of [900, 220, 48]) {
      let [idx, err] = S.simplifyWithAttributes(I, P, 3, at, 5, [0.4, 0.4, 0.4, 0.3, 0.3], null, target * 3, 1, []);
      if (idx.length > target * 3 * 1.4) [idx, err] = S.simplifySloppy(I, P, 3, null, target * 3, 1);
      const map = new Map(), order = [], ii = new Uint16Array(idx.length);
      idx.forEach((v, k) => { if (!map.has(v)) { map.set(v, order.length); order.push(v); } ii[k] = map.get(v); });
      const vb = new Float32Array(order.length * 8);
      order.forEach((v, k) => vb.set([P[v * 3], P[v * 3 + 1], P[v * 3 + 2], ...at.subarray(v * 5, v * 5 + 5)], k * 8));
      lods.push({ v: push(vb), nv: order.length, i: push(ii), ni: ii.length });
      console.log(id, 'tris', I.length / 3, '->', idx.length / 3, 'err', err.toFixed(3));
    }
    meta.push({ id, height: +((mx[1] - mn[1]) * sc).toFixed(3), hx: +(((mx[0] - mn[0]) * sc) / 2).toFixed(3), hz: +(((mx[2] - mn[2]) * sc) / 2).toFixed(3), lods });
  }
  fs.writeFileSync(new URL('data/rocks.bin', out), Buffer.concat(chunks));
  fs.writeFileSync(new URL('../src/data/rocks.json', import.meta.url), JSON.stringify(meta));
  const o = { raw: { width: N, height: N * ROCKS.length, channels: 3 } };
  await sharp(Buffer.concat(alb), o).jpeg({ quality: 86 }).toFile(new URL('textures/rocks-albedo.jpg', out).pathname);
  await sharp(Buffer.concat(nor), o).jpeg({ quality: 90, chromaSubsampling: '4:4:4' }).toFile(new URL('textures/rocks-normal.jpg', out).pathname);
}

await ground();
await rocks();
