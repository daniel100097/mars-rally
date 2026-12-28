import { PCFShadowMap, PerspectiveCamera, Scene, WebGLRenderer } from 'three';
import { Sound } from './audio';
import { Builder } from './builder';
import { Rig, VIEWS, type Globe } from './camera';
import { CarModel, LIVERIES, type Livery } from './car-model';
import { adopt, applyEdit, City, nearestRoad, savedTowns, saveTown, stats, unpack, valid, validEdit, type Edit, type Road, type Town } from './city';
import { CourseView } from './course-view';
import { Devils, Dust, Tracks } from './effects';
import { Ghost } from './ghost';
import { Input } from './input';
import { add, arc, clamp, cross, dirOf, dot, eastNorth, latLonOf, len, lerp, mix, norm, R, reject, scale, smooth, sub, type Vec } from './math';
import { MiniMap } from './minimap';
import { Moons } from './moons';
import * as net from './net';
import { loadPlaces, placeAt, search, showAt, SITES } from './places';
import { Planet, type Quality } from './planet';
import { Post } from './post';
import { found, ROBOTS, Robots } from './robots';
import { Rocks } from './rocks';
import { css, liveryOf, Room, type Message } from './room';
import { Sky } from './sky';
import init, { Game } from './wasm/core';

type Mode = 'free' | 'circuit' | 'sprint' | 'trek' | 'build';
type Screen = 'boot' | 'globe' | 'landing' | 'drive' | 'pause' | 'finish' | 'build';
/** A drive that starts from a town rather than from the planet. */
interface Ride { at: Vec; dir: Vec; line?: Float64Array; closed?: boolean; key?: string }
/** Everything needed to set out: where to, over which course, through which town. In a room everybody gets the same one. */
interface Stage {
  id: number; mode: Mode; name: string; lat: number; lon: number; hour: number; at: Vec; dir: Vec;
  /** The course as lat, lon, height triples, or null to roam. */
  line: number[] | null; closed: boolean; laps: number; rivals: number; skill: number; key: string;
  town: Town | null;
  /** Sets out from the town rather than from the planet. */
  ride: boolean;
  /** When the race clock stood at zero, on the room's clock. */
  zero: number | null;
}
interface Preset extends Quality { scale: number; samples: number; bloom: boolean; rocks: number; pebbles: number; shadowHalf: number }

const PRESETS: Record<string, Preset> = {
  low: { detail: 1.15, maxLevel: 17, keep: 700, shadow: 1024, shadowHalf: 45, ground: true, aniso: 1, scale: 0.75, samples: 0, bloom: false, rocks: 0.45, pebbles: 0 },
  medium: { detail: 1.6, maxLevel: 17, keep: 1100, shadow: 2048, shadowHalf: 65, ground: true, aniso: 4, scale: 1, samples: 4, bloom: true, rocks: 0.8, pebbles: 0.6 },
  high: { detail: 2.1, maxLevel: 17, keep: 1700, shadow: 4096, shadowHalf: 90, ground: true, aniso: 8, scale: 1.5, samples: 4, bloom: true, rocks: 1.15, pebbles: 1 },
};
const CAR = 54, RACE = 9;
const LAPS_TEXT: Record<Mode, string> = {
  free: 'Go anywhere. The ground keeps streaming in as you drive, all the way round the planet.',
  circuit: 'Laps of a loop planned over the gentlest ground nearby.',
  sprint: 'Five kilometres, point to point, over open country.',
  trek: 'A long haul between two places, planned around cliffs and craters.',
  build: 'Lay roads, raise domes and towers, then drive and race through your own town.',
};

const validStage = (s: Stage) => {
  const num = (...n: unknown[]) => n.every((x) => typeof x === 'number' && Number.isFinite(x)), vec = (v: Vec) => Array.isArray(v) && v.length === 3 && num(...v);
  return !!s && s.mode in LAPS_TEXT && typeof s.name === 'string' && typeof s.key === 'string' && num(s.id, s.lat, s.lon, s.hour, s.laps, s.rivals, s.skill) && vec(s.at) && vec(s.dir)
    && s.laps >= 1 && s.laps <= 9 && s.rivals >= 0 && s.rivals <= 5 && (s.zero === null || num(s.zero)) && (s.town === null || valid(s.town))
    && (s.line === null || (Array.isArray(s.line) && s.line.length >= 90 && s.line.length < 3e5 && s.line.length % 3 === 0 && s.line.every((x) => num(x))));
};

