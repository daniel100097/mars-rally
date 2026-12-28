// Playing together: the connection to a room, who is in it, one clock for everybody, and the window that shows it all.
import type { Livery } from './car-model';

/** What someone in the room is up to. `stage`: the outing they are on, 0 for none. */
export interface Status { stage: number; doing: 'globe' | 'drive' | 'race' | 'build'; ready: boolean; away: boolean }
export interface Mate extends Status { id: number; name: string }
export type Message = { t: string; from: number } & Record<string, unknown>;

// each seat in a room has its colours, the same on every screen
const PAINT: [string, number, number][] = [
  ['Orange', 0xff5a1f, 0xf6efe8], ['Blue', 0x1f7bff, 0xf6efe8], ['Yellow', 0xffc21a, 0x1c1c1e], ['Green', 0x23b26a, 0xf6efe8],
  ['Pink', 0xff4f9a, 0x1c1c1e], ['Turquoise', 0x19c7c7, 0x1c1c1e], ['Violet', 0x8a5cff, 0xf6efe8], ['White', 0xf4f1ea, 0x1c1c1e],
];
const liveries = new Map<number, Livery>();
/** The car of whoever has a seat; the same object as long as the name stays the same. */
export function liveryOf(id: number, name: string): Livery {
  let l = liveries.get(id);
  if (l?.name !== name) liveries.set(id, (l = { base: PAINT[id][1], accent: PAINT[id][2], name, number: String(id + 1).padStart(2, '0') }));
  return l;
}
export const css = (c: number) => `#${c.toString(16).padStart(6, '0')}`;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I or O: they get mistaken for digits
const clean = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
const DOING = { globe: 'on the planet', drive: 'driving', race: 'racing', build: 'building' };

export async function copy(text: string, ask: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text); // only there on https and localhost
    return true;
  } catch {
    prompt(ask, text);
    return false;
  }
}

export class Room {
  code = '';
  me = -1;
  list: Mate[] = [];
  onMessage: (m: Message) => void = () => {};
  onCars: (v: Float64Array) => void = () => {};
  /** Someone came or went, or does something else now. */
  onChange: (came: Mate[], went: Mate[]) => void = () => {};
  /** Whether a "Go to" button makes sense for someone, and what it does. */
  canVisit: (id: number) => boolean = () => false;
  onVisit: (id: number) => void = () => {};
  private ws: WebSocket | null = null;
  private skew = 0;
  private rtt = Infinity;
  private timer = 0;
  private told = '';
  private key = Array.from(crypto.getRandomValues(new Uint32Array(4)), (v) => v.toString(36)).join('');
  private problem = '';

  constructor(private name: string, private keepName: (s: string) => void) {
    const box = $<HTMLInputElement>('r-name'), code = $<HTMLInputElement>('r-code');
    box.value = name;
    box.onchange = () => {
      this.name = box.value.trim().slice(0, 20) || this.name;
      box.value = this.name;
      this.keepName(this.name);
      this.send({ t: 'name', name: this.name });
    };
    $('r-new').onclick = () => this.join(Array.from(crypto.getRandomValues(new Uint8Array(5)), (v) => LETTERS[v % LETTERS.length]).join(''));
    $('r-join').onsubmit = (e) => { e.preventDefault(); if (clean(code.value).length >= 4) this.join(code.value); };
    $('r-leave').onclick = () => this.leave();
    $('r-copy').onclick = async () => {
      const u = new URL(location.pathname, location.origin);
      u.searchParams.set('room', this.code);
      if (await copy(u.href, 'Send this link to your friends')) { $('r-copy').textContent = 'Copied'; setTimeout(() => ($('r-copy').textContent = 'Copy link'), 1600); }
    };
    document.querySelectorAll<HTMLElement>('[data-room]').forEach((b) => (b.onclick = () => { this.paint(); $<HTMLDialogElement>('d-room').showModal(); }));
    this.paint();
  }

  get on() { return this.me >= 0; }
  /** The first to come chooses where to go. */
  get leader() { return this.list[0]; }
  get leads() { return this.leader?.id === this.me; }
  get mates() { return this.list.filter((m) => m.id !== this.me); }
  /** The same moment has the same number on every machine: milliseconds of the relay's clock. */
  now() { return performance.timeOrigin + performance.now() + this.skew; }

  join(code: string) {
    this.leave();
    this.code = clean(code);
    this.connect();
    this.paint();
  }
  leave() {
    clearInterval(this.timer);
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.code = this.problem = '';
    this.gone();
    this.paint();
  }
  private gone() {
    const was = this.on, went = this.mates;
    this.me = -1;
    this.list = [];
    this.rtt = Infinity;
    this.address();
    if (was) this.onChange([], went);
  }
  /** Keeps the room in the page's address, so that a reload comes back to it. */
  private address() {
    const u = new URL(location.href);
    if (this.code) u.searchParams.set('room', this.code);
    else u.searchParams.delete('room');
    if (u.href !== location.href) history.replaceState(null, '', u);
  }

