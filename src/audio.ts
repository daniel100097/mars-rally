// Everything heard is made on the spot: motor whine, gravel under the wheels, wind, thrusters, knocks, countdown.
export class Sound {
  private ctx?: AudioContext;
  private out!: GainNode;
  private motor: { o: OscillatorNode; g: GainNode; k: number }[] = [];
  private motorOut!: GainNode;
  private gravel!: { f: BiquadFilterNode; g: GainNode };
  private wind!: { f: BiquadFilterNode; g: GainNode };
  private boost!: { f: BiquadFilterNode; g: GainNode };
  private muted = false;

  /** Call from a click or key press: browsers only allow sound after one. */
  start() {
    if (this.ctx) return void this.ctx.resume();
    if (!navigator.userActivation?.hasBeenActive) return;
    const c = (this.ctx = new AudioContext());
    this.out = c.createGain();
    this.out.gain.value = this.muted ? 0 : 0.55;
    const comp = c.createDynamicsCompressor();
    this.out.connect(comp).connect(c.destination);
    const buf = c.createBuffer(1, c.sampleRate * 3, c.sampleRate), d = buf.getChannelData(0);
    let low = 0;
    for (let i = 0; i < d.length; i++) {
      const w = Math.random() * 2 - 1;
      low = low * 0.985 + w * 0.015;
      d[i] = low * 5 + w * 0.25;
    }
    const noise = (type: BiquadFilterType, f0: number, q: number) => {
      const s = c.createBufferSource(), f = c.createBiquadFilter(), g = c.createGain();
      s.buffer = buf;
      s.loop = true;
      f.type = type;
      f.frequency.value = f0;
      f.Q.value = q;
      g.gain.value = 0;
      s.connect(f).connect(g).connect(this.out);
      s.start(0, Math.random() * 2);
      return { f, g };
    };
    this.gravel = noise('bandpass', 240, 0.5);
    this.wind = noise('lowpass', 300, 0.3);
    this.boost = noise('bandpass', 900, 0.4);
    this.motorOut = c.createGain();
    this.motorOut.gain.value = 0;
    const soft = c.createBiquadFilter();
    soft.type = 'lowpass';
    soft.frequency.value = 2600;
    this.motorOut.connect(soft).connect(this.out);
    for (const [type, k, v] of [['sawtooth', 1, 0.10], ['triangle', 2.02, 0.16], ['sine', 5.95, 0.07], ['sine', 11.9, 0.025]] as const) {
      const o = c.createOscillator(), g = c.createGain();
      o.type = type;
      g.gain.value = v;
      o.connect(g).connect(this.motorOut);
      o.start();
      this.motor.push({ o, g, k });
    }
  }
  toggle() {
    this.muted = !this.muted;
    if (this.ctx) this.out.gain.setTargetAtTime(this.muted ? 0 : 0.55, this.ctx.currentTime, 0.05);
    return this.muted;
  }
  /** `load` 0..1 throttle, `slip` 0..1, `wheels` on the ground 0..4. */
  update(speed: number, load: number, slip: number, wheels: number, boosting: boolean, playing: boolean) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime, v = Math.abs(speed), on = playing ? 1 : 0;
    const f = 46 + v * 5.4 + (wheels < 2 ? 70 * load : 0);
    for (const m of this.motor) m.o.frequency.setTargetAtTime(f * m.k, t, 0.06);
    this.motorOut.gain.setTargetAtTime(on * (0.10 + 0.42 * load + Math.min(0.18, v * 0.004)), t, 0.08);
    this.gravel.g.gain.setTargetAtTime(on * (wheels / 4) * Math.min(0.75, v * 0.013 + slip * 0.5), t, 0.05);
    this.gravel.f.frequency.setTargetAtTime(160 + v * 13 + slip * 420, t, 0.08);
    this.wind.g.gain.setTargetAtTime(on * Math.min(0.30, 0.02 + (v / 85) ** 2 * 0.4), t, 0.2);
    this.wind.f.frequency.setTargetAtTime(180 + v * 9, t, 0.2);
    this.boost.g.gain.setTargetAtTime(on * (boosting ? 0.7 : 0), t, boosting ? 0.04 : 0.15);
  }
  /** A rocket not far off. */
  rumble(k: number) {
    if (this.ctx) {
      this.wind.f.frequency.setTargetAtTime(90 + 160 * k, this.ctx.currentTime, 0.05);
      this.wind.g.gain.setTargetAtTime(Math.min(1.6, k * 1.8), this.ctx.currentTime, 0.08);
    }
  }
  private blip(freq: number, dur: number, vol: number, type: OscillatorType = 'sine', slide = 1) {
    if (!this.ctx) return;
    const c = this.ctx, o = c.createOscillator(), g = c.createGain(), t = c.currentTime;
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    o.frequency.exponentialRampToValueAtTime(freq * slide, t + dur);
    g.gain.setValueAtTime(vol, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(this.out);
    o.start();
    o.stop(t + dur);
  }
  thud(k: number) { this.blip(95, 0.24, Math.min(0.9, k * 0.09), 'triangle', 0.4); }
  beep(go: boolean) { this.blip(go ? 1046 : 523, go ? 0.7 : 0.2, 0.28, 'square'); }
  chime() { this.blip(784, 0.16, 0.2); setTimeout(() => this.blip(1175, 0.3, 0.2), 90); }
}
