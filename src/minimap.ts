// The round map: real orbital photos under the course, heading up.
import { DEG, latLonOf, R, type Vec } from './math';

const URL = 'https://astro.arcgis.com/arcgis/rest/services/OnMars/CTX1/MapServer/tile/';

export class MiniMap {
  private g: CanvasRenderingContext2D;
  private tiles = new Map<string, HTMLImageElement>();
  private line: [number, number][] = [];
  private closed = false;
  range = 900; // metres from the middle to the edge
  big = false;

  constructor(private c: HTMLCanvasElement) {
    this.g = c.getContext('2d')!;
  }
  course(line: Float64Array | null, closed: boolean) {
    this.line = [];
    this.closed = closed;
    if (line) for (let i = 0; i < line.length; i += 3) this.line.push([line[i], line[i + 1]]);
  }
  private tile(z: number, x: number, y: number) {
    const n = 2 ** z, k = `${z}/${y}/${((x % (2 * n)) + 2 * n) % (2 * n)}`;
    let t = this.tiles.get(k);
    if (!t) {
      t = new Image();
      t.src = URL + k;
      this.tiles.set(k, t);
      if (this.tiles.size > 60) this.tiles.delete(this.tiles.keys().next().value!);
    }
    return t.complete && t.naturalWidth ? t : null;
  }

  draw(pos: Vec, heading: number, others: { pos: Vec; color: string }[]) {
    const g = this.g, S = this.c.width, h = S / 2;
    const [lat, lon] = latLonOf(pos), cos = Math.max(0.02, Math.cos(lat * DEG));
    const range = this.big ? this.range * 5 : this.range, k = h / range; // pixels per metre
    const mdeg = R * DEG;
    const at = (la: number, lo: number): [number, number] => {
      let d = lo - lon;
      d -= Math.round(d / 360) * 360;
      return [d * mdeg * cos * k, -(la - lat) * mdeg * k];
    };
    g.save();
    g.fillStyle = '#6b3d26';
    g.fillRect(0, 0, S, S);
    g.translate(h, h);
    if (!this.big) g.rotate(-heading);
    const z = Math.max(4, Math.min(12, Math.round(Math.log2((180 / 512 / (1 / k)) * mdeg))));
    const d = 180 / 2 ** z, reach = (range * 1.5) / mdeg;
    for (const lod of [z - 2, z]) {
      const dd = lod === z ? d : d * 4;
      const [x0, x1] = [-1, 1].map((s) => Math.floor((lon + (s * reach) / cos + 180) / dd));
      const [y0, y1] = [1, -1].map((s) => Math.max(0, Math.min(2 ** lod - 1, Math.floor((90 - lat - s * reach) / dd))));
      if (x1 - x0 > 12) continue;
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const t = this.tile(lod, x, y);
        if (!t) continue;
        const [px, py] = at(90 - y * dd, x * dd - 180);
        g.drawImage(t, px, py, dd * mdeg * cos * k + 0.7, dd * mdeg * k + 0.7);
      }
    }
    g.globalCompositeOperation = 'multiply';
    g.fillStyle = '#e09a6a';
    g.fillRect(-S, -S, 2 * S, 2 * S);
    g.globalCompositeOperation = 'source-over';
    if (this.line.length) {
      g.beginPath();
      // only the stretch in view: a long trek has thousands of points
      const n = this.line.length, edge = S * 1.1;
      let on = false;
      for (let i = 0; i < n + (this.closed ? 1 : 0); i++) {
        const [x, y] = at(...this.line[i % n]);
        if (Math.abs(x) > edge || Math.abs(y) > edge) { on = false; continue; }
        if (on) g.lineTo(x, y);
        else g.moveTo(x, y);
        on = true;
      }
      g.lineJoin = g.lineCap = 'round';
      g.strokeStyle = 'rgba(255,255,255,0.95)';
      g.lineWidth = 11;
      g.stroke();
      g.strokeStyle = '#2f86f5';
      g.lineWidth = 7;
      g.stroke();
      const [x, y] = at(...this.line[0]);
      g.fillStyle = '#ff5a1f';
      g.strokeStyle = '#fff';
      g.lineWidth = 3;
      g.beginPath();
      g.arc(x, y, 9, 0, 7);
      g.fill();
      g.stroke();
    }
    for (const o of others) {
      const [x, y] = at(...latLonOf(o.pos));
      g.fillStyle = o.color;
      g.strokeStyle = '#fff';
      g.lineWidth = 2.5;
      g.beginPath();
      g.arc(x, y, 8, 0, 7);
      g.fill();
      g.stroke();
    }
    if (this.big) g.rotate(heading);
    g.beginPath();
    g.moveTo(0, -17);
    g.lineTo(12, 13);
    g.lineTo(0, 6);
    g.lineTo(-12, 13);
    g.closePath();
    g.fillStyle = '#fff';
    g.strokeStyle = '#ff5a1f';
    g.lineWidth = 5;
    g.stroke();
    g.fill();
    g.restore();
    const a = this.big ? 0 : -heading, r = h - 22;
    g.font = '700 26px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillStyle = '#fff';
    g.strokeStyle = 'rgba(20,8,2,0.8)';
    g.lineWidth = 5;
    g.strokeText('N', h + Math.sin(a) * r, h - Math.cos(a) * r);
    g.fillText('N', h + Math.sin(a) * r, h - Math.cos(a) * r);
  }
}
