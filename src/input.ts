// Keyboard, gamepad and touch, folded into one set of controls. Keys come in profiles and can all be changed.
import { clamp } from './math';

export interface Controls { throttle: number; brake: number; steer: number; handbrake: boolean; boost: boolean }
type Action = 'camera' | 'reset' | 'lights' | 'pause' | 'map' | 'guide' | 'mute' | 'photo' | 'time';
type Bind = 'go' | 'back' | 'left' | 'right' | 'handbrake' | 'boost' | 'zoom' | Action;
type Keys = Record<Bind, string[]>;
const HOLD: Bind[] = ['go', 'back', 'left', 'right', 'handbrake', 'boost', 'zoom'];
const WHAT: Record<Bind, string> = {
  go: 'Accelerate', back: 'Brake, then reverse', left: 'Steer left', right: 'Steer right', handbrake: 'Handbrake, to slide', boost: 'Boost',
  reset: 'Back on the wheels, or on course', camera: 'Change view (drag to look around)', zoom: 'Hold to zoom in: try it on the moons', lights: 'Headlights', time: 'Time of day',
  map: 'Large map', guide: 'Guide line on or off', photo: 'Hide the display', mute: 'Sound on or off', pause: 'Menu (Esc always works too)',
};
const BINDS = Object.keys(WHAT) as Bind[];

// Keys go by their place on the keyboard, so a profile fits every layout; `label` tells what is printed on them.
const REST = { reset: ['KeyR'], camera: ['KeyC'], zoom: ['KeyZ'], lights: ['KeyL'], time: ['KeyT'], map: ['KeyM'], guide: ['KeyG'], photo: ['KeyH'], mute: ['KeyN'], pause: ['KeyP'] };
const PROFILES: Record<'both' | 'arrows', Keys> = {
  both: { go: ['KeyW', 'ArrowUp'], back: ['KeyS', 'ArrowDown'], left: ['KeyA', 'ArrowLeft'], right: ['KeyD', 'ArrowRight'], handbrake: ['Space'], boost: ['ShiftLeft', 'ShiftRight'], ...REST },
  // the right hand alone can drive: slide, boost and reset sit next to the arrows
  arrows: { go: ['ArrowUp'], back: ['ArrowDown'], left: ['ArrowLeft'], right: ['ArrowRight'], ...REST, handbrake: ['Space', 'Slash'], boost: ['ShiftRight', 'ShiftLeft'], reset: ['KeyR', 'Enter'] },
};
type Profile = keyof typeof PROFILES | 'custom';

const printed = new Map<string, string>(); // what this keyboard has on its keys, as far as the browser tells
const NAMES: Record<string, string> = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', ShiftLeft: 'Left Shift', ShiftRight: 'Right Shift', Escape: 'Esc', Slash: '/', Period: '.', Comma: ',' };
const label = (code: string) => NAMES[code] && !printed.has(code) ? NAMES[code] : (printed.get(code)?.toUpperCase() ?? code.replace(/^(Key|Digit)/, '').replace(/^Numpad/, 'Num '));

