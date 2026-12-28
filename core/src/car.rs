//! Vehicle dynamics: a rigid body on four sprung wheels, in planet-centred coordinates and Mars gravity.
//! Body axes follow three.js: +x right, +y up, -z forward.

use crate::geo::*;
use crate::world::World;

pub const WHEEL_R: f64 = 0.52;
const MASS: f64 = 1150.0;
const TRAVEL: f64 = 0.46;
/// Wheel mounts at full bump, body frame: front left, front right, rear left, rear right.
pub const MOUNTS: [V3; 4] = [v3(-1.08, 0.12, -1.55), v3(1.08, 0.12, -1.55), v3(-1.08, 0.12, 1.45), v3(1.08, 0.12, 1.45)];
const INERTIA: V3 = v3(1650.0, 2050.0, 760.0);
const HULL: [V3; 10] = [
    v3(-0.8, -0.18, -1.95),
    v3(0.8, -0.18, -1.95),
    v3(-0.8, -0.18, 1.9),
    v3(0.8, -0.18, 1.9),
    v3(-0.75, 0.55, -1.7),
    v3(0.75, 0.55, -1.7),
    v3(-0.8, 0.75, 1.8),
    v3(0.8, 0.75, 1.8),
    v3(-0.55, 1.32, 0.25),
    v3(0.55, 1.32, 0.25),
];
/// Box used against boulders and other cars: half extents and centre height.
const BOX: V3 = v3(1.2, 0.55, 2.15);
const BOX_Y: f64 = 0.25;

#[derive(Clone, Copy, Default, Debug)]
pub struct Input {
    pub throttle: f64,
    pub brake: f64,
    pub steer: f64,
    pub handbrake: bool,
    pub boost: bool,
}

#[derive(Clone, Copy, Default, Debug)]
pub struct Wheel {
    /// Suspension extension from full bump, metres.
    pub ext: f64,
    pub angle: f64,
    pub spin: f64,
    pub load: f64,
    pub slip: f64,
    pub contact: V3,
    pub grounded: bool,
}

/// A car driven on someone else's machine: where it should be by now.
#[derive(Clone, Copy, Debug)]
pub struct Remote {
    pub pos: V3,
    pub q: Quat,
    /// Height above the ground when last heard of, and whether its wheels were on it.
    pub alt: f64,
    pub grounded: bool,
    pub slip: f64,
    /// Seconds since the last report.
    pub quiet: f64,
}

#[derive(Clone, Debug)]
pub struct Car {
    pub pos: V3,
    pub q: Quat,
    pub vel: V3,
    pub om: V3,
    pub wheels: [Wheel; 4],
    pub steer: f64,
    pub boost: f64,
    pub boosting: bool,
    pub input: Input,
    pub prev: (V3, Quat),
    pub hit: f64,
    pub air: f64,
    pub flipped: f64,
    /// Top-speed and power factor (opponents differ a little).
    pub tune: f64,
    /// Set when this car is not simulated here.
    pub remote: Option<Remote>,
    rocks: Vec<(V3, f64)>,
    rocks_at: V3,
}

impl Car {
    pub fn new() -> Car {
        let q = Quat { w: 1.0, v: V3::ZERO };
        Car {
            pos: V3::ZERO,
            q,
            vel: V3::ZERO,
            om: V3::ZERO,
            wheels: [Wheel { ext: 0.3, ..Default::default() }; 4],
            steer: 0.0,
            boost: 1.0,
            boosting: false,
            input: Input::default(),
            prev: (V3::ZERO, q),
            hit: 0.0,
            air: 0.0,
            flipped: 0.0,
            tune: 1.0,
            remote: None,
            rocks: Vec::new(),
            rocks_at: V3::ZERO,
        }
    }

    pub fn forward(&self) -> V3 {
        self.q.rotate(v3(0.0, 0.0, -1.0))
    }
    pub fn up(&self) -> V3 {
        self.q.rotate(v3(0.0, 1.0, 0.0))
    }

