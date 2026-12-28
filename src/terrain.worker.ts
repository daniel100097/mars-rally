// Builds ground meshes and plans courses. The page fetches elevation tiles for it (see net.ts).
import init, { Builder } from './wasm/core';

export type TerrainRequest =
  | { t: 'init'; base: ArrayBuffer }
  | { t: 'sun'; dir: [number, number, number]; epoch: number }
  | { t: 'edits'; list: Float64Array; rev: number }
  | { t: 'build'; key: number }
  | { t: 'dem'; id: [number, number, number]; data: ArrayBuffer | null }
  | { t: 'course'; job: number; kind: number; points: number[]; size: number; seed: number }
  | { t: 'smooth'; job: number; points: number[] };
export type TerrainReply =
  | { t: 'ready' }
  | { t: 'need'; id: [number, number, number] }
  | { t: 'tile'; key: number; epoch: number; vertices: Uint8Array; heights: Float32Array; rocks: Float32Array; info: Float64Array; partial: boolean; rev: number }
  | { t: 'course'; job: number; line: Float64Array };

const post = (m: TerrainReply, move: Transferable[] = []) => (self as unknown as Worker).postMessage(m, move);
let b: Builder;
let epoch = 0;
let rev = 0;
const waiting = new Map<string, ((ok: boolean) => void)[]>();

/** Has the page fetch whatever `needs` lists; false when some of it could not be had. */
async function gather(needs: () => Uint32Array): Promise<boolean> {
  // a tile can be dropped from the builder's memory while others arrive, so look again until nothing is missing
  for (let round = 0; round < 4; round++) {
    const n = needs();
    if (!n.length) return true;
    const got = await Promise.all(
      Array.from({ length: n.length / 3 }, (_, i) => {
        const id: [number, number, number] = [n[i * 3], n[i * 3 + 1], n[i * 3 + 2]];
        const k = id.join('/');
        return new Promise<boolean>((done) => {
          const w = waiting.get(k);
          if (w) w.push(done);
          else {
            waiting.set(k, [done]);
            post({ t: 'need', id });
          }
        });
      }),
    );
    if (got.includes(false)) return false;
  }
  return needs().length === 0;
}

self.onmessage = async (e: MessageEvent<TerrainRequest>) => {
  const m = e.data;
  switch (m.t) {
    case 'init':
      await init();
      b = new Builder(new Uint8Array(m.base));
      post({ t: 'ready' });
      break;
    case 'sun':
      b.set_sun(...m.dir);
      epoch = m.epoch;
      break;
    case 'edits':
      b.set_edits(m.list);
      rev = m.rev;
      break;
    case 'dem': {
      const [l, x, y] = m.id;
      if (m.data) b.add(l, x, y, new Uint8Array(m.data));
      const k = m.id.join('/');
      const w = waiting.get(k) ?? [];
      waiting.delete(k);
      w.forEach((f) => f(m.data !== null));
      break;
    }
    case 'build': {
      // without its elevation tiles a mesh is still built, from the next coarser data: the ground never has holes
      const complete = await gather(() => b.needs(m.key));
      b.build(m.key);
      const [vertices, heights, rocks, info] = [b.vertices(), b.heights(), b.rocks(), b.info()];
      post({ t: 'tile', key: m.key, epoch, vertices, heights, rocks, info, partial: !complete, rev }, [vertices.buffer, heights.buffer, rocks.buffer, info.buffer]);
      break;
    }
    case 'course': {
      const p = new Float64Array(m.points);
      await gather(() => b.course_needs(m.kind, p, m.size));
      const line = b.course(m.kind, p, m.size, m.seed);
      post({ t: 'course', job: m.job, line }, [line.buffer]);
      break;
    }
    case 'smooth': {
      const line = b.smooth(new Float64Array(m.points));
      post({ t: 'course', job: m.job, line }, [line.buffer]);
      break;
    }
  }
};
