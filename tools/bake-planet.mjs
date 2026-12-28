// Bakes the small whole-planet base layers that ship with the game (everything finer is streamed while playing):
//   public/data/base-dem.bin   MESA overview 9 (9.2 km/px), i16 metres, row-delta + zlib
//   public/textures/mars-color.jpg   Viking MDIM 2.1 colour mosaic, 4096 x 2048
// Usage: node tools/bake-planet.mjs
import fs from 'node:fs';
import zlib from 'node:zlib';
import sharp from 'sharp';

const cog = JSON.parse(fs.readFileSync(new URL('../src/data/cog.json', import.meta.url)));
const out = new URL('../public/', import.meta.url);

async function get(url, headers = {}) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, { headers }).catch(() => null);
    if (r?.ok) return Buffer.from(await r.arrayBuffer());
    if (i > 3) throw new Error(`failed: ${url} ${r?.status}`);
    await new Promise((s) => setTimeout(s, 500 * 2 ** i));
  }
}

async function dem() {
  const f = cog.files.dem, L = f.levels[9], url = cog.base + f.url, T = L.tile;
  const rng = (a, n) => get(url, { Range: `bytes=${a}-${a + n - 1}` });
  const ta = Math.ceil(L.w / T), td = Math.ceil(L.h / T);
  const offs = await rng(L.offsets, ta * td * 8), cnts = await rng(L.counts, ta * td * 4);
  const h = new Float32Array(L.w * L.h).fill(NaN);
  for (let i = 0; i < ta * td; i++) {
    const n = cnts.readUInt32LE(i * 4);
    if (!n) continue;
    const r = zlib.inflateSync(await rng(Number(offs.readBigUInt64LE(i * 8)), n));
    const tx = i % ta, ty = Math.floor(i / ta), b = Buffer.alloc(4);
    for (let y = 0; y < T; y++) {
      const o = y * T * 4;
      for (let q = 1; q < T * 4; q++) r[o + q] = (r[o + q] + r[o + q - 1]) & 255;
      for (let x = 0; x < T; x++) {
        const X = tx * T + x, Y = ty * T + y;
        if (X >= L.w || Y >= L.h) continue;
        for (let k = 0; k < 4; k++) b[k] = r[o + (3 - k) * T + x];
        const v = b.readFloatLE(0);
        if (v > -9000 && v < 23000) h[Y * L.w + X] = v;
      }
    }
  }
  // fill the few nodata cells (polar caps) from their valid neighbours
  let holes = 0;
  for (let pass = 0; pass < 200; pass++) {
    let left = 0;
    const src = h.slice();
    for (let y = 0; y < L.h; y++) for (let x = 0; x < L.w; x++) {
      if (!Number.isNaN(src[y * L.w + x])) continue;
      let s = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const Y = y + dy; if (Y < 0 || Y >= L.h) continue;
        const v = src[Y * L.w + ((x + dx + L.w) % L.w)];
        if (!Number.isNaN(v)) { s += v; n++; }
      }
      if (n) h[y * L.w + x] = s / n; else left++;
      if (!pass) holes++;
    }
    if (!left) break;
  }
  const d = Buffer.alloc(L.w * L.h * 2);
  let mn = 1e9, mx = -1e9;
  for (let y = 0; y < L.h; y++) {
    let p = 0;
    for (let x = 0; x < L.w; x++) {
      const v = Math.round(h[y * L.w + x]); mn = Math.min(mn, v); mx = Math.max(mx, v);
      const e = (v - p) & 0xffff; p = v;
      d[(y * L.w + x)] = e & 255; d[L.w * L.h + y * L.w + x] = e >> 8; // two byte planes pack better
    }
  }
  const z = zlib.deflateSync(d, { level: 9 }), hd = Buffer.alloc(8);
  hd.writeUInt32LE(L.w, 0); hd.writeUInt32LE(L.h, 4);
  fs.writeFileSync(new URL('data/base-dem.bin', out), Buffer.concat([hd, z]));
  console.log(`base-dem ${L.w}x${L.h} ${mn}..${mx} m, filled ${holes} cells, ${(z.length / 1e6).toFixed(2)} MB`);
}

async function color() {
  const Z = 4, cols = 2 << Z, rows = 1 << Z, S = 256;
  const base = 'https://trek.nasa.gov/tiles/Mars/EQ/Mars_Viking_MDIM21_ClrMosaic_global_232m/1.0.0/default/default028mm';
  const img = Buffer.alloc(cols * S * rows * S * 3);
  const jobs = [];
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) jobs.push([x, y]);
  await Promise.all(Array.from({ length: 12 }, async () => {
    for (let j; (j = jobs.pop());) {
      const [x, y] = j;
      const raw = await sharp(await get(`${base}/${Z}/${y}/${x}.jpg`)).toColourspace('srgb').removeAlpha().raw().toBuffer();
      for (let r = 0; r < S; r++) raw.copy(img, ((y * S + r) * cols * S + x * S) * 3, r * S * 3, (r + 1) * S * 3);
    }
  }));
  const i = await sharp(img, { raw: { width: cols * S, height: rows * S, channels: 3 } })
    .resize(4096, 2048, { kernel: 'lanczos3' }).jpeg({ quality: 88, chromaSubsampling: '4:4:4' })
    .toFile(new URL('textures/mars-color.jpg', out).pathname);
  console.log(`mars-color ${i.width}x${i.height}, ${(i.size / 1e6).toFixed(2)} MB`);
}

await Promise.all([dem(), color()]);