    /// Stand the car on the ground at `at` (any length), nose along `dir`.
    pub fn place(&mut self, world: &World, at: V3, dir: V3) {
        let h = world.ground(at).map_or(0.0, |g| g.0);
        let n = world.normal(at, 1.6);
        let f = dir.reject(n).norm();
        let y = n;
        let x = f.cross(y);
        self.q = Quat::from_axes(x, y, -f);
        self.pos = at.norm() * (R + h) + n * (WHEEL_R + 0.24);
        self.vel = V3::ZERO;
        self.om = V3::ZERO;
        self.steer = 0.0;
        self.wheels = [Wheel { ext: 0.34, ..Default::default() }; 4];
        self.prev = (self.pos, self.q);
        self.flipped = 0.0;
        self.air = 0.0;
        self.hit = 0.0;
        self.rocks_at = V3::ZERO;
        self.remote = None;
    }

    /// Hands the car over to another machine, or takes it back.
    pub fn set_remote(&mut self, world: &World, on: bool) {
        if on != self.remote.is_some() {
            self.remote = on.then(|| Remote { pos: self.pos, q: self.q, alt: world.altitude(self.pos), grounded: true, slip: 0.0, quiet: 0.0 });
        }
    }

    /// Moves a remote car on from its last report, easing out the difference whenever a new one comes in.
    pub fn coast(&mut self, world: &World, dt: f64) {
        let Some(mut r) = self.remote else { return };
        self.prev = (self.pos, self.q);
        r.quiet += dt;
        if r.quiet > 0.6 {
            // nothing heard for a while: set it down and let it roll out
            (self.vel, self.om) = (self.vel * (1.0 - 3.0 * dt), self.om * (1.0 - 6.0 * dt));
            (r.grounded, r.alt) = (true, r.alt.min(0.8));
        }
        if !r.grounded {
            self.vel -= r.pos.norm() * (GRAVITY * dt);
        }
        r.pos += self.vel * dt;
        r.q = r.q.integrate(self.om, dt);
        if let Some((h, _)) = world.ground(r.pos) {
            // on the ground as it is here: these tiles may be coarser than the driver's own
            let alt = if r.grounded { r.alt } else { (r.pos.len() - R - h).max(0.4) };
            r.pos = r.pos.norm() * (R + h + alt);
        }
        let k = 1.0 - (-dt * 12.0f64).exp();
        self.pos += self.vel * dt;
        self.pos += (r.pos - self.pos) * k;
        self.q = self.q.toward(r.q, k);
        self.hit *= (-dt * 6.0f64).exp();
        let (yb, v) = (self.up(), self.vel.dot(self.forward()));
        for (w, m) in self.wheels.iter_mut().zip(MOUNTS) {
            w.spin = v / WHEEL_R;
            w.angle = (w.angle + w.spin * dt) % std::f64::consts::TAU;
            w.contact = self.pos + self.q.rotate(m) - yb * (w.ext + WHEEL_R);
            w.grounded = r.grounded;
            w.slip = r.slip;
        }
        self.air = if r.grounded { 0.0 } else { self.air + dt };
        self.remote = Some(r);
    }

    fn inv_inertia(&self, t: V3) -> V3 {
        let b = self.q.inv().rotate(t);
        self.q.rotate(v3(b.x / INERTIA.x, b.y / INERTIA.y, b.z / INERTIA.z))
    }

    fn impulse(&mut self, j: V3, r: V3) {
        self.vel += j * (1.0 / MASS);
        self.om += self.inv_inertia(r.cross(j));
    }

    /// Resolve a contact at offset `r` with surface normal `n`; returns the closing speed.
    fn contact(&mut self, r: V3, n: V3, bounce: f64, mu: f64) -> f64 {
        let v = self.vel + self.om.cross(r);
        let vn = v.dot(n);
        if vn >= 0.0 {
            return 0.0;
        }
        let k = |s: &Self, d: V3| 1.0 / MASS + s.inv_inertia(r.cross(d)).cross(r).dot(d);
        let j = -(1.0 + bounce) * vn / k(self, n);
        self.impulse(n * j, r);
        let t = v.reject(n);
        let vt = t.len();
        if vt > 1e-3 {
            let d = t * (-1.0 / vt);
            let jt = (vt / k(self, d)).min(mu * j);
            self.impulse(d * jt, r);
        }
        -vn
    }

