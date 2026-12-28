// Reads single tiles out of the 1.4 TB global elevation file with HTTP range requests, and keeps them in the
// browser's cache so a place already visited loads at once.
import cog from './data/cog.json';

const dem = cog.files.dem;
const HOSTS = [cog.base, 'https://s3.us-west-2.amazonaws.com/planetarydems/mars/mesa/v1/']; // same bucket: twice the connections
const CACHE = 'mars-dem-v1';
const CHUNK = 64; // index entries read at a time

export const stats = { bytes: 0, tiles: 0, failed: 0, cached: 0, inflight: 0 };

let cache: Promise<Cache | null> | undefined;
const store = () => (cache ??= typeof caches === 'undefined' ? Promise.resolve(null) : caches.open(CACHE).catch(() => null));

// after a run of failures stop asking for a while: the ground is then built from coarser data straight away
let misses = 0;
let quietUntil = 0;

async function range(start: number, length: number, salt: number): Promise<ArrayBuffer> {
  if (performance.now() < quietUntil) throw new Error('elevation server out of reach');
  let last: unknown;
  for (let i = 0; i < 4; i++) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 12000 + 8000 * i);
    try {
      const r = await fetch(HOSTS[(salt + i) % HOSTS.length] + dem.url, {
        headers: { Range: `bytes=${start}-${start + length - 1}` },
        signal: ctl.signal,
      });
      if (r.status !== 206) throw new Error(`HTTP ${r.status}`);
      const b = await r.arrayBuffer();
      if (b.byteLength !== length) throw new Error('short read');
      stats.bytes += length;
      misses = 0;
      return b;
    } catch (e) {
      last = e;
      if (++misses >= 8) {
        misses = 0;
        quietUntil = performance.now() + 20000;
      }
      if (performance.now() < quietUntil) break;
      await new Promise((s) => setTimeout(s, 300 * 2 ** i));
    } finally {
      clearTimeout(timer);
    }
  }
  throw last;
}

const index = new Map<string, Promise<{ off: BigUint64Array; cnt: Uint32Array }>>();

function indexChunk(level: number, chunk: number) {
  const k = `${level}/${chunk}`;
  let p = index.get(k);
  if (!p) {
    const L = dem.levels[level];
    const total = Math.ceil(L.w / L.tile) * Math.ceil(L.h / L.tile);
    const a = chunk * CHUNK;
    const n = Math.min(CHUNK, total - a);
    p = cachedRange(`index/${k}`, async () => {
      const [o, c] = await Promise.all([range(L.offsets + a * 8, n * 8, chunk), range(L.counts + a * 4, n * 4, chunk + 1)]);
      const out = new Uint8Array(n * 12);
      out.set(new Uint8Array(o));
      out.set(new Uint8Array(c), n * 8);
      return out.buffer;
    }).then((b) => ({ off: new BigUint64Array(b, 0, n), cnt: new Uint32Array(b, n * 8, n) }));
    p.catch(() => index.delete(k));
    index.set(k, p);
  }
  return p;
}

async function cachedRange(name: string, load: () => Promise<ArrayBuffer>): Promise<ArrayBuffer> {
  const c = await store();
  const url = `https://mars.invalid/dem/${name}`;
  const hit = await c?.match(url).catch(() => undefined);
  if (hit) {
    stats.cached++;
    return hit.arrayBuffer();
  }
  const b = await load();
  c?.put(url, new Response(b.slice(0))).catch(() => {}); // a full disk only costs a later download
  return b;
}

const inflight = new Map<string, Promise<ArrayBuffer>>();

/** One compressed elevation tile; an empty buffer where the file has none. */
export function demTile(level: number, x: number, y: number): Promise<ArrayBuffer> {
  const k = `${level}/${x}/${y}`;
  let p = inflight.get(k);
  if (!p) {
    stats.inflight++;
    p = (async () => {
      const L = dem.levels[level];
      const i = y * Math.ceil(L.w / L.tile) + x;
      return cachedRange(k, async () => {
        const { off, cnt } = await indexChunk(level, Math.floor(i / CHUNK));
        const j = i % CHUNK;
        return cnt[j] ? range(Number(off[j]), cnt[j], x + y) : new ArrayBuffer(0);
      });
    })().finally(() => {
      inflight.delete(k);
      stats.inflight--;
    });
    p.then(() => stats.tiles++, () => stats.failed++);
    inflight.set(k, p);
  }
  return p;
}
