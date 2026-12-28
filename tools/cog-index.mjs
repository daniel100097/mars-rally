// Reads the IFD chain of the global MESA Cloud-Optimized GeoTIFFs and writes the pyramid tables the game streams from.
// Usage: node tools/cog-index.mjs > src/data/cog.json
const BASE = 'https://planetarydems.s3.us-west-2.amazonaws.com/mars/mesa/v1/';
const FILES = { dem: 'dem/mesa_mars_dem_18m_v1.tif', img: 'ctx_image/mesa_ctx_image_6m_v1.tif' };
const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 12: 8, 13: 4, 16: 8 };

async function range(url, a, b) {
  const r = await fetch(url, { headers: { Range: `bytes=${a}-${b}` } });
  if (r.status !== 206) throw new Error(`HTTP ${r.status} for ${url}`);
  return new DataView(await r.arrayBuffer());
}

const out = {};
for (const [name, path] of Object.entries(FILES)) {
  const url = BASE + path;
  const head = await range(url, 0, 15);
  if (head.getUint16(2, true) !== 43) throw new Error('not a BigTIFF');
  let off = Number(head.getBigUint64(8, true));
  const levels = [];
  while (off) {
    const d = await range(url, off, off + 1023);
    const n = Number(d.getBigUint64(0, true));
    const tag = {};
    for (let i = 0; i < n; i++) {
      const e = 8 + i * 20;
      const type = d.getUint16(e + 2, true);
      const count = Number(d.getBigUint64(e + 4, true));
      const size = SIZE[type] ?? 1;
      const inline = count * size <= 8;
      const value = !inline ? Number(d.getBigUint64(e + 12, true))
        : size === 2 ? d.getUint16(e + 12, true) : size === 4 ? d.getUint32(e + 12, true)
        : size === 8 ? Number(d.getBigUint64(e + 12, true)) : d.getUint8(e + 12);
      tag[d.getUint16(e, true)] = { type, count, value, inline };
    }
    levels.push({
      w: tag[256].value, h: tag[257].value, tile: tag[322].value,
      offsets: tag[324].value, offsetBytes: SIZE[tag[324].type],
      counts: tag[325].value, countBytes: SIZE[tag[325].type],
      predictor: tag[317]?.value ?? 1, compression: tag[259].value, single: tag[324].inline || undefined,
    });
    off = Number(d.getBigUint64(8 + n * 20, true));
  }
  out[name] = { url: path, levels };
}
console.log(JSON.stringify({ base: BASE, files: out }, null, 1));