    /// Rocks the wheels can climb, as bumps in the ground.
    fn bump(&self, p: V3, up: V3) -> f64 {
        let mut b = 0f64;
        for (c, s) in &self.rocks {
            let d = (p - *c).reject(up).len() / s;
            if d < 1.0 {
                b = b.max((0.62 * s * (1.0 - d * d)).min(0.30));
            }
        }
        b
    }

    pub fn step(&mut self, world: &World, dt: f64) {
        self.prev = (self.pos, self.q);
        let up = self.pos.norm();
        if (self.pos - self.rocks_at).len() > 3.0 {
            self.rocks_at = self.pos;
            let mut r = std::mem::take(&mut self.rocks);
            world.rocks_near(self.pos, 8.0, 0.10, &mut r);
            self.rocks = r;
        }

        let inp = self.input;
        let (yb, fb) = (self.up(), self.forward());
        let speed = self.vel.dot(fb);
        let v = self.vel.len();

        // steering: less lock and a slower hand at speed
        let lock = 0.58 / (1.0 + (v / 17.0).powf(1.35));
        let target = inp.steer.clamp(-1.0, 1.0) * lock.max(0.055);
        let rate = 3.4 * dt / (1.0 + v * 0.018);
        self.steer += (target - self.steer).clamp(-rate, rate);

        self.boosting = inp.boost && self.boost > 0.0 && inp.throttle > 0.1;
        self.boost = (self.boost + if self.boosting { -dt / 5.0 } else { dt / 16.0 }).clamp(0.0, 1.0);
        if self.boosting && self.boost <= 0.001 {
            self.boost = -0.12; // must recharge a little before it fires again
        }

        let gravity = up * (-GRAVITY * MASS);
        let mut force = gravity;
        let mut torque = V3::ZERO;
        let mut grounded = 0;

        // suspension first, so the anti-roll bars see both sides
        let mut comp = [0.0; 4];
        let mut frames = [(V3::ZERO, V3::ZERO, V3::ZERO); 4]; // wheel centre at droop, ground normal, up there
        for i in 0..4 {
            let m = self.pos + self.q.rotate(MOUNTS[i]);
            let c = m - yb * TRAVEL;
            let u = c.norm();
            let right = fb.cross(u).norm();
            let fwd = u.cross(right);
            let h = |d: V3| world.ground(c + d).map_or(-1e9, |g| g.0) + self.bump(c + d, u);
            let reach = 0.7 * WHEEL_R;
            let sag = WHEEL_R - (WHEEL_R * WHEEL_R - reach * reach).sqrt();
            let (h0, hf, hb, hl, hr) = (h(V3::ZERO), h(fwd * reach), h(fwd * -reach), h(right * -0.3), h(right * 0.3));
            let top = h0.max(hf - sag).max(hb - sag).max((hl + hr) * 0.5);
            let n = (u - fwd * ((hf - hb) / (2.0 * reach)) - right * ((hr - hl) / 0.6)).norm();
            // distance from the wheel's centre to the local plane, then along the strut
            let gap = (c.len() - R - top) * n.dot(u) - WHEEL_R;
            comp[i] = (-gap / yb.dot(n).max(0.35)).max(0.0);
            frames[i] = (c, n, u);
        }

        let omega2 = (2.0 * std::f64::consts::PI * 1.55f64).powi(2);
        let k = MASS / 4.0 * omega2;
        let c_crit = 2.0 * (k * MASS / 4.0).sqrt();
        let mut engine = 0.0;
        for i in 0..4 {
            let (c, n, _) = frames[i];
            let front = i < 2;
            let w = self.wheels[i];
            let x = comp[i].min(TRAVEL + 0.12);
            let ext = (TRAVEL - x).max(-0.03);
            let xv = (w.ext - ext) / dt; // compression speed
            let mut wh = Wheel { ext, angle: w.angle, spin: w.spin, ..Default::default() };
            if comp[i] <= 0.0 || yb.dot(n) < 0.1 {
                // hanging: relax toward full droop, spin freely
                wh.ext = w.ext + (TRAVEL - w.ext) * (1.0 - (-dt * 9.0f64).exp());
                wh.spin += (inp.throttle * 95.0 * (inp.throttle != 0.0) as u8 as f64 - w.spin) * dt * if inp.throttle != 0.0 { 1.4 } else { 0.4 };
                wh.angle = (w.angle + wh.spin * dt) % std::f64::consts::TAU;
                self.wheels[i] = wh;
                continue;
            }
            grounded += 1;
            let mate = comp[i ^ 1].min(TRAVEL + 0.12);
            let roll = (x - mate) * k * 0.55;
            let stop = (x - TRAVEL * 0.72).max(0.0);
            let damp = c_crit * if xv > 0.0 { 0.42 } else { 0.72 };
            let load = (k * x + roll + 5.0 * k * stop * stop / 0.1 + (damp * xv).clamp(-0.8 * k * x - 900.0, 26000.0)).clamp(0.0, 60000.0);

            let r = c + yb * (x.min(TRAVEL)) - n * WHEEL_R - self.pos;
            let vc = self.vel + self.om.cross(r);
            let (s, co) = if front { self.steer.sin_cos() } else { (-0.10 * self.steer).sin_cos() };
            let hd = self.q.rotate(v3(s, 0.0, -co));
            let fwd = hd.reject(n).norm();
            let lat = fwd.cross(n);
            let (vl, vs) = (vc.dot(fwd), vc.dot(lat));

            // drive: constant force, then constant power
            let power = MASS * 265.0 * self.tune * if self.boosting { 1.9 } else { 1.0 };
            let peak = MASS * if self.boosting { 11.0 } else { 7.2 };
            let mut fx = 0.0;
            if inp.throttle > 0.0 {
                fx = inp.throttle * peak.min(power / speed.abs().max(1.0)) / 4.0;
            } else if inp.throttle < 0.0 && speed > -11.0 {
                fx = inp.throttle * MASS * 4.5 / 4.0;
            }
            engine += fx;
            let mut stop_f = MASS / 4.0 * (0.16 + 0.00105 * vl * vl); // soft ground
            stop_f += inp.brake * MASS / 4.0 * 9.0;
            if inp.throttle == 0.0 {
                stop_f += MASS / 4.0 * 0.55;
            }
            let locked = inp.handbrake && !front;
            if locked {
                stop_f += MASS / 4.0 * 7.0;
                fx = 0.0;
            }
            fx -= vl.signum() * stop_f.min(vl.abs() * MASS / 4.0 / dt * 0.6);

            // tyres: paddled wheels in regolith, side force rising with slip angle then sliding
            let grip = 1.62 * if locked { 0.62 } else { 1.0 };
            let alpha = (vs / (vl.abs() + 0.9)).atan();
            let mut fy = -grip * load * (1.45 * (8.5 * alpha).atan()).sin();
            // never more than would stop the sideways motion within a couple of steps
            let cap = vs.abs() * MASS / 4.0 / dt * 0.45;
            fy = fy.clamp(-cap, cap);
            let want = (fx * fx + fy * fy).sqrt();
            let max = grip * load;
            let mut slip = (vs.abs() / (4.0 + 0.25 * vl.abs())).min(1.0);
            if want > max {
                let excess = (fx.abs() - max).max(0.0) / (MASS * 2.0);
                slip = (slip + excess).min(1.0);
                let s = max / want;
                fx *= s;
                fy *= s;
            }
            let f = n * load + fwd * fx + lat * fy;
            force += f;
            // side force acts a little above the contact patch: a low roll centre that keeps the car on its wheels
            torque += r.cross(n * load + fwd * fx) + (r + yb * 0.30).cross(lat * fy);

            wh.load = load;
            wh.slip = slip;
            wh.grounded = true;
            wh.contact = self.pos + r;
            let roll_spin = if locked { 0.0 } else { vl / WHEEL_R + slip * inp.throttle * 26.0 };
            wh.spin = w.spin + (roll_spin - w.spin) * (1.0 - (-dt * 22.0f64).exp());
            wh.angle = (w.angle + wh.spin * dt) % std::f64::consts::TAU;
            self.wheels[i] = wh;
        }
        let _ = engine;

        // cold-gas thrusters press the car down with speed: Mars gravity alone gives little grip, and would let every
        // bump throw it. They cut out a few metres up, so a real jump still floats.
        let low = 1.0 - smoothstep(1.6, 3.6, world.altitude(self.pos));
        let press = low * ((v / 9.0).min(1.0) * 2.4 + 4.6 * (v / 45.0).powi(2)).min(8.0);
        if grounded >= 2 {
            force += yb * (-MASS * press);
            self.air = 0.0;
            // stability control: damp yaw the driver did not ask for
            let yaw = self.om.dot(yb);
            let wish = -(self.steer * speed / 3.0).clamp(-1.7, 1.7);
            let help = if inp.handbrake { 0.25 } else { 1.0 };
            torque += yb * ((wish - yaw) * INERTIA.y * 2.4 * help);
        } else {
            force += up * (-MASS * press);
            self.air += dt;
            if grounded == 0 {
                // in flight the same thrusters settle the nose along the flight path, and the driver can trim it
                let n = world.normal(self.pos + self.vel * 0.5, 4.0);
                let err = yb.cross(n);
                torque += self.q.rotate({
                    let e = self.q.inv().rotate(err);
                    v3(e.x * INERTIA.x * 2.6 + inp.throttle * -INERTIA.x * 0.25, -inp.steer * INERTIA.y * 0.9, e.z * INERTIA.z * 2.6)
                });
                torque += self.q.rotate({
                    let o = self.q.inv().rotate(self.om);
                    v3(-o.x * INERTIA.x * 1.5, -o.y * INERTIA.y * 0.9, -o.z * INERTIA.z * 1.7)
                });
            }
        }

        self.vel += force * (dt / MASS);
        let ob = self.q.inv().rotate(self.om);
        let gyro = ob.cross(v3(ob.x * INERTIA.x, ob.y * INERTIA.y, ob.z * INERTIA.z));
        self.om += self.inv_inertia(torque - self.q.rotate(gyro)) * dt;
        let o = self.om.len();
        if o > 7.0 {
            self.om = self.om * (7.0 / o);
        }

        // parked: hold still on anything a loaded car would hold on
        let idle = inp.throttle == 0.0 && self.vel.len() < 0.35 && grounded == 4;
        if idle && yb.dot(up) > 0.8 {
            self.vel = up * self.vel.dot(up);
            self.om = self.om * 0.9;
        }

        self.hit *= (-dt * 6.0f64).exp();
        self.collide(world);
        self.pos += self.vel * dt;
        self.q = self.q.integrate(self.om, dt);

        let over = self.up().dot(up) < 0.35 && self.vel.len() < 2.5;
        self.flipped = if over { self.flipped + dt } else { 0.0 };
    }

