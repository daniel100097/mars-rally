// Building a town: the overhead camera, the tools, previews, undo, and the town that grows by itself.
import {
  AmbientLight, DirectionalLight, Group, Matrix4, Mesh, MeshBasicMaterial, PerspectiveCamera, Scene, Vector3, WebGLRenderTarget, type WebGLRenderer, type BufferGeometry,
} from 'three';
import type { Rig } from './camera';
import { applyEdit, extent, layRoad, nearestRoad, own, pack, ROADS, saveTown, stats, type City, type Edit, type Item, type Road, type RoadKind, type Town } from './city';
import { BUILDINGS, byId, materials, parts, type Building } from './city-models';
import { add, clamp, cross, dirOf, dot, eastNorth, latLonOf, len, norm, R, reject, scale, sub, type Vec } from './math';
import { heading } from './planet';
import { copy } from './room';
import type { Game } from './wasm/core';

type Tool = { kind: 'look' } | { kind: 'road'; road: RoadKind } | { kind: 'place'; b: Building } | { kind: 'clear' };
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const ICONS = {
  look: 'M5 3l14 8-6 2-3 6z', clear: 'M5 7h14M9 7V4h6v3M7 7l1 13h8l1-13', street: 'M8 3L5 21M16 3l3 18M12 5v3M12 11v3M12 17v3', avenue: 'M6 3L3 21M18 3l3 18M11 3v18M13 3v18', track: 'M8 5h8a5 5 0 010 10H8A5 5 0 018 5zM8 19h8',
};

export class Builder {
  tool: Tool = { kind: 'look' };
  /** The camera looks at `at` from `dist` metres, turned by `yaw` and tipped by `tilt` (radians up from level). */
  at: Vec = [1, 0, 0];
  yaw = 0.6;
  tilt = 0.75;
  dist = 190;
  private want = { yaw: 0.6, tilt: 0.75, dist: 190 };
  private turn = 0;
  cursor: Vec | null = null;
  private ghost = new Group();
  private ghostMat = new MeshBasicMaterial({ transparent: true, opacity: 0.55, depthWrite: false, color: 0x59b8ff, fog: false });
  private ghostRoad: Mesh<BufferGeometry, MeshBasicMaterial> | null = null;
  private clicks: Vec[] = [];
  private keys = new Set<string>();
  private undo: Edit[] = [];
  private picked: Item | Road | null = null;
  private dirtyRoad = 0;
  active = false;
  onRace: (r: Road) => void = () => {};
  onDrive: (at: Vec, dir: Vec) => void = () => {};
  note: (s: string, secs?: number) => void = () => {};
  /** Every change made here, for the others in the room. */
  onEdit: (e: Edit | { name: string }) => void = () => {};
  /** Whether others are building along. */
  together = false;

  constructor(private city: City, private game: Game, private rig: Rig, private canvas: HTMLElement, renderer: WebGLRenderer) {
    city.group.add(this.ghost);
    this.toolbar(renderer);
    this.bind();
  }

  // ---- opening ----
  open(town: Town, look: Vec) {
    this.at = norm(look);
    this.active = true;
    this.undo = [];
    this.pickTool({ kind: 'look' });
    if (this.city.town !== town) this.city.load(town);
    $<HTMLInputElement>('b-name').value = town.name;
    this.show();
  }
  close() {
    this.active = false;
    this.clearGhost();
    this.keys.clear();
    this.select(null);
  }