// for tests on machines without a graphics card: simulate every frame, draw only some
let every = 1;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
every = Math.max(1, Number(params.get('every')) || 1);
const time = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toFixed(2).padStart(5, '0')}`;
const pair = (k: string): [number, number] | null => {
  const v = params.get(k)?.split(',').map(Number);
  return v?.length === 2 && v.every(Number.isFinite) && Math.abs(v[0]) <= 90 ? [v[0], v[1]] : null;
};
const saved = {
  get: (k: string) => { try { return localStorage.getItem(`mars-rally:${k}`); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(`mars-rally:${k}`, v); } catch { /* private window */ } },
};

/** The championship: five famous places, points for each, the total decides. */
const CUP = [0, 4, 3, 7, 1].map((i) => SITES[i]);
const POINTS = [10, 7, 5, 3, 2, 1];
interface Cup { round: number; points: number[] }

/** Values per car in what goes over the wire: its number, then its report. */
const SAID = 30;

interface Landing { t: number; from: Vec; alt: number; ready: boolean; blend: number; start: Vec; nose: Vec; cancel: boolean; waited: number }

class App {
  screen: Screen = 'boot';
  mode: Mode = 'free';
  spot = { lat: SITES[0].lat, lon: SITES[0].lon, name: SITES[0].name };
  goal: { lat: number; lon: number } | null = null;
  private renderer!: WebGLRenderer;
  private scene = new Scene();
  private camera = new PerspectiveCamera(60, 1, 0.12, 4e7);
  private rig = new Rig(this.camera);
  private game!: Game;
  private planet!: Planet;
  private rocks!: Rocks;
  private sky!: Sky;
  private post!: Post;
  private dust!: Dust;
  private tracks = new Tracks();
  private devils!: Devils;
  private course = new CourseView();
  private city!: City;
  private builder!: Builder;
  private moons!: Moons;
  private robots!: Robots;
  private ghost = new Ghost();
  private cup: Cup | null = null;
  private jump = { from: null as Vec | null, best: Number(saved.get('jump') ?? 0) };
  private hour = 15.3;
  private home: 'globe' | 'build' = 'globe';
  private tab = 'places';
  private zoom = 0;
  private paved = false;
  private airTime = 0;
  private input = new Input(saved.get('keys'), (v) => saved.set('keys', v));
  private sound = new Sound();
  private map = new MiniMap($<HTMLCanvasElement>('map'));
  private room!: Room;
  /** The outing the room is on, or our own when playing alone. */
  private stage: Stage | null = null;
  /** The outing we are on ourselves, 0 on the planet, and whether we have arrived. */
  private here = 0;
  private placed = false;
  /** Whether our own car is out: not while building or on the planet. */
  private mine = false;
  private rivals = 0;
  /** Other people's cars come after the opponents, in this order. */
  private mates: number[] = [];
  private seen = new Map<number, { pos: Vec; vel: Vec; q: number[]; look: boolean }>();
  private tags = new Map<number, HTMLElement>();
  private spoke = 0;
  /** When the cars last moved, on the room's clock. */
  private moved = 0;
  private looked = 0;
  private waiting = 0;
  private ran: boolean | null = null;
  /** Our own car first, then the opponents, then other people. */
  private cars: CarModel[] = [];
  private preset!: Preset;
  private globe: Globe = { lat: -8, lon: -78, dist: 7.6e6 };
  private globeTo: Globe = { ...this.globe };
  private sunDir: Vec = [1, 0, 0];
  private lights = false;
  private dragging = false;
  private last = 0;
  private now = 0;
  private frameMs = 16;
  private res = 1;
  private sinceRes = 0;
  private land: Landing | null = null;
  private line: Float64Array | null = null;
  private laps = 1;
  private beeped = 9;
  private noteUntil = 0;
  private msgUntil = 0;
  private hudAt = 0;
  private wheelsDown = 4;
  private raceKey = '';
  private frames = 0;
  private side = 0;
  private rise = 0;

  async boot() {
    const step = (p: number, t: string) => { $('boot-bar').style.width = `${p * 100}%`; $('boot-text').textContent = t; };
    step(0.1, 'Loading the planet');
    const canvas = $<HTMLCanvasElement>('view');
    // a reversed float depth buffer holds a windscreen and a mountain 300 km away at once
    const probe = document.createElement('canvas').getContext('webgl2');
    if (!probe) throw new Error('This browser has no WebGL 2, which the game needs.');
    const reversed = !!probe.getExtension('EXT_clip_control');
    probe.getExtension('WEBGL_lose_context')?.loseContext();
    this.renderer = new WebGLRenderer({ canvas, antialias: false, reversedDepthBuffer: reversed, logarithmicDepthBuffer: !reversed, powerPreference: 'high-performance', stencil: false });
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = PCFShadowMap;
    this.renderer.info.autoReset = false;
    const q = params.get('q') ?? saved.get('quality') ?? (matchMedia('(pointer: coarse)').matches ? 'low' : 'medium');
    this.preset = PRESETS[q] ?? PRESETS.medium;
    $<HTMLSelectElement>('quality').value = q in PRESETS ? q : 'medium';

    await init();
    this.game = new Game();
    this.planet = new Planet(this.game, this.preset);
    step(0.35, 'Loading ground and rocks');
    this.rocks = new Rocks(this.game, this.planet.air);
    await Promise.all([this.planet.init(this.renderer), this.rocks.init(), loadPlaces()]);
    step(0.8, 'Almost there');
    this.sky = new Sky(this.planet.air, reversed);
    this.dust = new Dust(this.planet.air);
    this.post = new Post(this.renderer, this.preset.samples, this.preset.bloom);
    this.scene.fog = this.sky.fog;
    this.city = new City(this.game, this.planet);
    this.moons = new Moons(this.planet.air);
    this.scene.add(...this.moons.list.map((m) => m.mesh), this.city.group);
    this.city.onBlast = (p, k) => {
      this.dust.blast(p, k);
      const d = len(sub(p, this.rig.pos));
      this.rig.shake = Math.max(this.rig.shake, k * 0.55 * smooth(600, 40, d));
      this.sound.rumble(k * smooth(1600, 60, d));
    };
    this.devils = new Devils(this.planet.air);
    this.scene.add(this.devils.group);
    this.robots = new Robots(this.game);
    this.scene.add(this.robots.group, this.ghost.root);
    this.robots.onFound = (r, first) => { this.note(`${r.name}. ${r.fact}${first ? `. Found ${found.size} of ${ROBOTS.length}` : ''}`, 6); this.sound.chime(); };
    this.robots.locate().then(() => { if (this.tab === 'robots') this.sites(); });
    this.scene.add(this.planet.group, this.rocks.group, this.sky.mesh, this.sky.sun, this.sky.sun.target, this.sky.fill, this.dust.mesh, this.tracks.group, this.course.group);
    this.applyPreset();
    this.builder = new Builder(this.city, this.game, this.rig, canvas, this.renderer);
    this.meet();
    this.bind();
    window.addEventListener('resize', () => this.resize());
    step(1, 'Ready');

    const a = pair('a'), b = pair('b'), at = pair('at');
    if (a && b) {
      this.pick(a[0], a[1], params.get('trip') === 'juventae' ? 'Juventae Chasma' : undefined);
      this.goal = { lat: b[0], lon: b[1] };
      this.setMode('trek');
    } else {
      if (at) this.pick(at[0], at[1]);
      else this.pick(SITES[0].lat, SITES[0].lon, SITES[0].name);
      const m = params.get('mode') as Mode;
      this.setMode(m in LAPS_TEXT ? m : 'circuit');
    }
    const shared = location.hash.startsWith('#town=') ? await unpack(location.hash.slice(6)) : null;
    if (shared) {
      saveTown(shared);
      history.replaceState(null, '', location.pathname + location.search);
      this.tab = 'towns';
      this.pick(shared.lat, shared.lon, shared.name);
      this.setMode('build');
      this.fly(shared.lat, shared.lon, 3e4);
    }
    this.sites();
    this.show('globe');
    this.last = performance.now();
    requestAnimationFrame((t) => this.tick(t));
    if (params.has('room')) this.room.join(params.get('room')!);
    else if (params.has('go')) this.start();
  }

  private show(s: Screen) {
    this.screen = s;
    document.body.dataset.screen = s;
    this.input.active = s === 'drive';
    if (s !== 'drive') this.input.clear();
    $('hud').setAttribute('aria-hidden', String(s !== 'drive'));
  }

  // ---- settings ----
  private applyPreset() {
    const p = this.preset;
    this.planet.setQuality(p);
    this.rocks.quality = p.rocks;
    this.rocks.pebbles = p.pebbles;
    this.sky.setShadow(p.shadow, p.shadowHalf);
    this.planet.air.uShadowFar.value = p.shadow ? p.shadowHalf : 0;
    this.res = 1;
    this.resize();
  }
  private resize() {
    const w = innerWidth, h = innerHeight, k = Math.min(devicePixelRatio, this.preset.scale) * this.res;
    this.renderer.setPixelRatio(k);
    this.renderer.setSize(w, h, false);
    this.post.resize(Math.max(2, Math.floor(w * k)), Math.max(2, Math.floor(h * k)), this.preset.samples, this.preset.bloom);
  }

  // ---- choosing a place ----
  pick(lat: number, lon: number, name?: string) {
    this.spot = { lat, lon, name: name ?? placeAt(dirOf(lat, lon)) };
    this.describe();
    this.mark();
  }
  /** Lights up the list entry for the chosen spot. */
  private mark() {
    const at = `${this.spot.lat},${this.spot.lon}`;
    document.querySelectorAll<HTMLButtonElement>('#sites button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.at === at)));
  }
  private townNear(dir: Vec, reach = 6000): Town | null {
    return savedTowns().map((t) => ({ t, d: arc(dir, dirOf(t.lat, t.lon)) })).filter((x) => x.d < reach).sort((a, b) => a.d - b.d)[0]?.t ?? null;
  }
  /** Fills the list under the tabs. */
  private sites() {
    document.querySelectorAll<HTMLButtonElement>('#tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === this.tab)));
    const entry = (name: string, note: string, lat: number, lon: number, dist: number, f?: () => void) => {
      const b = document.createElement('button');
      b.innerHTML = '<b></b><small></small>';
      b.children[0].textContent = name;
      b.children[1].textContent = note;
      b.dataset.at = `${lat},${lon}`;
      b.onclick = () => { this.goal = null; this.pick(lat, lon, name); this.fly(lat, lon, dist); f?.(); };
      return b;
    };
    const towns = savedTowns();
    const list: HTMLElement[] = this.tab === 'towns'
      ? towns.map((t) => entry(t.name, `${stats(t).people.toLocaleString('en')} people, ${stats(t).road.toFixed(1)} km of road`, t.lat, t.lon, 4e4, () => this.setMode('build')))
      : this.tab === 'robots' ? ROBOTS.map((r) => entry(`${found.has(r.id) ? '✓ ' : ''}${r.name}`, r.note, r.lat, r.lon, 6e4, () => this.setMode('free')))
      : SITES.map((x) => entry(x.name, x.note, x.lat, x.lon, 2.2e5));
    if (!list.length) {
      const p = document.createElement('p');
      p.className = 'hint none';
      p.textContent = 'No towns yet. Click a spot on the planet, choose Build, and lay your first road.';
      list.push(p);
    }
    $('sites').replaceChildren(...list);
    const pins = [{ cls: 'spot', name: '', dir: null }, { cls: 'goal', name: 'End', dir: null }, ...towns.map((t) => ({ cls: 'town', name: t.name, dir: dirOf(t.lat, t.lon) }))];
    this.pins = pins.map((x) => {
      const el = document.createElement('div'), s = document.createElement('span');
      el.className = x.cls;
      s.textContent = x.name;
      el.append(s);
      return { el, dir: x.dir };
    });
    $('pins').replaceChildren(...this.pins.map((x) => x.el));
    this.mark();
  }
  private pins: { el: HTMLElement; dir: Vec | null }[] = [];
  private placePins() {
    const cam = this.rig.pos, v = this.camera.position.clone();
    this.pins.forEach((p, i) => {
      const d = i === 0 ? dirOf(this.spot.lat, this.spot.lon) : i === 1 ? (this.goal && this.mode === 'trek' ? dirOf(this.goal.lat, this.goal.lon) : null) : p.dir;
      let ok = !!d;
      if (d) {
        const h = this.game.ground(...d), q = sub(scale(d, R + (h || 0)), cam);
        v.set(...q).project(this.camera);
        ok = dot(q, d) < 0 && Math.abs(v.x) < 1.05 && Math.abs(v.y) < 1.05 && !(i > 1 && this.globe.dist > 6e6);
        if (ok) p.el.style.transform = `translate(${(v.x * 0.5 + 0.5) * innerWidth}px, ${(0.5 - v.y * 0.5) * innerHeight}px)`;
      }
      p.el.hidden = !ok;
    });
  }
  private describe() {
    const { lat, lon, name } = this.spot;
    $('place').textContent = name;
    const h = this.game.ground(...dirOf(lat, lon));
    $('place-at').textContent = `${showAt(lat, lon)}${Number.isNaN(h) ? '' : ` · ${Math.round(h).toLocaleString('en')} m`}`;
    const go = $<HTMLButtonElement>('go');
    if (this.mode === 'trek') {
      const km = this.goal ? arc(dirOf(lat, lon), dirOf(this.goal.lat, this.goal.lon)) / 1000 : 0;
      const far = km > 400, near = !!this.goal && km < 1.5;
      $('mode-text').textContent = !this.goal ? 'Now click where the trek should end.' : far ? `${Math.round(km)} km is too far to plan in one go. Pick an end within 400 km.` : near ? 'The end is too close. Pick one further off.' : `To ${showAt(this.goal.lat, this.goal.lon)}, ${km.toFixed(km < 20 ? 1 : 0)} km as the crow flies. Click the planet to move the end.`;
      go.disabled = !this.goal || far || near;
    } else {
      $('mode-text').textContent = LAPS_TEXT[this.mode];
      go.disabled = false;
    }
    const town = this.townNear(dirOf(lat, lon));
    $('cup').hidden = this.room.on;
    if (this.room.on && !this.room.leads) {
      const out = this.stage && this.room.mates.some((m) => m.stage === this.stage!.id);
      go.disabled = !out;
      go.textContent = out ? 'Join the others' : `Waiting for ${this.room.leader.name} to pick a place`;
      return;
    }
    go.textContent = this.mode === 'free' ? 'Drive here' : this.mode === 'build' ? (town ? `Open ${town.name}` : 'Build here') : 'Race here';
  }
  setMode(m: Mode) {
    this.mode = m;
    document.querySelectorAll<HTMLButtonElement>('#modes button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.mode === m)));
    document.querySelectorAll<HTMLElement>('#options label').forEach((l) => (l.hidden = !!l.dataset.for && !l.dataset.for.split(' ').includes(m)));
    this.describe();
  }
  private fly(lat: number, lon: number, dist?: number) {
    this.globeTo = { lat: clamp(lat, -89.5, 89.5), lon, dist: dist ?? Math.min(this.globeTo.dist, 9e5) };
    this.globeTo.lon = this.globe.lon + ((((lon - this.globe.lon + 180) % 360) + 360) % 360) - 180;
  }

  private alt = false;
  private bind() {
    for (const k of ['keydown', 'keyup'] as const) window.addEventListener(k, (e) => (this.alt = e.altKey));
    const canvas = $<HTMLCanvasElement>('view');
    document.querySelectorAll<HTMLButtonElement>('#tabs button').forEach((b) => (b.onclick = () => { this.tab = b.dataset.tab!; this.sites(); }));
    document.querySelectorAll<HTMLButtonElement>('#modes button').forEach((b) => (b.onclick = () => this.setMode(b.dataset.mode as Mode)));
    $('go').onclick = () => this.start();
    $<HTMLSelectElement>('quality').onchange = (e) => {
      const v = (e.target as HTMLSelectElement).value;
      this.preset = PRESETS[v];
      saved.set('quality', v);
      this.applyPreset();
    };
    const box = $<HTMLInputElement>('search'), list = $('results');
    let hits: ReturnType<typeof search> = [], sel = 0;
    const choose = (i: number) => {
      const p = hits[i];
      if (!p) return;
      this.goal = null;
      this.pick(p.lat, p.lon, p.name + (p.type === 'Crater' ? ' Crater' : ''));
      this.fly(p.lat, p.lon, clamp(p.km * 2200, 6e4, 3e6));
      list.hidden = true;
      box.value = '';
      box.blur();
    };
    const paint = () => {
      list.replaceChildren(...hits.map((p, i) => {
        const li = document.createElement('li'), s = document.createElement('small');
        li.role = 'option';
        li.ariaSelected = String(i === sel);
        li.append(p.name, s);
        s.textContent = `${p.type}${p.km ? `, ${Math.round(p.km).toLocaleString('en')} km` : ''}`;
        li.onmousedown = (e) => { e.preventDefault(); choose(i); };
        return li;
      }));
      list.hidden = !hits.length;
    };
    box.oninput = () => { hits = search(box.value); sel = 0; paint(); };
    box.onblur = () => (list.hidden = true);
    box.onkeydown = (e) => {
      if (e.key === 'Enter') choose(sel);
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { sel = (sel + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % Math.max(1, hits.length); paint(); e.preventDefault(); }
      else if (e.key === 'Escape') box.blur();
    };

    // pointer: turn the planet, or look around the car
    const pts = new Map<number, [number, number]>();
    let moved = 0, pinch = 0;
    canvas.onpointerdown = (e) => {
      canvas.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, [e.clientX, e.clientY]);
      if (pts.size === 1) moved = 0;
      this.dragging = true;
      canvas.classList.add('drag');
      (document.activeElement as HTMLElement)?.blur?.();
      this.sound.start();
    };
    canvas.onpointermove = (e) => {
      const p = pts.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p[0], dy = e.clientY - p[1];
      pts.set(e.pointerId, [e.clientX, e.clientY]);
      moved += Math.abs(dx) + Math.abs(dy);
      if (this.screen === 'globe') {
        if (pts.size === 2) {
          const [a, b] = [...pts.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
          if (pinch) this.globeTo.dist = clamp(this.globeTo.dist * (pinch / d), 2500, 1.6e7);
          pinch = d;
          moved = 99;
          return;
        }
        const k = (this.globe.dist * 0.828) / innerHeight / R * (180 / Math.PI), c = Math.max(0.15, Math.cos((this.globe.lat * Math.PI) / 180));
        this.globeTo.lon -= Math.min(k, 0.25) * dx / c;
        this.globeTo.lat = clamp(this.globeTo.lat + Math.min(k, 0.25) * dy, -89.5, 89.5);
        this.globe.lon = mix(this.globe.lon, this.globeTo.lon, 0.7);
        this.globe.lat = mix(this.globe.lat, this.globeTo.lat, 0.7);
      } else if (this.screen === 'drive') {
        this.rig.yaw += dx * 0.006;
        this.rig.pitch = clamp(this.rig.pitch + dy * 0.004, -0.3, 1.2);
      }
    };
    const up = (e: PointerEvent) => {
      const had = pts.delete(e.pointerId);
      pinch = 0;
      if (pts.size) return;
      this.dragging = false;
      canvas.classList.remove('drag');
      if (had && this.screen === 'globe' && moved < 6 && e.type === 'pointerup') {
        const hit = this.rig.pick((e.clientX / innerWidth) * 2 - 1, 1 - (e.clientY / innerHeight) * 2, this.game);
        if (!hit) return;
        if (this.mode === 'trek' && this.spot && !(this.goal && e.shiftKey)) { this.goal = hit; this.describe(); } else this.pick(hit.lat, hit.lon);
      }
    };
    canvas.onpointerup = canvas.onpointercancel = up;
    canvas.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (this.screen === 'globe') this.globeTo.dist = clamp(this.globeTo.dist * Math.exp(e.deltaY * (e.ctrlKey ? 0.01 : 0.0013)), 2500, 1.6e7);
    }, { passive: false });

    const dlg = (id: string) => () => ($(id) as HTMLDialogElement).showModal();
    $('about').onclick = dlg('d-about');
    $('keys').onclick = $('p-keys').onclick = dlg('d-keys');
    $('land-cancel').onclick = () => { if (this.land) this.land.cancel = true; this.toGlobe(); };
    $('h-pause').onclick = () => this.pause();
    $('p-resume').onclick = () => this.show('drive');
    $('p-restart').onclick = $('f-again').onclick = () => { if (this.room.on && this.line) this.again(); else this.restart(); };
    $('p-quit').onclick = $('f-quit').onclick = () => { this.cup = null; if (this.home === 'build') this.toBuild(); else this.toGlobe(); };
    $('f-next').onclick = () => { const over = this.cup && this.cup.round >= CUP.length; this.home = 'globe'; this.leave(); if (over) this.startCup(); else this.cupRound(); };
    $('cup').onclick = () => { this.sound.start(); this.startCup(); };
    $('b-quit').onclick = () => { this.builder.close(); this.toGlobe(); };
    $<HTMLSelectElement>('b-hour').onchange = (e) => { this.turnSun(this.builder.at, Number((e.target as HTMLSelectElement).value)); };
    this.builder.note = (t, secs) => this.note(t, secs);
    this.builder.onDrive = (at, dir) => this.start({ at, dir });
    this.builder.onRace = (r) => { if (this.room.on && !this.room.leads) this.note(`Only ${this.room.leader.name} can start a race`, 3); else this.raceRoad(r); };
    this.input.on = (a) => {
      if (a === 'pause') this.pause();
      else if (a === 'camera') { this.rig.view = (this.rig.view + 1) % VIEWS.length; this.rig.snap(); this.note(`${VIEWS[this.rig.view]} view`); }
      else if (a === 'reset') { this.game.recover(); this.tracks.clear(); this.rig.snap(); }
      else if (a === 'lights') { this.lights = !this.lights; this.note(this.lights ? 'Headlights on' : 'Headlights off'); }
      else if (a === 'map') { this.map.big = !this.map.big; $('map').classList.toggle('big', this.map.big); }
      else if (a === 'guide') { this.course.guide = !this.course.guide; this.note(this.course.guide ? 'Guide line on' : 'Guide line off'); }
      else if (a === 'mute') this.note(this.sound.toggle() ? 'Sound off' : 'Sound on');
      else if (a === 'photo') document.body.classList.toggle('bare');
      else if (a === 'time') this.nextHour();
    };
    this.bindTouch();
  }

  private bindTouch() {
    const t = this.input.touch, stick = $('t-stick'), knob = stick.firstElementChild as HTMLElement;
    const move = (e: PointerEvent) => {
      const r = stick.getBoundingClientRect(), x = clamp((e.clientX - r.left - r.width / 2) / (r.width / 2 - 20), -1, 1);
      t.steer = x;
      knob.style.transform = `translateX(${x * 41}px)`;
    };
    stick.onpointerdown = (e) => { t.used = true; stick.setPointerCapture(e.pointerId); move(e); };
    stick.onpointermove = (e) => e.buttons && move(e);
    stick.onpointerup = stick.onpointercancel = () => { t.steer = 0; knob.style.transform = ''; };
    const hold = (id: string, set: (on: boolean) => void) => {
      const b = $(id);
      b.onpointerdown = (e) => { t.used = true; b.setPointerCapture(e.pointerId); set(true); this.sound.start(); };
      b.onpointerup = b.onpointercancel = () => set(false);
      b.oncontextmenu = (e) => e.preventDefault();
    };
    hold('t-go', (v) => (t.throttle = v ? 1 : 0));
    hold('t-brake', (v) => (t.brake = v ? 1 : 0));
    hold('t-boost', (v) => (t.boost = v));
    hold('t-hand', (v) => (t.handbrake = v));
  }

  private note(s: string, secs = 1.6) {
    for (const id of ['h-note', 'b-note']) {
      $(id).textContent = s;
      $(id).classList.add('on');
    }
    this.noteUntil = this.now + secs;
  }
  private msg(s: string, secs: number) {
    $('h-msg').textContent = s;
    $('h-msg').classList.add('on');
    this.msgUntil = this.now + secs;
  }
  private pause() {
    if (this.screen === 'drive') {
      $('p-title').textContent = this.room.on ? 'Menu' : 'Paused';
      $('p-restart').textContent = this.room.on && this.line ? 'Restart for everyone' : 'Restart';
      $('p-restart').hidden = this.room.on && !!this.line && !this.room.leads;
      $('p-quit').textContent = $('f-quit').textContent = this.home === 'build' ? 'Back to the town' : 'Back to the planet';
      this.show('pause');
    } else if (this.screen === 'pause') this.show('drive');
    else if (this.screen === 'build') this.builder.cancel();
  }

  // ---- getting under way ----
  /** Puts the sun where it stands at a local solar hour. `keep`: the ground stays in view while its light is redone. */
  private setHour(at: Vec, hour: number, keep = false) {
    const [, lon] = latLonOf(at);
    this.hour = hour;
    this.sunDir = dirOf(9, lon - (hour - 12) * 15);
    this.planet.setSun(this.sunDir, keep);
  }
  private turnSun(at: Vec, hour: number) {
    this.setHour(at, hour, true);
    this.moons.arrange(at, this.sunDir);
  }
  private nextHour() {
    const all = [...$<HTMLSelectElement>('hour').options], i = all.findIndex((o) => Math.abs(Number(o.value) - this.hour) < 0.01), o = all[(i + 1) % all.length];
    this.turnSun(norm(this.rig.pos), Number(o.value));
    this.note(o.text);
  }

  /** A road of your own as a race course. */
  private raceRoad(r: Road) {
    const line = new Float64Array(r.p.filter((_, i) => i % 2 === 0).flat()), a = dirOf(r.p[0][0], r.p[0][1]), b = dirOf(r.p[2][0], r.p[2][1]);
    this.start({ at: a, dir: norm(sub(b, a)), line, closed: r.loop, key: `road:${r.p[0].join()}:${r.p.length}` });
  }

  private toBuild() {
    this.course.clear();
    this.tracks.clear();
    this.park(this.builder.at, eastNorth(this.builder.at)[0]);
    this.land = null;
    this.home = 'globe';
    $<HTMLSelectElement>('b-hour').value = String(this.hour);
    this.show('build');
    this.builder.open(this.city.town!, this.builder.at);
  }

  private async plan(status: (t: string, p: number) => void): Promise<{ line: Float64Array; closed: boolean } | null> {
    const { lat, lon } = this.spot, seed = Number($<HTMLSelectElement>('seed').value);
    if (this.mode === 'free' || this.mode === 'build') return null;
    if (this.mode === 'circuit') return { line: await this.planet.course(0, [lat, lon], 640, seed), closed: true };
    if (this.mode === 'sprint') return { line: await this.planet.course(1, [lat, lon], 5200, seed), closed: false };
    // a trek is found coarsely first, then each stretch again on finer ground
    const a = dirOf(lat, lon), b = dirOf(this.goal!.lat, this.goal!.lon), d = arc(a, b);
    const rough = await this.planet.course(2, [lat, lon, this.goal!.lat, this.goal!.lon], Math.max(3000, d * 0.4), 1);
    if (rough.length < 6) return { line: rough, closed: false };
    const way: [number, number][] = [];
    let run = 0, prev = dirOf(rough[0], rough[1]);
    for (let i = 0; i < rough.length; i += 3) {
      const p = dirOf(rough[i], rough[i + 1]);
      run += arc(prev, p);
      prev = p;
      if (i === 0 || i + 3 >= rough.length || run > 7000) { way.push([rough[i], rough[i + 1]]); run = 0; }
    }
    const legs = way.length - 1;
    let done = 0;
    const parts = await Promise.all(Array.from({ length: legs }, (_, i) => this.planet.course(2, [...way[i], ...way[i + 1]], 1600, 1).then((l) => {
      status(`Planning the route, ${++done} of ${legs}`, done / legs);
      return l;
    })));
    const pts: number[] = [];
    parts.forEach((l, i) => {
      if (l.length < 6) pts.push(...way[i], ...way[i + 1]);
      else for (let k = i ? 3 : 0; k < l.length; k += 3) pts.push(l[k], l[k + 1]);
    });
    return { line: await this.planet.smoothLine(pts), closed: false };
  }

  async start(ride?: Ride) {
    if (this.screen !== (ride ? 'build' : 'globe')) return;
    this.sound.start();
    const room = this.room;
    if (room.on && !ride && !room.leads) { if (this.stage) this.follow(this.stage); return; }
    const here = dirOf(this.spot.lat, this.spot.lon), building = !ride && this.mode === 'build';
    // beside a robot, not on top of it
    const bot = !ride && this.mode === 'free' ? ROBOTS.find((r) => arc(here, dirOf(r.lat, r.lon)) < 60) : undefined, way = bot && Robots.approach(bot);
    const at = ride?.at ?? way?.at ?? here;
    if (ride) this.builder.close();
    // a saved town nearby is there whatever you came to do
    const town = ride ? this.city.town : this.townNear(at) ?? (building ? { id: crypto.randomUUID?.() ?? String(Date.now()), name: `New ${this.spot.name.split(' ')[0]}`, lat: this.spot.lat, lon: this.spot.lon, items: [], roads: [] } : null);
    const value = (id: string) => Number($<HTMLSelectElement>(id).value);
    const s: Stage = {
      id: Date.now(), mode: this.mode, name: ride ? town!.name : this.spot.name, lat: this.spot.lat, lon: this.spot.lon, hour: ride ? this.hour : Number(params.get('hour') ?? value('hour')),
      at, dir: ride?.dir ?? way?.dir ?? eastNorth(at)[0], line: null, closed: false, laps: 1, rivals: Number(params.get('rivals') ?? value('rivals')), skill: value('skill'), key: '', town, ride: !!ride, zero: null,
    };
    const planning = !ride && !building && this.mode !== 'free', land = this.depart(s, !!ride, planning ? 'Planning a course over the terrain' : 'Loading the ground');
    const plan = ride ? (ride.line ? { line: ride.line, closed: !!ride.closed } : null) : await this.plan((t, p) => this.status(land, t, 0.05 + p * 0.35)).catch(() => null);
    if (land.cancel) return;
    if (plan && plan.line.length >= 90) {
      s.line = Array.from(plan.line, (v, i) => Number(v.toFixed(i % 3 === 2 ? 3 : 8)));
      s.closed = plan.closed;
      if (s.closed) s.laps = value('laps');
      s.key = ride?.key ? `${ride.key}:${s.laps}` : `${this.mode}:${this.spot.lat.toFixed(3)},${this.spot.lon.toFixed(3)}:${this.mode === 'trek' ? `${this.goal!.lat.toFixed(3)},${this.goal!.lon.toFixed(3)}` : $<HTMLSelectElement>('seed').value}:${s.laps}`;
    }
    // a drive out of the town is nobody else's business: the others stay where they are
    if (ride && !s.line && this.stage && room.on) this.here = s.id = this.stage.id;
    else {
      this.stage = s;
      if (room.on) room.send({ t: 'stage', stage: s });
    }
    this.arrive(s, land);
  }

  private status(land: Landing, t: string, p: number) {
    if (land.cancel) return;
    $('land-text').textContent = t;
    $('land-bar').style.width = `${p * 100}%`;
  }

  /** Off the ground and on the way to a stage. `quick`: it is close by. */
  private depart(s: Stage, quick: boolean, text: string): Landing {
    this.home = s.ride ? 'build' : 'globe';
    this.here = s.id;
    this.placed = this.mine = false;
    this.clearCars();
    const land: Landing = { t: quick ? 0.35 : 0, from: this.rig.pos, alt: len(this.rig.pos) - R, ready: false, blend: 0, start: s.at, nose: s.dir, cancel: false, waited: 0 };
    this.land = land;
    $('land-place').textContent = s.name;
    this.status(land, text, 0.05);
    this.show('landing');
    this.city.extra = this.robots.near(s.at);
    // a hop within a place keeps its light and its town
    if (!quick || s.hour !== this.hour || s.town !== this.city.town) {
      if (s.town !== this.city.town || !s.town) this.city.load(s.town);
      this.setHour(s.at, s.hour);
      this.moons.arrange(s.at, this.sunDir);
    }
    this.course.clear();
    this.tracks.clear();
    if (this.city.track.length) { this.city.track = []; this.city.sync(scale(s.at, R), 1e5); }
    return land;
  }

  /** Lays out the course, waits for the ground, and puts the cars on it. */
  private async arrive(s: Stage, land: Landing) {
    // people start one behind the other
    const building = s.mode === 'build' && !s.ride, back = this.room.on ? this.room.me : 0;
    if (s.line) {
      const line = (this.line = new Float64Array(s.line)), total = this.game.load_course(line, s.closed);
      const p = this.game.course_at((s.closed ? 0 : 60) - 14 - 4.25 * back);
      land.start = norm([p[0], p[1], p[2]]);
      land.nose = [p[3], p[4], p[5]];
      this.course.set(this.game, total, s.closed, 60);
      if (!s.ride) {
        // grade a dirt track along the course, with its jumps
        const e: number[] = [], n = line.length / 3;
        for (let i = 0; i < n + (s.closed ? 1 : 0); i++) { const k = (i % n) * 3; e.push(...dirOf(line[k], line[k + 1]), line[k + 2]); }
        this.city.track = [4, e.length + 1, 9, ...e];
        this.city.sync(scale(land.start, R), 1e5);
      }
      this.map.course(line, s.closed);
    } else {
      this.line = null;
      this.map.course(null, false);
      if (!building) land.start = norm(add(scale(s.at, R), s.dir, -7 * back));
      this.game.free_drive(...scale(land.start, R), ...land.nose);
    }
    // wait until the ground the cars will stand on is there at full detail
    const need = [0, 12, 30, 60, 110].flatMap((d) => [-1, 0, 1].map((q) => {
      const side = cross(land.nose, land.start);
      return add(add(scale(land.start, R), land.nose, d), side, q * (4 + d * 0.3));
    }));
    const t0 = performance.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, 60));
      if (land.cancel) return;
      const lv = need.map((p, i) => this.game.ground_level(...p) + (i < 9 ? 0 : 2)); // full detail near, a little less beyond
      const min = Math.min(...lv), secs = (performance.now() - t0) / 1000;
      const p = lv.reduce((a, b) => a + clamp(b, 0, 17), 0) / (17 * lv.length);
      this.status(land, `Streaming terrain, ${(net.stats.bytes / 1e6).toFixed(1)} MB so far`, 0.4 + 0.6 * p ** 3);
      if (land.t > 0.55 && (min >= 17 || (secs > 40 && min >= 11) || secs > 90)) break;
    }
    this.clearCars();
    if (building) {
      this.game.set_movers(new Float64Array(0));
      $<HTMLSelectElement>('b-hour').value = String(this.hour);
      this.builder.at = s.at;
      this.builder.dist = 190;
      this.park(s.at, s.dir);
      this.placed = land.ready = true;
      return;
    }
    if (s.line) {
      this.laps = s.laps;
      this.rivals = s.rivals;
      this.game.start_race(s.laps, s.rivals, s.skill, 7, back);
      this.raceKey = s.key;
    } else {
      this.game.free_drive(...scale(land.start, R), ...land.nose);
      if (s.mode !== 'free' && !s.ride) this.note('No drivable course here. Free roam instead', 5);
    }
    if (params.has('auto')) this.game.autopilot(true);
    this.mine = this.placed = true;
    this.waiting = 0;
    this.dress();
    if (s.line) {
      this.ghost.begin(this.raceKey, scale(land.start, R));
      this.ghost.wear(this.cars[0]);
    } else this.ghost.root.visible = false;
    this.beeped = 9;
    this.rig.snap();
    this.last0 = { p: land.start, d: land.nose };
    land.ready = true;
  }
  private last0: { p: Vec; d: Vec } = { p: [1, 0, 0], d: [0, 1, 0] };

  /** Puts our own car away while others may still drive about: somewhere harmless, out of the simulation. */
  private park(at: Vec, dir: Vec) {
    this.mine = false;
    this.line = null;
    this.clearCars();
    this.game.free_drive(...scale(at, R), ...dir);
    this.game.set_remote(0, true);
    this.dress();
  }
  private clearCars() {
    this.rivals = 0;
    this.mates = [];
    this.ran = null;
    while (this.cars.length) this.undress();
  }
  private undress() {
    const c = this.cars.pop()!;
    this.scene.remove(c.root);
    c.dispose();
  }
  /** Gives every car in the game its model. */
  private dress() {
    const room = this.room, want: Livery[] = [room.on ? liveryOf(room.me, 'You') : LIVERIES[0], ...LIVERIES.slice(1, this.rivals + 1), ...this.mates.map((id) => liveryOf(id, room.list.find((m) => m.id === id)?.name ?? ''))];
    while (this.cars.length > want.length || this.cars.some((c, i) => c.livery !== want[i])) this.undress();
    while (this.cars.length < want.length) {
      const c = new CarModel(want[this.cars.length]);
      this.cars.push(c);
      this.scene.add(c.root);
    }
  }

  // ---- playing together ----
  private meet() {
    const room = (this.room = new Room(saved.get('name') ?? `Driver ${1 + Math.floor(Math.random() * 99)}`, (n) => saved.set('name', n)));
    room.onMessage = (m) => this.told(m);
    room.onCars = (v) => this.hear(v);
    room.onChange = (came, went) => {
      const s = this.stage;
      this.builder.together = room.on;
      if (!room.on || room.leads) this.city.timetable = true;
      else this.city.timetable = false;
      // a race already under way when the room opens keeps its clock
      if (room.on && s?.line && s.zero === null && s.id === this.here && this.game.race_state()[0] === 2) s.zero = room.now() - this.game.race_state()[1] * 1000;
      for (const m of came) this.note(`${m.name} joined`, 3);
      for (const m of went) { this.note(`${m.name} left`, 3); this.seen.delete(m.id); }
      // whoever comes in is taken along to where the others are now
      if (came.length && room.leads && s && room.list.some((m) => m.stage === s.id)) {
        const c = this.mine && !s.line ? this.game.cars() : null, at = c ? this.behind({ pos: [c[0], c[1], c[2]], q: [c[3], c[4], c[5], c[6]] }, 0) : {};
        for (const m of came) room.send({ t: 'stage', to: m.id, stage: { ...s, ...at } });
      }
      this.describe();
      this.speakUp();
    };
    room.canVisit = (id) => !this.stage?.line && this.seen.has(id) && room.list.some((m) => m.id === id && m.stage === this.stage?.id && m.doing === 'drive');
    room.onVisit = (id) => {
      const s = this.stage, m = this.seen.get(id);
      if (s && m) this.follow({ ...s, ride: s.mode === 'build', ...this.behind(m, 9 - 7 * room.me) });
    };
    document.addEventListener('visibilitychange', () => this.speakUp());
    this.builder.onEdit = (e) => room.on && room.send({ t: 'edit', stage: this.here, edit: e });
    this.city.onLaunch = (pad) => room.on && room.send({ t: 'launch', pad });
  }
  /** A place to start `back` metres behind a car, facing the way it does. */
  private behind(c: { pos: Vec; q: number[] }, back: number): { at: Vec; dir: Vec } {
    const up = norm(c.pos), [x, y, z, w] = c.q;
    const dir = norm(reject([-2 * (x * z + w * y), -2 * (y * z - w * x), 2 * (x * x + y * y) - 1], up));
    return { at: norm(add(c.pos, dir, -back)), dir };
  }

  /** Drops everything and goes where the others are. */
  private follow(s: Stage) {
    const near = this.screen !== 'globe' && arc(norm(this.rig.pos), s.at) < 3000;
    if (this.land) this.land.cancel = true;
    if (this.builder.active) this.builder.close();
    this.cup = null;
    if (!this.room.leads) this.goal = null;
    if (s.ride) this.builder.at = s.at;
    this.spot = { lat: s.lat, lon: s.lon, name: s.name };
    this.setMode(s.mode);
    $<HTMLDialogElement>('d-room').close();
    this.arrive(s, this.depart(s, near, 'Loading the ground'));
  }
  /** The same race once more, for everyone. */
  private again() {
    const s = this.stage;
    if (!s || !this.room.leads) return;
    this.stage = { ...s, id: Date.now(), zero: null };
    this.room.send({ t: 'stage', stage: this.stage });
    this.follow(this.stage);
  }

  private told(m: Message) {
    const s = this.stage;
    if (m.t === 'stage') {
      const n = m.stage as Stage;
      if (!validStage(n)) return;
      if (n.town) {
        // nothing to rebuild when we have the very same town already
        const t = adopt(n.town), same = (a: Town) => JSON.stringify([a.id, a.items, a.roads]);
        n.town = s?.town && same(s.town) === same(t) ? s.town : t;
      }
      this.stage = n;
      this.follow(n);
    } else if (m.t === 'go' && s && m.stage === s.id && Number.isFinite(m.zero)) s.zero = m.zero as number;
    else if (m.t === 'edit' && s?.town && m.stage === s.id) {
      const e = m.edit as Edit | { name: string };
      if (!e || ('name' in e ? typeof e.name !== 'string' : !validEdit(e) || !(e.add.items.length + e.add.roads.length + e.cut.items.length + e.cut.roads.length))) return;
      if ('name' in e) e.name = e.name.slice(0, 40);
      if (this.city.town === s.town) this.builder.take(e);
      else if ('name' in e) s.town.name = e.name;
      else applyEdit(s.town, e);
    } else if (m.t === 'launch') this.city.lift(String(m.pad));
    else if (m.t === 'look' && Array.isArray(m.at) && m.at.length === 3 && m.at.every(Number.isFinite)) this.seen.set(m.from, { pos: m.at as Vec, vel: [0, 0, 0], q: [0, 0, 0, 1], look: true });
  }

  /** Whose machine drives the opponents and starts the race: the first person at the start who is not away. */
  private get host() {
    return this.room.list.find((m) => m.stage === this.here && m.doing === 'race' && m.ready && !m.away)?.id;
  }
  /** Cars as others saw them: sender, when, which stage, then per car its number (0 the sender's own) and its report. */
  private hear(v: Float64Array) {
    const [from, sent, stage] = v, mate = this.room.list.find((m) => m.id === from);
    if (!mate || from === this.room.me || (v.length - 3) % SAID) return;
    // to where our own cars are in time; the next frame moves them all on together
    const age = clamp((this.moved - sent) / 1000, -0.1, 0.4) || 0;
    for (let o = 3; o < v.length; o += SAID) {
      const n = v[o], c = v.subarray(o + 1, o + SAID);
      if (n === 0) {
        if (c.every(Number.isFinite)) this.seen.set(from, { pos: [c[0], c[1], c[2]], q: [c[3], c[4], c[5], c[6]], vel: [c[7], c[8], c[9]], look: false });
        if (!this.placed || stage !== this.here) continue;
        const k = this.mates.indexOf(from);
        if (this.game.heed(1 + this.rivals + (k < 0 ? this.mates.length : k), c, age) && k < 0) { this.mates.push(from); this.dress(); }
      } else if (this.placed && stage === this.here && n >= 1 && n <= this.rivals && from === this.host) this.game.heed(n, c, age);
    }
  }
  private speakUp() {
    this.room.tell({ stage: this.here, doing: !this.here ? 'globe' : this.screen === 'build' || (this.placed && !this.mine) ? 'build' : this.line && this.placed ? 'race' : 'drive', ready: this.placed && !this.land, away: document.hidden });
  }

  /** Once a frame: who is here, whose turn it is, and what the others should know. */
  private share() {
    const room = this.room, s = this.stage, racing = this.placed && this.mine && !!this.line;
    this.speakUp();
    // cars of people who went elsewhere
    for (const [k, id] of [...this.mates.entries()].reverse()) {
      const m = room.list.find((x) => x.id === id);
      if (m && m.stage === this.here && m.doing !== 'build') continue;
      this.game.leave_car(1 + this.rivals + k);
      this.mates.splice(k, 1);
      this.dress();
    }
    if (racing) {
      const run = !room.on || this.host === room.me;
      if (run !== this.ran) for (let i = 1; i <= this.rivals; i++) this.game.set_remote(i, !run);
      this.ran = run;
      if (room.on && s && s.id === this.here) {
        if (s.zero === null && !this.land) {
          this.waiting ||= this.now;
          const late = room.mates.filter((m) => !m.away && !(m.stage === s.id && m.ready)).map((m) => m.name);
          this.note(late.length ? `Waiting for ${late.join(', ')}` : 'Get ready', 0.4);
          if (run && (!late.length || this.now - this.waiting > 30)) {
            s.zero = room.now() + 4400;
            room.send({ t: 'go', stage: s.id, zero: s.zero });
          }
        }
        this.game.set_clock(s.zero === null ? -4.4 : (room.now() - s.zero) / 1000);
      }
    }
  }
  /** Tells the others where our cars are, straight after they moved. */
  private speak() {
    const room = this.room, racing = this.mine && !!this.line;
    this.moved = room.now();
    if (!room.on || room.list.length < 2) return;
    if (this.placed && !this.land && this.now - this.spoke > 0.045) {
      this.spoke = this.now;
      const out = [0, this.moved, this.here];
      if (this.mine) out.push(0, ...this.game.report(0));
      if (racing && this.host === room.me) for (let i = 1; i <= this.rivals; i++) out.push(i, ...this.game.report(i));
      if (out.length > 3) room.cars(out);
    }
    if (this.screen === 'build' && this.now - this.looked > 0.2) {
      this.looked = this.now;
      const at = this.builder.cursor ?? this.builder.at, up = norm(at);
      room.send({ t: 'look', at: scale(up, R + (this.game.ground(...up) || 0)) });
    }
  }

  /** Names over the others' heads. */
  private label(s: Float64Array, cam: Vec) {
    const show = ['drive', 'pause', 'finish', 'build'].includes(this.screen), v = this.camera.position.clone();
    for (const [id, el] of this.tags) if (!show || !this.room.mates.some((m) => m.id === id)) { el.remove(); this.tags.delete(id); }
    if (!show) return;
    for (const m of this.room.mates) {
      const k = this.mates.indexOf(m.id), o = (1 + this.rivals + k) * CAR, seen = this.seen.get(m.id);
      const at: Vec | null = m.stage !== this.here ? null : k >= 0 ? [s[o], s[o + 1], s[o + 2]] : m.doing === 'build' && seen?.look ? seen.pos : null;
      let el = this.tags.get(m.id);
      if (!el) {
        this.tags.set(m.id, (el = document.createElement('div')));
        el.append(document.createElement('b'), document.createElement('small'));
        $('tags').append(el);
      }
      const d = at ? sub(add(at, norm(at), k >= 0 ? 2.1 : 0.5), cam) : null, far = d ? len(d) : 0;
      if (d) v.set(...d).project(this.camera);
      el.hidden = !d || dot(d, this.rig.fwd) < 0 || Math.abs(v.x) > 1 || Math.abs(v.y) > 1;
      if (el.hidden) continue;
      el.style.transform = `translate(${((v.x * 0.5 + 0.5) * innerWidth).toFixed(1)}px, ${((0.5 - v.y * 0.5) * innerHeight).toFixed(1)}px)`;
      el.style.setProperty('--c', css(liveryOf(m.id, m.name).base));
      el.children[0].textContent = m.name;
      el.children[1].textContent = m.away ? 'away' : k < 0 ? 'building' : far > 60 ? (far < 1000 ? `${Math.round(far / 10) * 10} m` : `${(far / 1000).toFixed(1)} km`) : '';
    }
  }

  private restart() {
    this.tracks.clear();
    this.beeped = 9;
    this.mates = []; // they are back with their next report
    if (this.line) this.ghost.begin(this.raceKey, scale(this.last0.p, R));
    if (this.line) this.game.restart(this.laps, this.rivals, Number($<HTMLSelectElement>('skill').value), 7);
    else {
      const at = this.last0;
      this.game.free_drive(...scale(at.p, R), ...at.d);
    }
    this.dress();
    this.rig.snap();
    this.show('drive');
  }

  private toGlobe() {
    this.leave();
    this.globeTo.dist = 4e5;
  }
  /** Off the ground, to just above where the camera is. */
  private leave() {
    const [lat, lon] = latLonOf(this.rig.pos);
    this.globe = { lat: clamp(lat, -89.5, 89.5), lon, dist: Math.max(3000, len(this.rig.pos) - R + 4000) };
    this.globeTo = { ...this.globe };
    this.land = null;
    this.here = 0;
    this.placed = this.mine = false;
    this.course.clear();
    this.tracks.clear();
    this.clearCars();
    this.map.big = false;
    $('map').classList.remove('big');
    this.home = 'globe';
    this.sites();
    this.show('globe');
    this.describe();
    this.speakUp();
  }

  // ---- every frame ----
  private tick(t: number) {
    requestAnimationFrame((u) => this.tick(u));
    const raw = t - this.last;
    this.last = t;
    const dt = clamp(raw / 1000, 0.0001, 0.1);
    this.now += dt;
    this.frames++;
    this.frameMs = mix(this.frameMs, Math.min(raw, 200), 0.05);

    const driving = this.screen === 'drive' || this.screen === 'finish';
    // in a room the world goes on while one of us is in a menu or building
    const run = driving || (this.room.on && this.placed && (!this.land || this.land.ready));
    this.share();
    let s = this.game.cars();
    if (this.placed && (run || this.screen === 'landing')) {
      if (this.screen === 'drive') {
        const c = this.input.read(dt, s[10]);
        this.game.input(c.throttle, c.brake, c.steer, c.handbrake, c.boost);
        this.rig.yaw += this.input.look.x * dt * 2.5;
        this.rig.pitch = clamp(this.rig.pitch + this.input.look.y * dt * 1.5, -0.3, 1.2);
        this.cars[0].brake(c.brake > 0.05 || c.handbrake);
        this.sound.update(s[10], Math.abs(c.throttle), Math.max(s[22], s[31], s[40], s[49]), s[17], s[13] > 0, true);
      } else {
        this.game.input(0, 0, 0, false, false);
        this.sound.update(0, 0, 0, 0, false, false);
      }
      if (run) this.game.advance(dt);
      this.speak();
      s = this.game.cars();
    } else this.sound.update(0, 0, 0, 0, false, false);
    const live = this.mine && s.length >= CAR;
    const car: Vec = live ? [s[0], s[1], s[2]] : [0, 0, 0];

    // ---- camera ----
    let focus: Vec;
    if (this.screen === 'landing' || (this.land && this.land.blend < 1)) {
      const l = this.land!;
      l.t = Math.min(l.ready ? 1 : 0.93, l.t + dt / 6.5);
      const e = l.t * l.t * (3 - 2 * l.t), h = this.game.ground(...l.start), base = R + (Number.isNaN(h) ? 0 : h);
      const turn = smooth(0, 0.6, l.t), d = norm(lerp(norm(l.from), l.start, turn));
      // a hop to the far side goes over the top, not through the mountains
      const hop = arc(norm(l.from), l.start) * 0.4 * Math.sin(Math.PI * turn);
      const alt = Math.exp(mix(Math.log(Math.max(l.alt, 300)), Math.log(70), e)) + hop;
      l.waited += dt;
      const spin = l.waited * 0.05, nose = norm(reject(l.nose, l.start)), side = cross(nose, l.start);
      const off = add(scale(nose, -Math.cos(spin)), side, Math.sin(spin));
      const away = alt * 1.5 * smooth(0.25, 0.9, l.t);
      let pos = add(scale(d, base + alt), off, away);
      const g = this.game.ground(...pos);
      if (!Number.isNaN(g) && len(pos) < R + g + 25) pos = scale(norm(pos), R + g + 25);
      const north = eastNorth(d)[1];
      const upv = norm(lerp(add(north, d, 0.02), l.start, smooth(0.3, 0.8, l.t)));
      if (l.ready && l.t >= 1 && !live && this.mode === 'build') {
        l.blend = Math.min(1, l.blend + dt / 1.3);
        const k = smooth(0, 1, l.blend), f0 = norm(sub(scale(l.start, base), pos));
        this.builder.update(dt, false);
        const [p1, f1, u1] = [this.rig.pos, this.rig.fwd, this.rig.up];
        pos = lerp(pos, p1, k);
        this.rig.free(pos, add(pos, norm(lerp(f0, f1, k)), 100), norm(lerp(upv, u1, k)), 50);
        if (l.blend >= 1) {
          this.land = null;
          this.show('build');
          this.builder.open(this.city.town!, l.start);
        }
      } else if (l.ready && l.t >= 1 && live) {
        // hand over to the chase camera
        l.blend = Math.min(1, l.blend + dt / 1.3);
        const k = smooth(0, 1, l.blend);
        this.rig.drive(this.game, s, dt, false);
        const [p1, f1, u1, v1] = [this.rig.pos, this.rig.fwd, this.rig.up, this.rig.fov];
        const f0 = norm(sub(scale(l.start, base), pos));
        pos = lerp(pos, p1, k);
        this.rig.free(pos, add(pos, norm(lerp(f0, f1, k)), 100), norm(lerp(upv, u1, k)), mix(50, v1, k));
        if (l.blend >= 1) {
          this.land = null;
          this.rig.snap();
          this.show('drive');
          if (!this.line) this.note(`${this.input.name('go')} to drive, ${this.input.name('camera')} to change view, Esc for the menu`, 5);
        }
      } else this.rig.free(pos, scale(l.start, base), upv, 50);
      focus = scale(l.start, base + 2);
    } else if (this.screen === 'globe') {
      const k = 1 - Math.exp(-dt * 5);
      this.globe.lat = mix(this.globe.lat, this.globeTo.lat, k);
      this.globe.lon = mix(this.globe.lon, this.globeTo.lon, k);
      this.globe.dist = Math.exp(mix(Math.log(this.globe.dist), Math.log(this.globeTo.dist), 1 - Math.exp(-dt * 3.5)));
      this.rig.globe(this.globe, this.game);
      focus = this.rig.pos;
    } else if (this.screen === 'build') focus = this.builder.update(dt, this.alt);
    else {
      if (this.screen === 'finish') this.rig.yaw += dt * 0.32;
      this.rig.drive(this.game, s, dt, this.dragging || this.screen === 'finish');
      // ask for ground ahead of the car, not under it
      const v: Vec = [s[7], s[8], s[9]];
      focus = add(car, v, 1.1);
    }
    this.zoom = mix(this.zoom, this.screen === 'drive' && this.input.held('zoom') ? 1 : 0, 1 - Math.exp(-dt * 8));
    if (this.zoom > 0.01) this.rig.fov *= mix(1, 0.14, this.zoom);
    const globe = this.screen === 'globe';
    // keep the planet clear of the panel
    const panel = globe ? $('menu').getBoundingClientRect() : null, wide = innerWidth > 760;
    this.side = mix(this.side, panel && wide ? (panel.right + 8) / 2 : 0, 1 - Math.exp(-dt * 4));
    this.rise = mix(this.rise, panel && !wide ? (innerHeight - panel.top) / 2 : 0, 1 - Math.exp(-dt * 4));
    this.rig.apply(innerWidth, innerHeight, this.side, this.rise);
    // everything is drawn around the camera, so nothing on the planet is far from the origin
    const cam = this.rig.pos, up = norm(cam), alt = len(cam) - R;

    // over the planet the light follows the viewer; on the ground the sun keeps its place
    if (globe) {
      const [e, n] = eastNorth(up);
      this.sunDir = norm(add(add(up, e, -0.75), n, 0.35));
      this.planet.air.uSun.value.set(...this.sunDir);
    }
    this.planet.air.uTau.value = mix(0.36, 0.11, smooth(4e3, 1.2e5, alt)); // look down through clearer air
    this.planet.air.uTraced.value = globe ? 0 : 1;
    this.planet.air.uUp.value.set(...up);
    this.planet.air.uAlt.value = alt;
    this.planet.update(cam, focus, this.rig.fwd, this.screen === 'drive' ? 3.5 : 9);
    const g = this.game.ground(...cam), over = alt - (Number.isNaN(g) ? 0 : g);
    this.rocks.update(cam, this.now, over < 1500);
    if (globe) this.placePins();
    const building = this.screen === 'build' || (this.mode === 'build' && !live), base = this.preset.shadowHalf;
    // in the builder shadows reach as far as the view does
    const half = building ? base * 2 ** clamp(Math.ceil(Math.log2((this.builder.dist * 0.95) / base)), 0, 4) : base;
    if (this.preset.shadow) { this.sky.reach(half); this.planet.air.uShadowFar.value = half * (building ? 2.4 : 1); }
    this.sky.update(this.camera, cam, live ? add(car, scale(this.rig.fwd, half * 0.55)) : building ? focus : cam, alt, up, this.sunDir);
    this.renderer.shadowMap.enabled = this.preset.shadow > 0;
    this.sky.sun.castShadow = this.preset.shadow > 0 && over < (building ? 2600 : 900);

    this.moons.update(cam, dt);
    this.city.group.visible = !!this.city.town && over < 6e4;
    if (this.city.group.visible) this.city.update(cam, dt, 1 - this.sky.daylight, this.now, live ? car : null);

    this.robots.update(cam, this.screen === 'drive' ? car : null, this.now);
    if (this.city.town && live && this.frames % 10 === 0) this.paved = !!nearestRoad(this.city.town, car, 0.5);
    else if (!this.city.town) this.paved = false;

    // ---- cars ----
    const night = 1 - this.sky.daylight, lit = this.lights !== night > 0.55 ? 1 : 0;
    this.cars.forEach((m, i) => {
      if (i === 0 && !live) return void (m.root.visible = false);
      const c = s.subarray(i * CAR, (i + 1) * CAR);
      const p = sub([c[0], c[1], c[2]], cam);
      m.root.position.set(...p);
      m.root.quaternion.set(c[3], c[4], c[5], c[6]);
      const d = len(p);
      m.root.visible = d < 6000;
      m.update(c, dt, i === 0 ? lit : night);
      m.hideBody(i === 0 && this.rig.view === 2 && !this.land);
      if (run && d < 700) this.dust.wheels(i, c, dt, (i === 0 ? 1 : smooth(700, 80, d)) * (this.paved ? 0.22 : 1));
    });
    const lamp = this.planet.air.uLamp.value;
    if (live) {
      const f = this.cars[0].root, axis = (x: number, y: number, z: number) => f.localToWorld(f.position.clone().set(x, y, z)).sub(f.position);
      f.updateMatrixWorld();
      for (const [i, x] of [[0, -0.32], [1, 0.32]]) {
        const o = axis(x, 1.25, -0.2).add(f.position);
        lamp[i].set(o.x, o.y, o.z, lit * 5.5);
      }
      this.planet.air.uLampDir.value.copy(axis(0, -0.09, -1).normalize());
      if (this.screen === 'drive') {
        if (s[14] > 2.2 && this.rig.shake < 0.1) { this.sound.thud(s[14]); this.dust.burst(car, Math.min(10, s[14])); }
        if (this.wheelsDown === 0 && s[17] > 1) { this.sound.thud(4); this.dust.burst(car, 4); this.rig.shake = 0.5; }
        if (this.wheelsDown > 0 && s[17] === 0) this.jump.from = car;
        if (s[17] === 0 && s[15] > 0) this.airTime = s[15];
        if (s[17] > 1 && this.jump.from) {
          const m = len(sub(car, this.jump.from)), t = this.airTime;
          if (t > 1.1 && m > 12) {
            const best = m > this.jump.best;
            if (best) { this.jump.best = m; saved.set('jump', String(m)); }
            this.note(`${m.toFixed(0)} m jump, ${t.toFixed(1)} s in the air${best ? '. Your longest yet' : ''}`, 2.6);
          }
          this.jump.from = null;
          this.airTime = 0;
        }
        this.wheelsDown = s[17];
      }
    } else lamp[0].w = lamp[1].w = 0;
    this.dust.mesh.visible = live || this.screen === 'build';
    this.devils.update(this.game, cam, dt, over < 3000 && this.sky.daylight > 0.4 && !globe);
    this.dust.update(cam, dt);
    if (driving) this.tracks.update(this.game, s, CAR, cam);
    if (this.line && driving) { const q = this.game.race_state(); this.ghost.update(q[1], s, cam, q[0] === 2 && q[11] === 0 && this.screen === 'drive'); }
    else this.ghost.root.visible = false;
    if (this.room.on) this.ghost.root.visible = false; // enough company already
    this.tracks.group.visible = live;

    if ((live || this.city.group.visible) && this.frames % 30 === 1) this.sky.reflections(this.renderer, this.scene, up, this.sunDir, clamp(alt, -8000, 2e4));
    const r = this.game.race_state();
    this.course.update(this.game, cam, this.line && live ? this.along(r) : 0, this.now, this.screen === 'drive');
    if (this.screen === 'drive') this.hud(s, r, car);
    if (this.screen === 'finish' && this.room.on && !this.cup && this.frames % 20 === 0) this.standings(r);
    this.label(s, cam);

    if (this.now > this.noteUntil) for (const id of ['h-note', 'b-note']) $(id).classList.remove('on');

    // ---- picture ----
    this.post.exposure = mix(1.02, 3.2, smooth(0.45, 1, night)) * (globe ? 1.15 : 1);
    this.post.rush = this.screen === 'drive' ? smooth(26, 80, Math.abs(s[10])) : 0;
    if (this.frames % every) return;
    this.renderer.info.reset();
    this.post.render(this.scene, this.camera, this.now);
    this.adapt(raw);
  }

  /** The player's distance along the course from its first point. */
  private along(r: Float64Array) {
    return r[4] ? ((r[5] % r[3]) + r[3]) % r[3] : r[5] + 60;
  }

  private adapt(raw: number) {
    this.sinceRes += raw;
    if (params.has('fixed') || this.sinceRes < 2500 || this.screen !== 'drive') return;
    const old = this.res;
    if (this.frameMs > 30 && this.res <= 0.55) {
      // the smallest picture is still too much: step the whole quality down once
      const down = this.preset === PRESETS.high ? 'medium' : this.preset === PRESETS.medium ? 'low' : null;
      if (down) {
        this.preset = PRESETS[down];
        $<HTMLSelectElement>('quality').value = down;
        this.applyPreset();
        this.note(`Graphics set to ${down} to keep it smooth`, 4);
        this.sinceRes = 0;
        return;
      }
    }
    if (this.frameMs > 22) this.res = Math.max(0.5, this.res * 0.86);
    else if (this.frameMs < 12.5 && this.res < 1) this.res = Math.min(1, this.res * 1.12);
    this.sinceRes = 0;
    if (Math.abs(old - this.res) > 0.01) this.resize();
  }

  private hud(s: Float64Array, r: Float64Array, car: Vec) {
    const t = this.now;
    if (t > this.msgUntil) $('h-msg').classList.remove('on');
    const [phase, clock, laps] = r;
    if (this.line) {
      const left = Math.ceil(-clock);
      if (phase === 1 && left <= 3 && left < this.beeped) { this.msg(String(left), 0.8); this.sound.beep(false); this.beeped = left; }
      if (phase === 2 && this.beeped > 0) { this.msg('Go', 0.9); this.sound.beep(true); this.beeped = 0; }
      if (r[5 + 6] > 0) return this.finish(r);
      if (phase === 2) {
        if (r[5 + 8] > 1.2) this.note('Wrong way', 0.4);
        else if (r[5 + 7] > 45) this.note(`Off course: follow the map back, or press ${this.input.name('reset')}`, 0.4);
      }
    }
    if (s[16] > 1.2) this.note(`Press ${this.input.name('reset')} to get back on your wheels`, 0.4);
    if (t - this.hudAt < 0.066) return;
    this.hudAt = t;
    const v = Math.abs(s[10]) * 3.6;
    $('h-speed').textContent = String(Math.round(v));
    $('h-arc').style.strokeDasharray = `${clamp(v / 3, 0, 100)} 200`;
    $('h-boost').style.strokeDasharray = `${s[12] * 100} 200`;
    $('h-extra').textContent = s[15] > 0.45 ? `Air ${s[15].toFixed(1)} s` : s[10] < -0.5 ? 'Reverse' : '';
    const [lat, lon] = latLonOf(car);
    if (this.frames % 12 < 3) $('h-place').textContent = placeAt(norm(car));
    $('h-at').textContent = `${showAt(lat, lon)} · ${Math.round(len(car) - R).toLocaleString('en')} m`;
    $('h-race').hidden = !this.line;
    if (this.line) {
      const n = (r.length - 5) / RACE;
      $('h-pos').innerHTML = `${r[6]}<i>/${n}</i>`;
      $('h-clock').textContent = clock > 0 ? time(clock) : '0:00.00';
      if (r[4]) $('h-lap').innerHTML = `${clamp(r[7] + 1, 1, laps)}<i>/${laps}</i>`;
      else {
        $('h-lap-label').textContent = 'To go';
        $('h-lap').innerHTML = `${(Math.max(0, r[3] - 72 - r[5]) / 1000).toFixed(1)}<i> km</i>`;
      }
      if (r[4]) $('h-lap-label').textContent = 'Lap';
    }
    const up = norm(car), nose = this.cars[0].root, f = nose.localToWorld(nose.position.clone().set(0, 0, -1)).sub(nose.position);
    const [e, nn] = eastNorth(up), fv: Vec = [f.x, f.y, f.z];
    this.map.range = 520 + Math.abs(s[10]) * 14;
    this.map.draw(car, Math.atan2(dot(fv, e), dot(fv, nn)), this.cars.slice(1).map((m, i) => ({ pos: [s[(i + 1) * CAR], s[(i + 1) * CAR + 1], s[(i + 1) * CAR + 2]] as Vec, color: css(i < this.rivals ? m.livery.accent : m.livery.base) })));
  }

  /** The table at the end; in a room it fills up as the others come in. */
  private standings(r: Float64Array) {
    const n = (r.length - 5) / RACE;
    const rows = Array.from({ length: n }, (_, i) => ({ i, place: r[5 + i * RACE + 1], time: r[5 + i * RACE + 6], best: r[5 + i * RACE + 5], name: this.cars[i].livery.name })).sort((a, b) => a.place - b.place);
    const me = rows.find((x) => x.i === 0)!;
    const ord = ['', 'st', 'nd', 'rd'][me.place] ?? 'th';
    $('f-title').textContent = n > 1 ? (me.place === 1 ? 'You won' : `You came ${me.place}${ord}`) : 'Finished';
    $('f-table').replaceChildren(...rows.map((x) => {
      const tr = document.createElement('tr');
      if (x.i === 0) tr.className = 'me';
      for (const c of [String(x.place), x.name, x.time ? time(x.time) : 'Still racing']) tr.insertCell().textContent = c;
      return tr;
    }));
    const guest = this.room.on && !this.room.leads;
    $('f-again').hidden = guest;
    $('f-wait').hidden = !guest;
    $('f-wait').textContent = guest ? `${this.room.leader.name} chooses what comes next` : '';
    return { rows, me };
  }

  private finish(r: Float64Array) {
    const { rows, me } = this.standings(r);
    const best = Number(saved.get(this.raceKey) ?? 0);
    const record = !best || me.time < best;
    if (record) { saved.set(this.raceKey, String(me.time)); this.ghost.keep(); }
    $('f-sub').textContent = [r[4] && this.laps > 1 ? `Best lap ${time(me.best)}` : '', record ? (best ? `New record, ${(best - me.time).toFixed(2)} s faster` : 'First time on this course') : `Record ${time(best)}`].filter(Boolean).join('. ');
    $('f-again').textContent = this.room.on ? 'Race again, everyone' : 'Race again';
    $('f-next').hidden = !this.cup;
    if (this.cup) this.scoreCup(rows.map((x) => x.i));
    this.sound.chime();
    this.show('finish');
  }

  set drawEvery(n: number) { every = n; }
  // ---- the championship ----
  private startCup() {
    this.cup = { round: 0, points: Array(6).fill(0) };
    this.cupRound();
  }
  private cupRound() {
    const c = this.cup!, s = CUP[c.round];
    this.goal = null;
    this.pick(s.lat, s.lon, s.name);
    this.setMode('circuit');
    this.fly(s.lat, s.lon, 2.2e5);
    $<HTMLSelectElement>('laps').value = '2';
    $<HTMLSelectElement>('rivals').value = '5';
    this.describe();
    this.start();
  }
  private scoreCup(order: number[]) {
    const c = this.cup!;
    order.forEach((i, place) => (c.points[i] += POINTS[place] ?? 0));
    c.round++;
    const over = c.round >= CUP.length, table = c.points.map((p, i) => ({ p, i })).sort((a, b) => b.p - a.p), rank = table.findIndex((x) => x.i === 0) + 1;
    $('f-title').textContent = over ? (rank === 1 ? 'Champion of Mars' : `The cup is over. You came ${rank}${['', 'st', 'nd', 'rd'][rank] ?? 'th'}`) : $('f-title').textContent!;
    $('f-sub').textContent = over ? `${c.points[0]} points over five rounds` : `Round ${c.round} of ${CUP.length}. Next: ${CUP[c.round].name}`;
    $('f-table').replaceChildren(...table.map((x, k) => {
      const tr = document.createElement('tr');
      if (x.i === 0) tr.className = 'me';
      for (const t of [String(k + 1), LIVERIES[x.i].name, `${x.p} points`]) tr.insertCell().textContent = t;
      return tr;
    }));
    $('f-next').textContent = over ? 'New cup' : 'Next round';
    if (over) {
      const best = Number(saved.get('cup') ?? 9);
      if (rank < best) saved.set('cup', String(rank));
    }
  }

  /** For the automated drive test. */
  state() {
    const s = this.game.cars(), r = this.game.race_state(), i = this.renderer.info.render;
    return {
      screen: this.screen, room: { code: this.room.code, me: this.room.me, list: this.room.list.map((m) => ({ ...m })), mates: [...this.mates], rivals: this.rivals, here: this.here, zero: this.stage?.zero ?? null }, cars: Array.from({ length: s.length / CAR }, (_, k) => [...s.subarray(k * CAR, k * CAR + 3)]), at: this.moved, frames: this.frames, ms: this.frameMs, speed: s[10], pos: [...s.subarray(0, 3)], vel: [...s.subarray(7, 10)], wheels: s[17], air: s[15],
      alt: len([s[0], s[1], s[2]]) - R - this.game.ground(s[0], s[1], s[2]), level: this.game.ground_level(s[0], s[1], s[2]), latlon: latLonOf(s), race: [...r],
      tiles: this.game.tiles(), drawn: this.planet.drawn, pending: this.planet.pending, photos: this.planet.photosLoaded, photosWanted: this.planet.photosWanted, rocks: this.rocks.count,
      calls: i.calls, triangles: i.triangles, net: { ...net.stats }, res: this.res,
    };
  }
}

const app = new App();
app.boot().catch((e) => {
  console.error(e);
  $('boot-text').textContent = e instanceof Error ? e.message : 'The game could not start.';
});
Object.assign(window, { mars: app });