    fn collide(&mut self, world: &World) {
        let mut push = V3::ZERO;
        for p in HULL {
            let r = self.q.rotate(p);
            let at = self.pos + r;
            let alt = world.altitude(at);
            if alt < 0.0 {
                let n = world.normal(at, 0.8);
                let d = -alt * n.dot(at.norm());
                self.hit = self.hit.max(self.contact(r, n, 0.12, 0.45));
                if d > push.len() {
                    push = n * d;
                }
            }
        }
        let rocks = std::mem::take(&mut self.rocks);
        for (c, s) in &rocks {
            if *s < 0.46 {
                continue; // the wheels ride over it
            }
            let (radius, center) = (s * 0.70, *c + c.norm() * (s * 0.12));
            if let Some((r, n, d)) = self.sphere(center, radius) {
                self.hit = self.hit.max(self.contact(r, n, 0.22, 0.35));
                if d > push.len() {
                    push = n * d;
                }
            }
        }
        self.rocks = rocks;
        for z in [-1.35, 0.0, 1.35] {
            let r = self.q.rotate(v3(0.0, BOX_Y, z));
            let c = self.pos + r;
            let hits: Vec<(V3, f64)> = world.solids_near(c).filter_map(|s| s.against(c, 1.1)).collect();
            for (n, d) in hits {
                self.hit = self.hit.max(self.contact(r - n * 1.1, n, 0.25, 0.3));
                if d > push.len() {
                    push = n * d;
                }
            }
        }
        self.pos += push * 0.6;
    }