/** One key does one thing: gives slot `n` of `what` to `code` (null clears it) and takes the key from whatever had it. */
export function rebind(keys: Keys, what: Bind, n: number, code: string | null): { keys: Keys; lost: Bind | null } {
  const lost = BINDS.find((b) => code && b !== what && keys[b].includes(code)) ?? null;
  const out = Object.fromEntries(BINDS.map((b) => [b, keys[b].filter((c) => c !== code || (b === what && keys[b].indexOf(c) === n))])) as Keys;
  if (code) out[what][Math.min(n, out[what].length)] = code;
  else out[what].splice(n, 1);
  return { keys: out, lost };
}

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export class Input {
  private down = new Set<string>();
  private padWas: boolean[] = [];
  private steer = 0;
  readonly touch = { steer: 0, throttle: 0, brake: 0, boost: false, handbrake: false, used: false };
  on: (a: Action) => void = () => {};
  /** Off while a menu has the keyboard. */
  active = false;
  look = { x: 0, y: 0 };

  private profile: Profile = 'both';
  private custom: Keys | null = null;
  private keys: Keys = PROFILES.both;
  private asking: { what: Bind; n: number } | null = null;

  /** `kept`: what `keep` was last given. */
  constructor(kept: string | null, private keep: (s: string) => void) {
    try {
      const v = JSON.parse(kept ?? '{}');
      if (BINDS.every((b) => Array.isArray(v.custom?.[b]) && v.custom[b].every((c: unknown) => typeof c === 'string'))) this.custom = v.custom;
      if (v.profile in PROFILES || (v.profile === 'custom' && this.custom)) this.profile = v.profile;
    } catch { /* damaged: start from the usual keys */ }
    this.keys = this.profile === 'custom' ? this.custom! : PROFILES[this.profile];
    const nav = navigator as Navigator & { keyboard?: { getLayoutMap?(): Promise<Map<string, string>> } };
    nav.keyboard?.getLayoutMap?.().then((m) => { for (const [k, v] of m) printed.set(k, v); this.paint(); }).catch(() => {});

    // before anything else sees the key: the answer to "press a key"
    window.addEventListener('keydown', (e) => {
      if (e.key.length === 1 && e.key !== ' ' && !e.shiftKey && !e.altKey) printed.set(e.code, e.key);
      if (!this.asking) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) this.answer(e.code);
    }, { capture: true });
    window.addEventListener('keydown', (e) => {
      if ((e.target as HTMLElement).closest?.('input, select, textarea') || document.querySelector('dialog[open]')) return;
      if (e.ctrlKey || e.metaKey) return; // the browser's own shortcuts
      const b = e.code === 'Escape' ? 'pause' : BINDS.find((x) => this.keys[x].includes(e.code));
      if (!b) return;
      const act = !HOLD.includes(b);
      if (act && !e.repeat && (this.active || b === 'pause' || b === 'mute')) this.on(b as Action);
      if (!this.active) return;
      e.preventDefault();
      this.down.add(e.code);
    });
    window.addEventListener('keyup', (e) => this.down.delete(e.code));
    window.addEventListener('blur', () => this.down.clear());
    $<HTMLSelectElement>('k-profile').onchange = (e) => this.choose((e.target as HTMLSelectElement).value as Profile);
    $('d-keys').addEventListener('close', () => this.ask(null));
    this.paint();
  }

  clear() {
    this.down.clear();
  }
  held(b: Bind) {
    return this.keys[b].some((c) => this.down.has(c));
  }
  /** The keys for something, as printed on the keyboard. */
  name(b: Bind) {
    return this.keys[b].map(label).join(' or ') || 'no key';
  }

  // ---- changing keys ----
  private choose(p: Profile) {
    if (p === 'custom') this.custom ??= this.keys;
    this.profile = p;
    this.keys = p === 'custom' ? this.custom! : PROFILES[p];
    this.ask(null);
    this.keep(JSON.stringify({ profile: p, custom: this.custom }));
  }
  private ask(a: Input['asking']) {
    this.asking = a;
    this.paint();
    $('k-tip').textContent = a ? `Press the key for "${WHAT[a.what].split(' (')[0]}". Esc to cancel, Delete to leave it empty.` : 'Click a key to change it.';
  }
  private answer(code: string) {
    const a = this.asking!;
    if (code === 'Escape') return this.ask(null);
    // Ctrl with W or T closes or opens a tab, whatever a page wants
    if (/^(Control|Meta|Alt|OS)/.test(code)) return void ($('k-tip').textContent = 'Ctrl, Alt and the system key belong to the browser. Press another one.');
    const { keys, lost } = rebind(this.keys, a.what, a.n, code === 'Delete' ? null : code);
    this.custom = keys;
    this.choose('custom');
    if (lost) $('k-tip').textContent = `${label(code)} was "${WHAT[lost].split(' (')[0]}" before${keys[lost].length ? '' : ', which has no key now'}.`;
    $('k-list').querySelector<HTMLElement>(`[data-slot="${a.what}${Math.min(a.n, keys[a.what].length)}"]`)?.focus();
  }
  private paint() {
    $<HTMLSelectElement>('k-profile').value = this.profile;
    $('k-list').replaceChildren(...BINDS.map((b) => {
      const li = document.createElement('li'), s = document.createElement('span');
      s.textContent = WHAT[b];
      li.append(s, ...[0, 1].map((n) => {
        const k = document.createElement('button'), code = this.keys[b][n], now = this.asking?.what === b && this.asking.n === n;
        k.type = 'button';
        k.dataset.slot = b + n;
        k.textContent = now ? 'Press a key' : code ? label(code) : '';
        k.setAttribute('aria-label', `${WHAT[b]}: ${code ? label(code) : 'add a key'}`);
        k.setAttribute('aria-pressed', String(now));
        k.disabled = n > this.keys[b].length;
        k.onclick = () => this.ask(now ? null : { what: b, n });
        return k;
      }));
      return li;
    }));
  }

  /** `speed`: forward, m/s — the back key brakes first and reverses once stopped. */
  read(dt: number, speed: number): Controls {
    let go = +this.held('go'), back = +this.held('back');
    let steer = +this.held('right') - +this.held('left');
    let handbrake = this.held('handbrake'), boost = this.held('boost');
    // keys are all or nothing: ease the wheel over
    const rate = (steer === 0 ? 6.5 : Math.sign(steer) !== Math.sign(this.steer) ? 9 : 3.6) * dt;
    this.steer += clamp(steer - this.steer, -rate, rate);
    steer = this.steer;
    this.look = { x: 0, y: 0 };

    const pad = navigator.getGamepads?.().find((p) => p && p.mapping === 'standard');
    if (pad) {
      const dz = (v: number) => (Math.abs(v) < 0.12 ? 0 : (v - Math.sign(v) * 0.12) / 0.88);
      const x = dz(pad.axes[0]);
      if (x) steer = Math.sign(x) * Math.abs(x) ** 1.5;
      go = Math.max(go, pad.buttons[7].value);
      back = Math.max(back, pad.buttons[6].value);
      handbrake ||= pad.buttons[0].pressed;
      boost ||= pad.buttons[2].pressed || pad.buttons[5].pressed;
      this.look = { x: dz(pad.axes[2] ?? 0), y: dz(pad.axes[3] ?? 0) };
      const now = pad.buttons.map((b) => b.pressed);
      const map: [number, Action][] = [[3, 'camera'], [1, 'reset'], [9, 'pause'], [12, 'lights']];
      for (const [i, a] of map) if (now[i] && !this.padWas[i] && (this.active || a === 'pause')) this.on(a);
      this.padWas = now;
    }
    const t = this.touch;
    if (t.used) {
      if (t.steer) steer = t.steer;
      go = Math.max(go, t.throttle);
      back = Math.max(back, t.brake);
      handbrake ||= t.handbrake;
      boost ||= t.boost;
    }
    if (!this.active) return { throttle: 0, brake: 0, steer: 0, handbrake: false, boost: false };
    const reverse = back > 0 && go === 0 && speed < 1.2;
    return { throttle: reverse ? -back : go, brake: reverse ? 0 : back, steer: clamp(steer, -1, 1), handbrake, boost };
  }
}