  private connect(again = false) {
    const u = new URL('play', location.origin + location.pathname);
    u.protocol = u.protocol.replace('http', 'ws');
    u.search = String(new URLSearchParams({ room: this.code, name: this.name, key: this.key }));
    const ws = (this.ws = new WebSocket(u));
    ws.binaryType = 'arraybuffer';
    const ping = () => ws.readyState === 1 && ws.send(JSON.stringify({ t: 'ping', at: performance.now() }));
    clearInterval(this.timer);
    this.timer = window.setInterval(ping, 2000);
    ws.onopen = () => { again = true; this.problem = ''; ping(); };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      if (typeof e.data !== 'string') { if (e.data.byteLength % 8 === 0) this.onCars(new Float64Array(e.data)); return; }
      const m = JSON.parse(e.data);
      if (m.t === 'pong') {
        // the quickest answer says most about the clocks; let old ones fade, clocks drift
        const now = performance.now(), trip = now - m.at;
        this.rtt *= 1.05;
        if (trip < this.rtt) { this.rtt = trip; this.skew = m.now + trip / 2 - now - performance.timeOrigin; }
      } else if (m.t === 'room') this.people(m);
      else if (m.t === 'me') {
        const x = this.list.find((p) => p.id === m.from);
        if (x) { Object.assign(x, { stage: Number(m.stage) || 0, doing: m.doing in DOING ? m.doing : 'globe', ready: !!m.ready, away: !!m.away }); this.onChange([], []); this.paint(); }
      } else this.onMessage(m);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      clearInterval(this.timer);
      if (e.code === 4000 || !again) {
        this.problem = e.code === 4000 ? `${e.reason}.` : 'There is no room server at this address. The game has to be started with "npm run dev" or "npm start".';
        this.ws = null;
        this.code = '';
        this.gone();
      } else {
        this.problem = 'Connection lost, trying again';
        setTimeout(() => this.ws === ws && this.connect(true), 1500);
      }
      this.paint();
    };
  }

  private people(m: { you: number; now: number; list: { id: number; name: string }[] }) {
    if (!this.on) this.skew = m.now - performance.timeOrigin - performance.now();
    const old = this.list, fresh = !this.on;
    this.me = m.you;
    this.list = m.list.map((p) => ({ stage: 0, doing: 'globe', ready: false, away: false, ...old.find((o) => o.id === p.id), ...p }));
    this.told = ''; // whoever is new has not heard about us
    this.address();
    this.onChange(fresh ? [] : this.list.filter((p) => !old.some((o) => o.id === p.id)), old.filter((o) => !this.list.some((p) => p.id === o.id)));
    this.paint();
  }

  send(m: { t: string } & Record<string, unknown>) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m));
  }
  cars(v: number[]) {
    if (this.ws?.readyState === 1 && this.ws.bufferedAmount < 1 << 16) this.ws.send(new Float64Array(v));
  }
  /** Tells the others what we are doing, when that has changed. */
  tell(s: Status) {
    const me = this.list.find((m) => m.id === this.me), now = JSON.stringify(s);
    if (!me || now === this.told || this.ws?.readyState !== 1) return;
    this.told = now;
    Object.assign(me, s);
    this.send({ t: 'me', ...s });
    this.onChange([], []);
    this.paint();
  }

  // ---- the window ----
  paint() {
    $('r-in').hidden = !this.code;
    $('r-out').hidden = !!this.code;
    $('r-title').textContent = this.code ? `Room ${this.code}` : 'Play with friends';
    $('r-problem').textContent = this.problem;
    $('r-problem').hidden = !this.problem;
    const n = this.list.length;
    document.querySelectorAll<HTMLElement>('[data-room]').forEach((b) => (b.textContent = !this.code ? b.dataset.room! : b.dataset.room === 'Friends' ? `Friends: ${Math.max(0, n - 1)}` : `Room ${this.code}, ${n || 1} ${n > 1 ? 'players' : 'player'}`));
    $('r-tip').textContent = n < 2 ? 'Nobody else is here yet. Send them the link.' : this.leads ? 'You choose where everyone goes. Pick a place and press the button as usual.' : `${this.leader?.name} chooses where everyone goes.`;
    $('r-list').replaceChildren(...this.list.map((m) => {
      const li = document.createElement('li'), dot = document.createElement('i'), b = document.createElement('b'), s = document.createElement('small');
      dot.style.background = css(PAINT[m.id][1]);
      b.textContent = m.name;
      s.textContent = [m.id === this.me && 'you', m.away ? 'away' : DOING[m.doing]].filter(Boolean).join(', ');
      li.append(dot, b, s);
      if (m.id !== this.me && this.canVisit(m.id)) {
        const go = document.createElement('button');
        go.textContent = 'Go there';
        go.className = 'plain';
        go.onclick = () => this.onVisit(m.id);
        li.append(go);
      }
      return li;
    }));
  }
}