  private bind() {
    const c = this.canvas, pts = new Map<number, { x: number; y: number; b: number }>();
    let moved = 0, pinch: { d: number; a: number } | null = null;
    const nd = (e: PointerEvent | MouseEvent): [number, number] => [(e.clientX / innerWidth) * 2 - 1, 1 - (e.clientY / innerHeight) * 2];
    c.addEventListener('contextmenu', (e) => this.active && e.preventDefault());
    c.addEventListener('pointerdown', (e) => {
      if (!this.active) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY, b: e.button });
      moved = 0;
      pinch = null;
    });
    c.addEventListener('pointermove', (e) => {
      if (!this.active) return;
      const p = pts.get(e.pointerId);
      if (!p) return void (this.cursor = e.pointerType === 'mouse' ? this.hit(...nd(e)) : null);
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      p.x = e.clientX;
      p.y = e.clientY;
      moved += Math.abs(dx) + Math.abs(dy);
      if (pts.size === 2) {
        const [a, b] = [...pts.values()], q = { d: Math.hypot(a.x - b.x, a.y - b.y), a: Math.atan2(b.y - a.y, b.x - a.x) };
        if (pinch) { this.want.dist = clamp((this.want.dist * pinch.d) / q.d, 14, 3000); this.want.yaw += q.a - pinch.a; this.want.tilt = clamp(this.want.tilt + dy * 0.002, 0.12, 1.5); }
        pinch = q;
        return;
      }
      if (moved < 6) return;
      if (p.b === 2 || e.altKey) { this.want.yaw += dx * 0.006; this.want.tilt = clamp(this.want.tilt + dy * 0.005, 0.12, 1.5); }
      else this.pan(-dx, dy);
      this.cursor = null;
    });
    const up = (e: PointerEvent) => {
      const p = pts.get(e.pointerId);
      pts.delete(e.pointerId);
      if (!this.active || !p || e.type !== 'pointerup' || moved >= 6) return;
      if (p.b === 2) return this.cancel();
      const at = this.hit(...nd(e));
      if (at) this.click(at);
    };
    c.addEventListener('pointerup', up);
    c.addEventListener('pointercancel', up);
    c.addEventListener('dblclick', () => this.active && this.tool.kind === 'road' && this.finishRoad());
    c.addEventListener('wheel', (e) => {
      if (!this.active) return;
      e.preventDefault();
      if (e.shiftKey) this.turn += Math.sign(e.deltaY || e.deltaX) * 15;
      else this.want.dist = clamp(this.want.dist * Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.0012)), 14, 3000);
    }, { passive: false });
    window.addEventListener('keydown', (e) => {
      if (!this.active || (e.target as HTMLElement).closest?.('input, dialog')) return;
      if ((e.ctrlKey || e.metaKey) && e.code === 'KeyZ') { e.preventDefault(); return this.back(); }
      if (e.ctrlKey || e.metaKey) return;
      if (e.code === 'KeyR') this.turn += e.shiftKey ? -15 : 15;
      else if (e.code === 'Enter') this.finishRoad();
      else if (e.code === 'Backspace' && this.clicks.length) this.clicks.pop();
      else if (e.code === 'Delete' || e.code === 'Backspace') this.removePicked();
      else if (e.code === 'KeyX') this.pickTool({ kind: 'clear' });
      else this.keys.add(e.code);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
    $('b-undo').onclick = () => this.back();
    $('b-grow').onclick = () => this.grow();
    $('b-share').onclick = async () => {
      const t = this.city.town;
      if (!t) return;
      const url = `${location.origin}${location.pathname}#town=${await pack(t)}`;
      if (await copy(url, 'Copy this link')) this.note('Link copied. Anyone who opens it gets this town', 3);
    };
    $<HTMLInputElement>('b-name').oninput = (e) => { const t = this.city.town; if (t) { t.name = (e.target as HTMLInputElement).value.slice(0, 40) || 'New town'; this.keep(); this.onEdit({ name: t.name }); } };
    $('b-drive').onclick = () => {
      const t = this.city.town, r = t && nearestRoad(t, this.at, 400);
      this.onDrive(r ? norm(r.at) : this.at, r ? r.dir : heading(this.at, (this.yaw * 180) / Math.PI));
    };
    $('b-race').onclick = () => this.picked && 'p' in this.picked && this.onRace(this.picked);
    $('b-launch').onclick = () => { if (this.picked && 't' in this.picked) this.city.launch(this.picked); };
    $('b-remove').onclick = () => this.removePicked();
  }

  /** Esc or a right click: drop what is in hand first; true when there was something to drop. */
  cancel(): boolean {
    if (this.clicks.length) { this.clicks = []; this.clearGhost(); return true; }
    if (this.tool.kind !== 'look') { this.pickTool({ kind: 'look' }); return true; }
    if (this.picked) { this.select(null); return true; }
    return false;
  }

  // ---- toolbar ----
  private toolbar(renderer: WebGLRenderer) {
    const bar = $('b-tools');
    const shots = this.thumbnails(renderer);
    const button = (label: string, title: string, pic: string | HTMLCanvasElement, tool: Tool) => {
      const b = document.createElement('button');
      b.title = title;
      if (typeof pic === 'string') b.innerHTML = `<svg viewBox="0 0 24 24"><path d="${pic}"/></svg>`;
      else b.append(pic);
      const s = document.createElement('span');
      s.textContent = label;
      b.append(s);
      b.onclick = () => this.pickTool(tool);
      b.dataset.tool = tool.kind === 'road' ? tool.road : tool.kind === 'place' ? tool.b.id : tool.kind;
      return b;
    };
    const group = (name: string, list: HTMLElement[]) => {
      const g = document.createElement('div'), h = document.createElement('small'), r = document.createElement('div');
      h.textContent = name;
      r.append(...list);
      g.append(h, r);
      return g;
    };
    bar.append(
      group('Tools', [button('Look', 'Look around, select things', ICONS.look, { kind: 'look' }), button('Remove', 'Remove a building or road (X)', ICONS.clear, { kind: 'clear' })]),
      group('Roads', (Object.keys(ROADS) as RoadKind[]).map((k) => button(ROADS[k].name, ROADS[k].note, ICONS[k], { kind: 'road', road: k }))),
      ...(['Homes', 'Supply', 'Fun'] as const).map((g) => group(g, BUILDINGS.filter((b) => b.group === g).map((b) => button(b.name, b.note, shots.get(b.id)!, { kind: 'place', b })))),
    );
  }

  /** Small pictures of every building, drawn once. */
  private thumbnails(renderer: WebGLRenderer) {
    const N = 144, rt = new WebGLRenderTarget(N, N, { samples: 4 }), out = new Map<string, HTMLCanvasElement>(), mats = materials();
    mats.light(0.25, 1, 0);
    const scene = new Scene(), sun = new DirectionalLight(0xfff1de, 3.6);
    sun.position.set(-1.2, 1.5, -1.6);
    scene.add(sun, new AmbientLight(0xd9b8a0, 1.7));
    const data = new Uint8Array(N * N * 4);
    const shadows = renderer.shadowMap.enabled;
    renderer.shadowMap.enabled = false;
    for (const b of BUILDINGS) {
      const g = new Group();
      for (const [k, geo] of [...parts(b), ...(b.rider ? parts(b, true) : [])]) g.add(new Mesh(geo, mats.all[k]));
      scene.add(g);
      const tall = Math.max(4, ...b.solids.map((s) => s.tall)), r = Math.hypot(b.w, b.d, tall * 0.55) * 1.02;
      const cam = new PerspectiveCamera(24, 1, 1, 2000), d = r / Math.sin((12 * Math.PI) / 180);
      cam.position.set(-0.62, 0.42, -0.72).normalize().multiplyScalar(d).add(new Vector3(0, tall * 0.42, 0));
      cam.lookAt(0, tall * 0.42, 0);
      renderer.setRenderTarget(rt);
      renderer.setClearColor(0x000000, 0);
      renderer.clear();
      renderer.render(scene, cam);
      renderer.readRenderTargetPixels(rt, 0, 0, N, N, data);
      const c = document.createElement('canvas');
      c.width = c.height = N;
      const x = c.getContext('2d')!, img = x.createImageData(N, N);
      for (let y = 0; y < N; y++) for (let i = 0; i < N * 4; i++) {
        const v = data[(N - 1 - y) * N * 4 + i];
        img.data[y * N * 4 + i] = i % 4 === 3 ? v : 255 * Math.min(1, (v / 255) * 1.25) ** (1 / 2.2);
      }
      x.putImageData(img, 0, 0);
      out.set(b.id, c);
      scene.remove(g);
    }
    renderer.setRenderTarget(null);
    renderer.setClearColor(0x000000, 1);
    renderer.shadowMap.enabled = shadows;
    rt.dispose();
    Object.values(mats.all).forEach((m) => m.dispose());
    return out;
  }

  pickTool(t: Tool) {
    this.tool = t;
    this.clicks = [];
    this.clearGhost();
    if (t.kind !== 'look') this.select(null);
    const id = t.kind === 'road' ? t.road : t.kind === 'place' ? t.b.id : t.kind;
    document.querySelectorAll<HTMLButtonElement>('#b-tools button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === id)));
    $('b-hint').textContent = t.kind === 'look' ? 'Drag to move, right-drag to turn, scroll to zoom. Click a road or building to select it.'
      : t.kind === 'clear' ? 'Click what should go. Right-click to stop.'
      : t.kind === 'road' ? `${ROADS[t.road].note}. Click along the way, double-click to finish. Click your first point to close a loop.`
      : `${t.b.note}. Click to place, R to turn. It lines up with a nearby road; hold Alt to place freely.`;
    if (t.kind === 'place') for (const [, g] of [...parts(t.b), ...(t.b.rider ? parts(t.b, true) : [])]) this.ghost.add(new Mesh(g, this.ghostMat));
  }
  private clearGhost() {
    this.ghost.clear();
    if (this.ghostRoad) { this.city.group.remove(this.ghostRoad); this.ghostRoad.geometry.dispose(); this.ghostRoad = null; }
  }

  // ---- using the tools ----
  /** Where the pointer's ray meets the ground. */
  hit(x: number, y: number): Vec | null {
    const d = this.rig.ray(x, y);
    const alt = (t: number) => { const p = add(this.rig.pos, d, t), g = this.game.ground(...p); return len(p) - R - (Number.isNaN(g) ? 0 : g); };
    let t = 0, a = alt(0);
    for (let i = 0; i < 260 && t < 30000; i++) {
      const n = t + clamp(a * 0.55, 0.6, 400), b = alt(n);
      if (b < 0) {
        let [lo, hi] = [t, n];
        for (let k = 0; k < 14; k++) { const m = (lo + hi) / 2; if (alt(m) < 0) hi = m; else lo = m; }
        return add(this.rig.pos, d, hi);
      }
      t = n;
      a = b;
    }
    return null;
  }

  /** Where a building would go: beside the nearest road and facing it, unless `free`. */
  private spot(b: Building, p: Vec, free: boolean, town = this.city.town!): Item & { ok: boolean } {
    let up = norm(p), a = this.turn;
    const r = free || b.id === 'arch' || b.id === 'ramp' ? null : nearestRoad(town, p, b.d + 12);
    if (r) {
      const side = Math.sign(dot(cross(r.dir, up), sub(scale(up, R), r.at))) || 1, out = scale(cross(r.dir, up), side);
      up = norm(add(r.at, out, ROADS[r.road.k].half + 3 + b.d));
      const q = add(up, scale(out, -1), 0), [e, n] = eastNorth(up);
      const face = reject(sub(q, up), up);
      a = (Math.atan2(dot(face, e), dot(face, n)) * 180) / Math.PI + this.turn;
    } else if (b.id === 'arch' || b.id === 'ramp') {
      const near = free ? null : nearestRoad(town, p, 1);
      if (near) {
        up = norm(near.at);
        const [e, n] = eastNorth(up), view = dot(near.dir, this.rig.fwd) < 0 ? -1 : 1;
        a = (Math.atan2(dot(near.dir, e) * view, dot(near.dir, n) * view) * 180) / Math.PI + (this.turn % 360 >= 90 && this.turn % 360 < 270 ? 180 : 0);
      }
    }
    const [lat, lon] = latLonOf(up), g = this.game.ground(...up);
    const f = heading(up, a), x = cross(f, up), P = scale(up, R);
    let ok = !Number.isNaN(g);
    // sample the footprint against buildings and roads
    const bridge = b.id === 'arch' || b.id === 'ramp';
    for (const i of [-1, 0, 1]) for (const j of [-1, 0, 1]) {
      const q = add(add(P, x, i * b.w), f, j * b.d);
      if (this.blockedBy(q, town) || (!bridge && nearestRoad(town, q, -0.4))) ok = false;
    }
    return { t: b.id, lat, lon, a: ((a % 360) + 360) % 360, h: Number.isNaN(g) ? 0 : Math.round(g * 100) / 100, ok };
  }
  private blockedBy(q: Vec, town: Town) {
    if (town === this.city.town) return !!this.city.blocked(q, 0.4);
    const keep = this.city.town;
    this.city.town = town;
    const r = this.city.blocked(q, 0.4);
    this.city.town = keep;
    return !!r;
  }

  /** Road clicks stick to roads that are there, and to the start of this one. */
  private stick(p: Vec): { p: Vec; loop: boolean } {
    const q = scale(norm(p), R), first = this.clicks[0];
    if (this.clicks.length > 2 && len(sub(q, first)) < 16) return { p: first, loop: true };
    const r = nearestRoad(this.city.town!, q, 5);
    return { p: r ? scale(norm(r.at), R) : q, loop: false };
  }

  private free = false;
  private click(p: Vec) {
    const t = this.city.town, tool = this.tool;
    if (!t) return;
    if (tool.kind === 'place') {
      const s = this.spot(tool.b, p, this.free);
      if (!s.ok) return this.note('Something is in the way there');
      const { ok: _, ...item } = s;
      this.change({ items: [item] });
    } else if (tool.kind === 'road') {
      const s = this.stick(p);
      if (s.loop) return this.finishRoad(true);
      if (this.clicks.length && len(sub(s.p, this.clicks[this.clicks.length - 1])) < 6) return this.finishRoad();
      this.clicks.push(s.p);
    } else {
      const item = this.city.blocked(p, 0), road = item ? null : nearestRoad(t, p, 1)?.road ?? null;
      if (tool.kind === 'clear') { if (item || road) this.remove((item ?? road)!); } else this.select(item ?? road);
    }
  }
  private finishRoad(loop = false) {
    if (this.tool.kind !== 'road' || this.clicks.length < 2) return;
    const t = this.city.town!, r = layRoad(this.game, t, this.tool.road, this.clicks, loop);
    this.clicks = [];
    this.clearGhost();
    if (!r) return this.note('That road is too short');
    // buildings the road runs through make way
    const hit = t.items.filter((i) => { const b = byId.get(i.t)!; return !['arch', 'ramp'].includes(i.t) && nearestRoad({ ...t, roads: [r] }, dirOf(i.lat, i.lon), Math.min(b.w, b.d)); });
    this.change({ roads: [r] }, { items: hit });
    if (hit.length) this.note(`${hit.length} building${hit.length > 1 ? 's' : ''} cleared for the road`);
    if (loop && r.k === 'track') { this.pickTool({ kind: 'look' }); this.select(r); }
  }
  private remove(x: Item | Road) {
    this.change({}, 'p' in x ? { roads: [x] } : { items: [x] });
    this.select(null);
  }
  private removePicked() {
    if (this.picked) this.remove(this.picked);
  }
  private select(x: Item | Road | null) {
    this.picked = x;
    $('b-pick').hidden = !x;
    if (!x) return;
    const road = 'p' in x;
    $('b-pick-name').textContent = road ? `${ROADS[x.k].name}, ${((x.p.length * 4) / 1000).toFixed(2)} km${x.loop ? ' loop' : ''}` : byId.get(x.t)!.name;
    $('b-launch').hidden = road || x.t !== 'pad';
    $('b-race').hidden = !road || x.p.length < (x.loop ? 60 : 100);
  }

  private change(more: Partial<Edit['add']>, less: Partial<Edit['cut']> = {}) {
    const e = { add: { items: [], roads: [], ...more }, cut: { items: [], roads: [], ...less } };
    this.undo.push(e);
    if (this.undo.length > 60) this.undo.shift();
    this.take(e);
    this.onEdit(e);
  }
  private back() {
    const u = this.undo.pop();
    if (!u || !this.city.town) return this.note('Nothing to undo');
    const e = { add: u.cut, cut: u.add };
    this.take(e);
    this.onEdit(e);
  }
  /** Puts an edit into the town on screen, whoever made it. */
  take(e: Edit | { name: string }) {
    const t = this.city.town!;
    if ('name' in e) {
      t.name = e.name;
      $<HTMLInputElement>('b-name').value = t.name;
    } else {
      applyEdit(t, e);
      const x = extent(e);
      this.city.sync(scale(x.at, R + (this.game.ground(...x.at) || 0)), x.radius);
      if (this.picked && ![...t.items, ...t.roads].includes(this.picked)) this.select(null);
    }
    if (this.active) this.keep();
  }
  private keep() {
    if (this.city.town && !this.together) own(this.city.town);
    if (this.city.town && !saveTown(this.city.town)) this.note('The browser has no room left to save this town', 4);
    this.show();
  }
  private show() {
    const t = this.city.town;
    if (!t) return;
    const s = stats(t);
    $('b-people').textContent = s.people.toLocaleString('en');
    const meter = (id: string, got: number, need: number) => {
      const el = $(id), ok = got >= need;
      el.querySelector('b')!.textContent = `${Math.round(got)} / ${Math.round(need)}`;
      el.classList.toggle('low', !ok);
      (el.querySelector('i') as HTMLElement).style.width = `${need ? clamp((got / need) * 100, 3, 100) : got ? 100 : 0}%`;
    };
    meter('b-power', s.made, s.used);
    meter('b-water', s.water, s.drink);
    meter('b-food', s.food, s.homes);
    const lack = [s.power < 1 && 'power', s.water < s.drink && 'water', s.food < s.homes && 'food'].filter(Boolean);
    $('b-need').textContent = !s.buildings ? 'Lay a road, then add homes beside it' : s.homes === 0 ? 'Nobody lives here yet' : lack.length ? `${s.homes - s.people} homes stand empty: more ${lack.length > 1 ? `${lack.slice(0, -1).join(', ')} and ${lack.at(-1)}` : lack[0]} needed` : 'Everyone has power, water and food';
  }

  // ---- a town that builds itself ----
  /** Streets, a ring, a race track and buildings to match, on the ground in view. */
  grow() {
    const t = this.city.town;
    if (!t) return;
    const c = norm(this.at), [e, n] = eastNorth(c), a0 = Math.random() * Math.PI;
    const at = (x: number, y: number) => norm(add(add(scale(c, R), e, x * Math.cos(a0) - y * Math.sin(a0)), n, x * Math.sin(a0) + y * Math.cos(a0)));
    if (t.items.length + t.roads.length && nearestRoad(t, c, 330)) return this.note('There is a town here already. Look at open ground first', 3);
    const [items, roads] = [t.items.length, t.roads.length];
    const road = (k: RoadKind, pts: [number, number][], loop = false) => {
      const r = layRoad(this.game, t, k, pts.map(([x, y]) => scale(at(x, y), R)), loop);
      if (r) t.roads.push(r);
    };
    const line = (x0: number, y0: number, x1: number, y1: number): [number, number][] => Array.from({ length: 7 }, (_, i) => [x0 + ((x1 - x0) * i) / 6, y0 + ((y1 - y0) * i) / 6]);
    const ring = (rx: number, ry: number, m: number, wob = 0): [number, number][] => Array.from({ length: m }, (_, i) => { const q = (i / m) * Math.PI * 2, w = 1 + wob * Math.sin(q * 3 + 1.1); return [Math.cos(q) * rx * w, Math.sin(q) * ry * w]; });
    road('avenue', line(-260, 0, 260, 0));
    road('avenue', line(0, -260, 0, 260));
    road('street', ring(118, 118, 12), true);
    road('street', ring(236, 236, 18), true);
    for (const q of [Math.PI / 4, (3 * Math.PI) / 4, (5 * Math.PI) / 4, (7 * Math.PI) / 4]) road('street', line(Math.cos(q) * 118, Math.sin(q) * 118, Math.cos(q) * 236, Math.sin(q) * 236));
    road('track', ring(372, 330, 18, 0.13), true);
    const put = (id: string, x: number, y: number, r = 34): boolean => {
      const b = byId.get(id)!;
      for (let k = 0; k < 10; k++) {
        const s = this.spot(b, scale(at(x + (Math.random() - 0.5) * r * (k / 5), y + (Math.random() - 0.5) * r * (k / 5)), R), false, t);
        if (!s.ok) continue;
        const { ok: _, ...item } = s;
        t.items.push(item);
        return true;
      }
      return false;
    };
    const turn = this.turn;
    this.turn = 0;
    for (const [sx, sy] of [[1, 1], [-1, -1], [1, -1]]) put('tower', sx * 34, sy * 34, 26);
    for (const [k, x, y] of [['reactor', 300, 60], ['reactor', -300, -70], ['pad', 292, -250], ['well', -290, 90], ['well', 70, 296], ['mast', -70, 292], ['stand', -330, 60], ['stand', 330, -60], ['garage', 296, 150]] as [string, number, number][]) put(k, x, y, 70);
    // plot by plot from the middle outward, always what the town is shortest of
    const homes = ['block', 'dome', 'block', 'cluster', 'dome', 'block'];
    let k = 0;
    for (const rr of [92, 146, 208, 264]) for (let i = 0; i < Math.round(rr / 7); i++) {
      const q = (i / Math.round(rr / 7)) * Math.PI * 2 + rr, s = stats(t);
      const id = s.used > s.made * 0.92 ? (rr > 200 ? 'reactor' : 'solar') : s.drink > s.water * 0.92 ? 'well' : s.homes > s.food * 0.96 ? 'greenhouse' : homes[k++ % homes.length];
      put(id, Math.cos(q) * rr, Math.sin(q) * rr, 24);
    }
    for (let i = 0; i < 12; i++) {
      const s = stats(t), id = s.used > s.made ? 'reactor' : s.drink > s.water ? 'well' : s.homes > s.food ? 'greenhouse' : '';
      if (!id) break;
      put(id, Math.cos(i * 1.7) * 285, Math.sin(i * 1.7) * 285, 90);
    }
    this.turn = turn;
    this.city.sync(scale(c, R + (this.game.ground(...c) || 0)), 620);
    this.want.dist = 620;
    const made = { add: { items: t.items.slice(items), roads: t.roads.slice(roads) }, cut: { items: [], roads: [] } };
    this.undo.push(made);
    this.keep();
    this.onEdit(made);
  }

  // ---- camera ----
  private pan(dx: number, dy: number) {
    const k = (this.dist * 0.94) / innerHeight, up = this.at, f = heading(up, (this.yaw * 180) / Math.PI), x = cross(f, up);
    this.at = norm(add(add(scale(up, R), x, dx * k), f, (dy * k) / Math.max(0.35, Math.sin(this.tilt))));
  }
  /** Moves the camera and the previews; gives the point it looks at. */
  update(dt: number, alt: boolean): Vec {
    this.free = alt;
    const k = (...c: string[]) => (c.some((q) => this.keys.has(q)) ? 1 : 0), v = 640 * dt;
    const px = k('KeyD', 'ArrowRight') - k('KeyA', 'ArrowLeft'), py = k('KeyW', 'ArrowUp') - k('KeyS', 'ArrowDown');
    if (px || py) this.pan(px * v, py * v);
    this.want.yaw += (k('KeyE') - k('KeyQ')) * dt * 1.6;
    const s = 1 - Math.exp(-dt * 9);
    this.yaw += (this.want.yaw - this.yaw) * s;
    this.tilt += (this.want.tilt - this.tilt) * s;
    this.dist *= (this.want.dist / this.dist) ** s;
    const up = this.at, g = this.game.ground(...up), base = scale(up, R + (Number.isNaN(g) ? 0 : g) + 2);
    const f = heading(up, (this.yaw * 180) / Math.PI);
    let p = add(add(base, f, -Math.cos(this.tilt) * this.dist), up, Math.sin(this.tilt) * this.dist);
    const h = this.game.ground(...p);
    if (!Number.isNaN(h) && len(p) < R + h + 2.5) p = scale(norm(p), R + h + 2.5);
    this.rig.free(p, base, norm(add(scale(up, Math.cos(this.tilt)), f, Math.sin(this.tilt))), 50);
    this.preview();
    return base;
  }

  private preview() {
    const t = this.city.town, tool = this.tool, c = this.cursor;
    if (!t) return;
    this.ghost.visible = tool.kind === 'place' && !!c;
    if (tool.kind === 'place' && c) {
      const s = this.spot(tool.b, c, this.free), m = this.city.matrix(s, new Matrix4());
      this.ghost.matrixAutoUpdate = false;
      this.ghost.matrix.copy(m);
      this.ghostMat.color.set(s.ok ? 0x59b8ff : 0xff4a30);
    }
    if (tool.kind === 'road' && this.clicks.length && ++this.dirtyRoad % 4 === 0) {
      const s = c ? this.stick(c) : null, pts = s && !s.loop ? [...this.clicks, s.p] : this.clicks;
      const r = layRoad(this.game, t, tool.road, pts, !!s?.loop);
      if (this.ghostRoad) { this.city.group.remove(this.ghostRoad); this.ghostRoad.geometry.dispose(); this.ghostRoad = null; }
      if (r) {
        r.p.forEach((q) => (q[2] += 0.5));
        this.ghostRoad = new Mesh(this.city.preview(r), new MeshBasicMaterial({ color: 0x59b8ff, transparent: true, opacity: 0.6, depthTest: false, depthWrite: false, fog: false }));
        this.ghostRoad.renderOrder = 70;
        this.city.group.add(this.ghostRoad);
      }
    }
  }
}