    /// Contact of this car's box with a sphere: offset of the contact point, normal toward the car, overlap.
    fn sphere(&self, center: V3, radius: f64) -> Option<(V3, V3, f64)> {
        let l = self.q.inv().rotate(center - self.pos) - v3(0.0, BOX_Y, 0.0);
        let c = v3(l.x.clamp(-BOX.x, BOX.x), l.y.clamp(-BOX.y, BOX.y), l.z.clamp(-BOX.z, BOX.z));
        let d = c - l;
        let len = d.len();
        if len >= radius {
            return None;
        }
        let (n, depth) = if len > 1e-6 { (d * (1.0 / len), radius - len) } else { (v3(0.0, 0.0, 1.0), radius) };
        Some((self.q.rotate(c + v3(0.0, BOX_Y, 0.0)), self.q.rotate(n), depth))
    }

    /// Bump two cars apart. A remote car is not moved: its own driver's machine works out that half.
    pub fn against(&mut self, other: &mut Car) {
        if self.remote.is_some() && other.remote.is_some() {
            return;
        }
        let body = |c: &Car| (c.pos, c.vel, c.om);
        let keep = (body(self), body(other));
        self.shove(other);
        for (c, b) in [(self, keep.0), (other, keep.1)] {
            if c.remote.is_some() {
                (c.pos, c.vel, c.om) = b;
            }
        }
    }

