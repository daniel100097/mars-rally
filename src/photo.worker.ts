// Turns the global CTX photo mosaic into ground textures.
import init, { Photos } from './wasm/core';

const BASE = 'https://astro.arcgis.com/arcgis/rest/services/OnMars/CTX1/MapServer/tile/';
export type PhotoRequest = { key: number };
export type PhotoReply = { t: 'ready' } | { t: 'photo'; key: number; data: Uint8Array | null };

const post = (m: PhotoReply, move: Transferable[] = []) => (self as unknown as Worker).postMessage(m, move);
const canvas = new OffscreenCanvas(512, 512);
const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
let p: Photos;
const ready = init().then(() => {
  p = new Photos();
  post({ t: 'ready' });
});
const inflight = new Map<string, Promise<boolean>>();

async function pixels(z: number, x: number, y: number): Promise<Uint8Array | null> {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${BASE}${z}/${y}/${x}`, { signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (r?.status === 404) return new Uint8Array(0);
    if (r?.ok) {
      const bmp = await createImageBitmap(await r.blob()).catch(() => null);
      if (!bmp) return new Uint8Array(0);
      ctx.clearRect(0, 0, 512, 512);
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const d = ctx.getImageData(0, 0, 512, 512).data;
      return new Uint8Array(d.buffer);
    }
    await new Promise((s) => setTimeout(s, 400 * 2 ** i));
  }
  return null;
}

function load(z: number, x: number, y: number): Promise<boolean> {
  const k = `${z}/${x}/${y}`;
  let j = inflight.get(k);
  if (!j) {
    j = pixels(z, x, y).then((d) => {
      if (d) p.add(z, x, y, d);
      return d !== null;
    });
    j.finally(() => inflight.delete(k));
    inflight.set(k, j);
  }
  return j;
}

self.onmessage = async (e: MessageEvent<PhotoRequest>) => {
  await ready;
  const { key } = e.data;
  for (let round = 0; round < 3; round++) {
    const n = p.needs(key);
    if (!n.length) break;
    const ok = await Promise.all(Array.from({ length: n.length / 3 }, (_, i) => load(n[i * 3], n[i * 3 + 1], n[i * 3 + 2])));
    if (ok.includes(false)) {
      post({ t: 'photo', key, data: null });
      return;
    }
  }
  const data = p.build(key);
  post({ t: 'photo', key, data }, [data.buffer]);
};
