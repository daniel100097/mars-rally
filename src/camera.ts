// The camera rig: chase, hood, orbit, and the view of the whole planet. Works in planet-centred metres.
import { Matrix4, Quaternion, Vector3, type PerspectiveCamera } from 'three';
import { add, clamp, cross, dirOf, dot, eastNorth, latLonOf, len, lerp, mix, norm, R, reject, scale, smooth, sub, type Vec } from './math';
import type { Game } from './wasm/core';

export const VIEWS = ['Chase', 'Far', 'Hood', 'Side'] as const;

export interface Globe { lat: number; lon: number; dist: number }

export class Rig {
  pos: Vec = [0, 0, R * 3];
  fwd: Vec = [0, 0, -1];
  up: Vec = [0, 1, 0];
  view = 0;
  fov = 60;
  shake = 0;
  /** Mouse or stick look-around, radians, springs back while driving. */
  yaw = 0;
  pitch = 0;
  private dir: Vec = [1, 0, 0];
  private hgt = 0;
  private fresh = true;

  constructor(private cam: PerspectiveCamera) {}

  snap() {
    this.fresh = true;
    this.yaw = this.pitch = 0;
  }

  private look(at: Vec, up: Vec) {
    this.fwd = norm(sub(at, this.pos));
    this.up = up;
  }

  /** Room to step back on tall, narrow screens. */
  narrow = 1;

  drive(game: Game, s: Float64Array, dt: number, dragging: boolean) {
    const p: Vec = [s[0], s[1], s[2]], up = norm(p), vel: Vec = [s[7], s[8], s[9]], v = len(vel);
    const q = new Quaternion(s[3], s[4], s[5], s[6]);
    const axis = (x: number, y: number, z: number) => new Vector3(x, y, z).applyQuaternion(q).toArray() as Vec;
    const nose = axis(0, 0, -1), top = axis(0, 1, 0);
    // follow the direction of travel more than the nose, so a slide shows the car's flank
    let want = norm(reject(nose, up));
    if (v > 4 && dot(vel, nose) > 0) want = norm(reject(add(scale(want, 0.62), norm(vel), 0.38 * smooth(4, 14, v)), up));
    if (this.fresh) this.dir = want;
    this.dir = norm(reject(lerp(this.dir, want, 1 - Math.exp(-dt * (4.2 + v * 0.03))), up));
    if (!dragging) {
      const k = Math.exp(-dt * 1.6 * smooth(1, 8, v));
      this.yaw *= k;
      this.pitch *= k;
    }
    const c = Math.cos(this.yaw), sn = Math.sin(this.yaw);
    const side = cross(this.dir, up), d = add(scale(this.dir, c), side, sn);
    const fast = smooth(10, 65, v);

    if (this.view === 2) {
      this.pos = add(add(p, top, 1.02), nose, 0.62);
      const f = add(scale(nose, c), axis(1, 0, 0), sn);
      this.look(add(add(this.pos, f, 10), top, -0.5 - this.pitch * 8), top);
      this.fov = mix(72, 90, fast);
    } else {
      const [back, high, aim] = this.view === 1 ? [11.5, 4.2, 1.2] : this.view === 3 ? [6.2, 1.5, 0.6] : [6.4, 2.25, 1.15];
      const dd = this.view === 3 ? norm(add(scale(d, 0.25), cross(d, up), 1)) : d;
      const reach = back * this.narrow * (1 + 0.10 * fast), e = clamp(this.pitch, -0.35, 1.2);
      let at = add(add(p, dd, -reach * Math.cos(e)), up, high + reach * Math.sin(e));
      // smooth only the height: rough ground should move the car, not the horizon
      const h = dot(sub(at, p), up) + (len(p) - R);
      if (this.fresh) this.hgt = h;
      this.hgt += (h - this.hgt) * (1 - Math.exp(-dt * 7));
      const g = game.ground(...at);
      this.hgt = clamp(this.hgt, h - 2.5, h + 2.5);
      const floor = (Number.isNaN(g) ? -1e9 : g) + 0.9;
      at = scale(norm(at), R + Math.max(this.hgt, floor));
      this.pos = at;
      this.look(add(add(p, up, aim), dd, this.view === 3 ? 0 : 3.5 + 3 * fast), up);
      this.fov = mix(58, 76, fast) + (s[13] > 0 ? 5 : 0);
    }
    this.shake = Math.max(this.shake * Math.exp(-dt * 7), Math.min(0.9, s[14] * 0.05));
    if (this.shake > 0.01) {
      const j = () => (Math.random() - 0.5) * this.shake * 0.22;
      this.pos = add(add(this.pos, up, Math.abs(j())), side, j());
    }
    this.fresh = false;
  }