    /// Each car is three spheres to the other's box.
    fn shove(&mut self, other: &mut Car) {
        if (self.pos - other.pos).len() > 6.0 {
            return;
        }
        for z in [-1.35, 0.0, 1.35] {
            let c = other.pos + other.q.rotate(v3(0.0, BOX_Y, z));
            if let Some((r, n, d)) = self.sphere(c, 1.12) {
                let v = (self.vel + self.om.cross(r)) - other.vel;
                let vn = v.dot(n);
                if vn < 0.0 {
                    let j = n * (-1.25 * vn * MASS * 0.5);
                    self.impulse(j, r * 0.5);
                    other.impulse(-j, (self.pos + r - other.pos) * 0.5);
                    self.hit = self.hit.max(-vn);
                    other.hit = other.hit.max(-vn);
                }
                self.pos += n * (d * 0.5);
                other.pos -= n * (d * 0.5);
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mesh::NV;

    /// A world that is one plane tilted eastward by `slope`, at full detail around the start.
    fn plane(slope: f64) -> (World, V3) {
        let mut w = World::default();
        let d = dir_from_latlon(0.0, 20.0);
        let f = to_face(d);
        let c = Key::at(f, 12);
        for dy in 0..3 {
            for dx in 0..3 {
                let k = Key { x: c.x + dx - 1, y: c.y + dy - 1, ..c };
                let (u, v, s) = k.uv();
                let mut h = Vec::new();
                for j in 0..NV {
                    for i in 0..NV {
                        let p = face_dir(FaceUv { face: k.face, u: u + s * i as f64 / 64.0, v: v + s * j as f64 / 64.0 });
                        h.push((latlon(p).1 - 20.0).to_radians() as f32 * (R * slope) as f32);
                    }
                }
                w.insert(k, h, V3::ZERO, &[]);
            }
        }
        (w, d)
    }

    fn run(c: &mut Car, w: &World, secs: f64) {
        for _ in 0..(secs * 120.0) as usize {
            c.step(w, 1.0 / 120.0);
        }
    }

    #[test]
    fn settles_and_stays_put() {
        let (w, d) = plane(0.0);
        let mut c = Car::new();
        c.place(&w, d, east_north(d).1);
        run(&mut c, &w, 3.0);
        let p = c.pos;
        run(&mut c, &w, 5.0);
        assert!((c.pos - p).len() < 0.02, "crept {}", (c.pos - p).len());
        assert!(c.wheels.iter().all(|w| w.grounded));
        let load: f64 = c.wheels.iter().map(|w| w.load).sum();
        assert!((load / (MASS * GRAVITY) - 1.0).abs() < 0.05, "{load}");
        assert!(w.altitude(c.pos) > 0.5 && w.altitude(c.pos) < 1.0);
    }

    #[test]
    fn parks_on_a_slope() {
        let (w, d) = plane(0.25);
        let mut c = Car::new();
        c.place(&w, d, east_north(d).1);
        run(&mut c, &w, 2.0);
        let p = c.pos;
        run(&mut c, &w, 6.0);
        assert!((c.pos - p).len() < 0.3, "slid {}", (c.pos - p).len());
    }

    #[test]
    fn accelerates_brakes_and_goes_straight() {
        let (w, d) = plane(0.0);
        let mut c = Car::new();
        let north = east_north(d).1;
        c.place(&w, d, north);
        c.input.throttle = 1.0;
        run(&mut c, &w, 5.0);
        let v5 = c.vel.len();
        assert!(v5 > 20.0 && v5 < 45.0, "after 5 s: {v5}");
        run(&mut c, &w, 11.0);
        let top = c.vel.len();
        assert!(top > 45.0 && top < 75.0, "top {top}");
        assert!((c.pos - d * R).norm().dot(north) > 0.999);
        c.input = Input { brake: 1.0, ..Default::default() };
        run(&mut c, &w, 9.0);
        assert!(c.vel.len() < 0.5, "still {}", c.vel.len());
    }

    #[test]
    fn turns_the_way_it_is_steered_without_rolling_over() {
        for steer in [1.0, -1.0] {
            let (w, d) = plane(0.0);
            let (east, north) = east_north(d);
            let mut c = Car::new();
            c.place(&w, d, north);
            c.input.throttle = 1.0;
            run(&mut c, &w, 4.0);
            c.input.steer = steer;
            run(&mut c, &w, 1.2);
            assert!(c.forward().dot(east) * steer > 0.3, "heading {}", c.forward().dot(east));
            run(&mut c, &w, 4.0);
            assert!(c.up().dot(c.pos.norm()) > 0.9, "rolled");
        }
    }

    #[test]
    fn lands_a_big_drop_upright() {
        let (w, d) = plane(0.0);
        let mut c = Car::new();
        c.place(&w, d, east_north(d).1);
        c.pos += d * 12.0;
        c.vel = east_north(d).1 * 30.0;
        run(&mut c, &w, 8.0);
        assert!(c.up().dot(c.pos.norm()) > 0.95);
        assert!(w.altitude(c.pos) > 0.3 && w.altitude(c.pos) < 1.5, "{}", w.altitude(c.pos));
    }

    #[test]
    fn walls_stop_a_car() {
        use crate::world::Solid;
        let (mut w, d) = plane(0.0);
        let (east, north) = east_north(d);
        for round in [false, true] {
            let p = d * R + north * 60.0;
            w.set_solids(vec![Solid { p, up: d, fwd: east, long: 8.0, wide: 8.0, tall: 6.0, round }]);
            let mut c = Car::new();
            c.place(&w, d, north);
            c.input.throttle = 1.0;
            for _ in 0..(8 * 120) {
                c.step(&w, 1.0 / 120.0);
                assert!((c.pos - p).reject(d).len() > 8.5, "inside the wall");
            }
            assert!(c.pos.dot(d) - R < 6.0, "thrown {}", c.pos.dot(d) - R);
        }
    }

    #[test]
    fn reverses() {
        let (w, d) = plane(0.0);
        let mut c = Car::new();
        c.place(&w, d, east_north(d).1);
        c.input.throttle = -1.0;
        run(&mut c, &w, 4.0);
        assert!(c.vel.dot(c.forward()) < -4.0);
    }
}