  /** Looking down at the planet from `g.dist` metres over a place, tipped toward the horizon when low. */
  globe(g: Globe, game: Game) {
    const up = dirOf(g.lat, g.lon), [, north] = eastNorth(up);
    const h = game.ground(...up), base = R + (Number.isNaN(h) ? 0 : h);
    const tilt = mix(1.12, 0.0, smooth(3.2, 6.1, Math.log10(g.dist)));
    const back = add(scale(up, Math.cos(tilt)), north, -Math.sin(tilt));
    this.pos = add(scale(up, base), back, g.dist);
    const own = norm(this.pos), gh = game.ground(...own);
    if (!Number.isNaN(gh) && len(this.pos) < R + gh + 30) this.pos = scale(own, R + gh + 30);
    this.look(scale(up, base), norm(add(scale(north, Math.cos(tilt)), up, Math.sin(tilt))));
    this.fov = 45;
  }

  /** Free position and target, for the landing flight. */
  free(pos: Vec, at: Vec, up: Vec, fov: number) {
    this.pos = pos;
    this.look(at, up);
    this.fov = fov;
  }

  /** `side`, `rise`: pixels to move the picture's middle right and up. */
  apply(w: number, h: number, side: number, rise: number) {
    const c = this.cam, aspect = w / h;
    this.narrow = aspect < 0.8 ? 1.35 : 1;
    const z = scale(this.fwd, -1), x = norm(cross(this.up, z)), y = cross(z, x);
    c.position.set(0, 0, 0);
    c.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(new Vector3(...x), new Vector3(...y), new Vector3(...z)));
    const fov = aspect < 1 ? 2 * Math.atan(Math.tan((this.fov * Math.PI) / 360) / Math.max(aspect, 0.55) ** 0.6) * (180 / Math.PI) : this.fov;
    if (Math.abs(c.fov - fov) > 0.01 || c.aspect !== aspect) {
      c.fov = Math.min(fov, 110);
      c.aspect = aspect;
    }
    if (side > 0.5 || rise > 0.5) c.setViewOffset(w, h, -side, rise, w, h);
    else if (c.view) c.clearViewOffset();
    c.updateProjectionMatrix();
    c.updateMatrixWorld();
  }

  /** Direction through a point of the screen (-1..1). */
  ray(x: number, y: number): Vec {
    const v = new Vector3(x, y, 0.5).unproject(this.cam).normalize();
    return [v.x, v.y, v.z];
  }

  /** The place on the ground under a point of the screen (-1..1), or null for sky. */
  pick(x: number, y: number, game: Game): { lat: number; lon: number } | null {
    const d = this.ray(x, y);
    let h = 0;
    for (let i = 0; i < 6; i++) {
      const b = dot(this.pos, d), c = dot(this.pos, this.pos) - (R + h) ** 2, q = b * b - c;
      if (q < 0) return null;
      const t = -b - Math.sqrt(q);
      if (t < 0) return null;
      const p = add(this.pos, d, t);
      const g = game.ground(...p);
      if (Number.isNaN(g) || Math.abs(g - h) < 1) {
        const [lat, lon] = latLonOf(p);
        return { lat, lon };
      }
      h = g;
    }
    const b = dot(this.pos, d), [lat, lon] = latLonOf(add(this.pos, d, -b - Math.sqrt(Math.max(0, b * b - dot(this.pos, this.pos) + (R + h) ** 2))));
    return { lat, lon };
  }
}
