//! The race itself: the course, everyone's progress round it, the opponents' driving, and the clock.

use crate::car::*;
use crate::geo::*;
use crate::noise::Rng;
use crate::world::World;

pub const DT: f64 = 1.0 / 120.0;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Phase {
    Free,
    Countdown,
    Racing,
}

#[derive(Default)]
pub struct Course {
    pub pts: Vec<V3>,
    cum: Vec<f64>,
    /// Speed the line allows at each point, m/s, for a car of average skill.
    pace: Vec<f64>,
    pub total: f64,
    pub closed: bool,
}

impl Course {
    pub fn new(pts: Vec<V3>, closed: bool) -> Course {
        let n = pts.len();
        let mut cum = vec![0.0; n];
        for i in 1..n {
            cum[i] = cum[i - 1] + (pts[i] - pts[i - 1]).len();
        }
        let total = cum.last().copied().unwrap_or(0.0) + if closed && n > 0 { (pts[0] - pts[n - 1]).len() } else { 0.0 };
        let mut c = Course { pts, cum, pace: vec![60.0; n], total, closed };
        // cornering limit from curvature over ~40 m, then a braking pass backwards
        let at = |c: &Course, i: i64| c.pts[if closed { i.rem_euclid(n as i64) as usize } else { i.clamp(0, n as i64 - 1) as usize }];
        for i in 0..n {
            let (a, b, d) = (at(&c, i as i64 - 2), at(&c, i as i64), at(&c, i as i64 + 2));
            let (u, v) = (b - a, d - b);
            if u.len() > 1.0 && v.len() > 1.0 {
                let ang = u.norm().dot(v.norm()).clamp(-1.0, 1.0).acos();
                let k = ang / (0.5 * (u.len() + v.len()));
                let dip = ((v.norm().dot(b.norm())) - (u.norm().dot(b.norm()))).min(0.0).abs(); // cresting
                c.pace[i] = (7.5 / k.max(1e-4)).sqrt().min(58.0 - dip * 90.0).max(8.0);
            }
        }
        for _ in 0..2 {
            for i in (0..n).rev() {
                let j = if i + 1 < n { i + 1 } else if closed { 0 } else { continue };
                let ds = if j > i { c.cum[j] - c.cum[i] } else { total - c.cum[i] };
                c.pace[i] = c.pace[i].min((c.pace[j].powi(2) + 2.0 * 5.0 * ds).sqrt());
            }
        }
        c
    }

    fn wrap(&self, s: f64) -> f64 {
        if self.closed { s.rem_euclid(self.total) } else { s.clamp(0.0, self.total) }
    }

    /// Place and direction at distance `s` along the course.
    pub fn at(&self, s: f64) -> (V3, V3) {
        let n = self.pts.len();
        let s = self.wrap(s);
        let i = self.cum.partition_point(|c| *c <= s).max(1) - 1;
        let j = if i + 1 < n { i + 1 } else if self.closed { 0 } else { i };
        if i == j {
            let d = (self.pts[i] - self.pts[i - 1]).norm();
            return (self.pts[i], d);
        }
        let d = self.pts[j] - self.pts[i];
        (self.pts[i] + d.norm() * (s - self.cum[i]), d.norm())
    }

    fn pace_at(&self, s: f64) -> f64 {
        let i = self.cum.partition_point(|c| *c <= self.wrap(s)).max(1) - 1;
        self.pace[i]
    }

    /// Nearest place on the course to `p` within `reach` points of index `near`: (distance along, distance off, index).
    fn project(&self, p: V3, near: usize, reach: usize) -> (f64, f64, usize) {
        let n = self.pts.len() as i64;
        let segs = if self.closed { n } else { n - 1 };
        let up = p.norm();
        let mut best = (0.0, f64::MAX, near);
        for k in -(reach as i64)..=reach as i64 {
            let mut i = near as i64 + k;
            if self.closed {
                i = i.rem_euclid(n);
            } else if i < 0 || i >= segs {
                continue;
            }
            let (a, b) = (self.pts[i as usize], self.pts[((i + 1) % n) as usize]);
            let (ab, ap) = ((b - a).reject(up), (p - a).reject(up));
            let l = ab.len();
            let t = (ap.dot(ab) / (l * l).max(1e-9)).clamp(0.0, 1.0);
            let off = (ap - ab * t).len();
            if off < best.1 {
                best = (self.cum[i as usize] + t * (b - a).len(), off, i as usize);
            }
        }
        best
    }
}

#[derive(Clone, Copy, Default, Debug)]
pub struct Progress {
    pub idx: usize,
    /// Distance along the current lap.
    pub s: f64,
    pub off: f64,
    pub lap: i32,
    pub lap_start: f64,
    pub last_lap: f64,
    pub best_lap: f64,
    /// Total time; 0 until the finish.
    pub finish: f64,
    pub wrong_way: f64,
    stuck: f64,
    lost: f64,
    lane: f64,
    skill: f64,
}

pub struct Race {
    pub cars: Vec<Car>,
    pub prog: Vec<Progress>,
    pub course: Course,
    pub laps: i32,
    pub phase: Phase,
    /// Seconds: below zero while counting down.
    pub clock: f64,
    pub player: Input,
    /// Let the computer drive the player's car (demo and tests).
    pub autopilot: bool,
    /// Opponents are cars 1..=rivals; any after those belong to other people.
    pub rivals: usize,
    acc: f64,
}

/// Values in a car's report to the other machines, see `Race::report`.
pub const REPORT: usize = 29;

/// Grid slots start this far before the line.
fn slot(i: usize) -> (f64, f64) {
    (-9.0 - 8.5 * (i / 2) as f64 - 4.0 * (i % 2) as f64, if i % 2 == 0 { -2.6 } else { 2.6 })
}

impl Race {
    pub fn new() -> Race {
        Race {
            cars: vec![Car::new()],
            prog: vec![Progress::default()],
            course: Course::default(),
            laps: 0,
            phase: Phase::Free,
            clock: 0.0,
            player: Input::default(),
            autopilot: false,
            rivals: 0,
            acc: 0.0,
        }
    }

    pub fn free(&mut self, world: &World, at: V3, dir: V3) {
        self.cars.truncate(1);
        self.rivals = 0;
        self.prog = vec![Progress::default()];
        self.course = Course::default();
        self.phase = Phase::Free;
        self.clock = 0.0;
        self.cars[0].place(world, at, dir);
        self.cars[0].boost = 1.0;
    }

    /// Where the player's car will stand for a course, so its ground can be loaded first.
    pub fn start_spot(course: &Course, i: usize) -> (V3, V3) {
        let (back, side) = slot(i);
        let base = if course.closed { 0.0 } else { START_RUN };
        let (p, d) = course.at(base + back);
        let right = d.cross(p.norm()).norm();
        (p + right * side, d)
    }

    /// `back`: places on the grid behind the opponents that other people take first.
    #[allow(clippy::too_many_arguments)]
    pub fn start(&mut self, world: &World, course: Course, laps: i32, rivals: usize, skill: f64, seed: u32, back: usize) {
        self.course = course;
        self.rivals = rivals;
        self.laps = laps.max(1);
        let n = rivals + 1;
        self.cars = (0..n).map(|_| Car::new()).collect();
        self.prog = vec![Progress::default(); n];
        let mut rng = Rng::new(seed ^ 0x9e3779b9);
        for i in 0..n {
            // the player starts at the back of the grid
            let g = if i == 0 { rivals + back } else { i - 1 };
            let (p, d) = Self::start_spot(&self.course, g);
            self.cars[i].place(world, p, d);
            let (s, off, idx) = self.course.project(p, 0, self.course.pts.len().min(40));
            let pr = &mut self.prog[i];
            (pr.s, pr.off, pr.idx) = (s, off, idx);
            if self.course.closed && s > self.course.total * 0.5 {
                pr.lap = -1; // still behind the line
            }
            pr.lane = slot(g).1;
            pr.skill = if i == 0 { 1.0 } else { skill * (1.03 - 0.022 * i as f64 + rng.range(-0.02, 0.02)) };
            self.cars[i].tune = if i == 0 { 1.0 } else { 0.9 + 0.12 * skill };
        }
        self.phase = Phase::Countdown;
        self.clock = -4.0;
        self.acc = 0.0;
    }

    /// Sets the race clock from outside, so that everyone's agrees: below zero is the countdown.
    pub fn set_clock(&mut self, t: f64) {
        if self.phase != Phase::Free {
            self.clock = t;
            self.phase = if t < 0.0 { Phase::Countdown } else { Phase::Racing };
        }
    }

    /// What another machine needs to show a car: position, orientation (x y z w), velocity, spin, height above ground,
    /// steer, boosting, slip, wheels down, four extensions, then lap, distance, course index, lap start, last lap,
    /// best lap, finish.
    pub fn report(&self, world: &World, i: usize) -> Vec<f64> {
        let (c, p) = (&self.cars[i], &self.prog[i]);
        let slip = c.wheels.iter().map(|w| w.slip).sum::<f64>() / 4.0;
        let down = c.wheels.iter().filter(|w| w.grounded).count() as f64;
        let mut v = vec![c.pos.x, c.pos.y, c.pos.z, c.q.v.x, c.q.v.y, c.q.v.z, c.q.w, c.vel.x, c.vel.y, c.vel.z, c.om.x, c.om.y, c.om.z];
        v.extend([world.altitude(c.pos), c.steer, c.boosting as u8 as f64, slip, down]);
        v.extend(c.wheels.iter().map(|w| w.ext));
        v.extend([p.lap as f64, p.s, p.idx as f64, p.lap_start, p.last_lap, p.best_lap, p.finish]);
        v
    }

    /// Takes in a report `age` seconds old. One past the last car adds a car. False when it makes no sense.
    pub fn heed(&mut self, i: usize, v: &[f64], age: f64) -> bool {
        let at = |k: usize| v3(v[k], v[k + 1], v[k + 2]);
        let ok = i > 0 && i <= self.cars.len() && v.len() == REPORT && v.iter().all(|x| x.is_finite());
        if !ok || (at(0).len() - R).abs() > 1e5 || at(7).len() > 500.0 || at(10).len() > 50.0 {
            return false;
        }
        let new = i == self.cars.len();
        if new {
            self.cars.push(Car::new());
            self.prog.push(Progress::default());
        }
        let (c, p) = (&mut self.cars[i], &mut self.prog[i]);
        (c.vel, c.om) = (at(7), at(10));
        let q = Quat { w: v[6], v: at(3) }.integrate(c.om, age);
        let r = Remote { pos: at(0) + c.vel * age, q, alt: v[13], grounded: v[17] > 0.0, slip: v[16], quiet: 0.0 };
        if new || (r.pos - c.pos).len() > 20.0 {
            // just arrived, or put back on course: no gliding there
            (c.pos, c.q, c.prev) = (r.pos, r.q, (r.pos, r.q));
        }
        c.remote = Some(r);
        (c.steer, c.boosting) = (v[14], v[15] > 0.5);
        for (w, ext) in c.wheels.iter_mut().zip(&v[18..22]) {
            w.ext = *ext;
        }
        (p.lap, p.s, p.lap_start, p.last_lap, p.best_lap, p.finish) = (v[22] as i32, v[23], v[25], v[26], v[27], v[28]);
        p.idx = (v[24].max(0.0) as usize).min(self.course.pts.len().saturating_sub(1));
        true
    }

    /// Takes another person's car away.
    pub fn leave(&mut self, i: usize) {
        if i > self.rivals && i < self.cars.len() {
            self.cars.remove(i);
            self.prog.remove(i);
        }
    }

    /// Distance covered since the start line, across laps.
    pub fn covered(&self, i: usize) -> f64 {
        let p = &self.prog[i];
        if self.course.closed { p.lap as f64 * self.course.total + p.s } else { p.s - START_RUN }
    }

    pub fn position(&self, i: usize) -> usize {
        let key = |i: usize| if self.prog[i].finish > 0.0 { 1e12 - self.prog[i].finish } else { self.covered(i) };
        1 + (0..self.cars.len()).filter(|&j| j != i && key(j) > key(i)).count()
    }

    /// Put the player back on the ground, on the course if there is one.
    pub fn recover(&mut self, world: &World) {
        if self.phase == Phase::Free {
            let c = &self.cars[0];
            let (p, mut d) = (c.pos, c.forward());
            if d.reject(p.norm()).len() < 0.2 {
                d = c.up();
            }
            self.cars[0].place(world, p, d);
        } else {
            self.respawn(world, 0);
        }
    }

    fn respawn(&mut self, world: &World, i: usize) {
        let (p, d) = self.course.at(self.prog[i].s);
        let right = d.cross(p.norm()).norm();
        let mut lane = self.prog[i].lane * 0.6;
        // not on top of another car
        for _ in 0..4 {
            let q = p + right * lane;
            if self.cars.iter().enumerate().any(|(j, c)| j != i && (c.pos.norm() * R - q.norm() * R).len() < 3.5) {
                lane += 3.6;
            }
        }
        self.cars[i].place(world, p + right * lane, d);
        self.prog[i].stuck = 0.0;
        self.prog[i].lost = 0.0;
    }

    pub fn advance(&mut self, world: &World, dt: f64) {
        self.acc = (self.acc + dt).min(0.12);
        while self.acc >= DT {
            self.acc -= DT;
            self.tick(world);
        }
    }

    /// Fraction of a step left over, for drawing between steps.
    pub fn blend(&self) -> f64 {
        self.acc / DT
    }

    fn tick(&mut self, world: &World) {
        if self.phase != Phase::Free {
            self.clock += DT;
            if self.phase == Phase::Countdown && self.clock >= 0.0 {
                self.phase = Phase::Racing;
            }
        }
        for i in 0..self.cars.len() {
            if self.cars[i].remote.is_some() {
                self.cars[i].coast(world, DT);
                continue;
            }
            let auto = i > 0 || (self.autopilot && !self.course.pts.is_empty()) || self.prog[i].finish > 0.0;
            let mut inp = if auto { self.drive(i) } else { self.player };
            if self.phase == Phase::Countdown {
                inp = Input { brake: 1.0, ..Input::default() };
            }
            self.cars[i].input = inp;
            self.cars[i].step(world, DT);
            // the ground under a distant car can change when finer tiles arrive: never leave a car buried
            let alt = world.altitude(self.cars[i].pos);
            if alt < 0.05 {
                let c = &mut self.cars[i];
                let up = c.pos.norm();
                c.pos += up * (0.35 - alt);
                let vz = c.vel.dot(up);
                if vz < 0.0 {
                    c.vel -= up * vz;
                }
            }
            if self.phase == Phase::Racing {
                self.track(world, i);
            }
        }
        for i in 0..self.cars.len() {
            let (a, b) = self.cars.split_at_mut(i + 1);
            for c in b {
                a[i].against(c);
            }
        }
    }

    fn track(&mut self, world: &World, i: usize) {
        let (s, off, idx) = self.course.project(self.cars[i].pos, self.prog[i].idx, 10);
        let total = self.course.total;
        let along = self.course.at(s).1;
        let (vel, fwd) = (self.cars[i].vel, self.cars[i].forward());
        let p = &mut self.prog[i];
        p.off = off;
        // progress only counts near the course, so nobody gains by cutting across
        if off < 90.0 {
            let ds = s - p.s;
            (p.idx, p.s) = (idx, s);
            if self.course.closed && ds < -0.5 * total {
                p.lap += 1;
                if p.lap > 0 {
                    p.last_lap = self.clock - p.lap_start;
                    if p.best_lap == 0.0 || p.last_lap < p.best_lap {
                        p.best_lap = p.last_lap;
                    }
                }
                p.lap_start = self.clock;
                if p.lap >= self.laps && p.finish == 0.0 {
                    p.finish = self.clock;
                }
            } else if self.course.closed && ds > 0.5 * total {
                p.lap -= 1;
            } else if !self.course.closed && s > total - 12.0 && p.finish == 0.0 {
                p.finish = self.clock;
                p.last_lap = self.clock;
                p.best_lap = self.clock;
            }
        }
        p.wrong_way = if vel.dot(along) < -3.0 && fwd.dot(along) < -0.2 { p.wrong_way + DT } else { 0.0 };
        if i > 0 || self.autopilot || p.finish > 0.0 {
            let done = !self.course.closed && p.finish > 0.0;
            p.stuck = if vel.len() < 1.5 && !done { p.stuck + DT } else { (p.stuck - DT).max(0.0) };
            p.lost = if off > 28.0 && !done { p.lost + DT } else { 0.0 };
            if p.stuck > 3.0 || self.cars[i].flipped > 1.0 || p.lost > 3.5 {
                self.respawn(world, i);
            }
        }
    }

    /// Pure pursuit of the racing line at the pace it allows.
    fn drive(&self, i: usize) -> Input {
        let (c, p) = (&self.cars[i], &self.prog[i]);
        if !self.course.closed && p.finish > 0.0 {
            return Input { brake: 1.0, ..Input::default() };
        }
        let v = c.vel.len();
        let up = c.pos.norm();
        let mut lane = p.lane;
        // move over for a slower car ahead
        for (j, o) in self.cars.iter().enumerate() {
            let d = o.pos - c.pos;
            if j != i && d.len() < 16.0 + v * 0.3 && d.dot(c.forward()) > 0.0 && o.vel.len() < v + 1.0 {
                let right = c.forward().cross(up);
                let side = d.dot(right);
                if side.abs() < 3.0 {
                    lane += if side > 0.0 { -3.4 } else { 3.4 };
                }
            }
        }
        let look = 7.0 + v * 0.62;
        let (q, d) = self.course.at(p.s + look);
        let right = d.cross(q.norm()).norm();
        let to = (q + right * lane.clamp(-5.0, 5.0) - c.pos).reject(up);
        let f = c.forward().reject(up).norm();
        let ang = f.cross(up).dot(to.norm()).atan2(f.dot(to.norm()));
        let lock = (0.58 / (1.0 + (v / 17.0).powf(1.35))).max(0.055);
        let need = (2.0 * 3.0 * ang.sin() / to.len().max(4.0)).atan();
        let steer = (need / lock * 1.25).clamp(-1.0, 1.0);
        // opponents ease off a little when far ahead of the leading person and push when behind
        let people = std::iter::once(0).chain(self.rivals + 1..self.cars.len());
        let gap = if i > 0 { self.covered(i) - people.map(|j| self.covered(j)).fold(f64::MIN, f64::max) } else { 0.0 };
        let mood = 1.0 - (gap / 900.0).clamp(-0.10, 0.16);
        let want = self.course.pace_at(p.s + v * 0.35) * p.skill * if i > 0 { mood } else { 1.0 };
        let turning = 1.0 - 0.45 * steer.abs();
        Input {
            throttle: if v < want { turning * ((want - v) * 0.5).clamp(0.25, 1.0) } else { 0.0 },
            brake: ((v - want * 1.08) * 0.18).clamp(0.0, 1.0),
            steer,
            handbrake: false,
            boost: v < want * 0.8 && steer.abs() < 0.25 && c.boost > 0.5 && v > 12.0,
        }
    }
}

/// Room for the grid before the line of a point-to-point stage.
pub const START_RUN: f64 = 60.0;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dem::*;
    use crate::mesh::*;
    use crate::route;

    fn base() -> Dem {
        let mut d = Dem::new();
        let raw = vec![0u8; (LEVELS[9].0 * LEVELS[9].1 * 2) as usize];
        let mut b = vec![0u8; 8];
        b.extend(miniz_oxide::deflate::compress_to_vec_zlib(&raw, 1));
        d.set_base(&b);
        d
    }

    /// The dirt track the page lays along a circuit.
    fn graded(dem: &Dem, line: &[V3]) -> crate::edits::Edits {
        let h = route::grade(dem, line, true);
        let mut v = vec![4.0, 1.0 + 4.0 * (line.len() + 1) as f64, 9.0];
        for i in 0..=line.len() {
            let (d, h) = (line[i % line.len()].norm(), h[i % line.len()]);
            v.extend([d.x, d.y, d.z, h]);
        }
        crate::edits::Edits::parse(&v)
    }

    /// A full race on generated ground: relief, craters, ripples and rocks included.
    #[test]
    fn opponents_finish_a_circuit() {
        let mut dem = base();
        let start = dir_from_latlon(-3.7535, -61.94);
        let line = route::circuit(&mut dem, start, 420.0, 5).unwrap();
        let mut w = World::default();
        let mut keys = std::collections::HashSet::new();
        for p in &line {
            for l in [14u8, 16] {
                let c = Key::at(to_face(*p), l);
                for dy in 0..3 {
                    for dx in 0..3 {
                        keys.insert(Key { x: c.x + dx - 1, y: c.y + dy - 1, ..c });
                    }
                }
            }
        }
        w.set_clear(&line, 7.0);
        let track = graded(&dem, &line);
        for k in keys {
            let m = build(k, &mut dem, v3(0.0, 0.0, 1.0), &track);
            w.insert(k, m.heights, m.center, &m.rocks);
        }
        let mut r = Race::new();
        r.autopilot = true;
        r.start(&w, Course::new(line, true), 1, 3, 0.95, 1, 0);
        let mut t = 0.0;
        while t < 400.0 && r.prog.iter().any(|p| p.finish == 0.0) {
            r.advance(&w, 1.0 / 60.0);
            t += 1.0 / 60.0;
            for c in &r.cars {
                assert!(c.pos.x.is_finite());
                assert!(w.altitude(c.pos) < 60.0);
            }
        }
        let times: Vec<f64> = r.prog.iter().map(|p| p.finish).collect();
        println!("length {:.0} m, times {times:?}", r.course.total);
        assert!(times.iter().all(|t| *t > 0.0), "{times:?}");
        let mean = r.course.total / times[0];
        assert!(mean > 9.0, "slow: {mean} m/s");
        let mut order: Vec<usize> = (0..4).map(|i| r.position(i)).collect();
        order.sort();
        assert_eq!(order, [1, 2, 3, 4]);
    }

    /// Two machines, one race: each simulates its own car and hears of the other's 20 times a second, 80 ms late.
    #[test]
    fn two_machines_agree() {
        let mut dem = base();
        let line = route::sprint(&mut dem, dir_from_latlon(4.0, 10.0), 2000.0, 2).unwrap();
        let mut w = World::default();
        for f in 0..6 {
            w.insert(Key { face: f, level: 0, x: 0, y: 0 }, vec![0.0; NV * NV], V3::ZERO, &[]);
        }
        let mut m: Vec<Race> = (0..2)
            .map(|me| {
                let mut r = Race::new();
                r.autopilot = true;
                r.start(&w, Course::new(line.clone(), false), 1, 1, 0.9, 1, me);
                r
            })
            .collect();
        m[1].cars[1].set_remote(&w, true); // the first machine drives the opponent
        assert!((m[0].cars[0].pos - m[1].cars[0].pos).len() > 3.0, "both on one grid slot");
        let mut post: Vec<(usize, usize, usize, Vec<f64>)> = Vec::new(); // due at step, to, car, report
        for step in 0..60 * 14 {
            for r in &mut m {
                r.advance(&w, 1.0 / 60.0);
            }
            if step % 3 == 0 {
                post.push((step + 5, 1, 2, m[0].report(&w, 0)));
                post.push((step + 5, 1, 1, m[0].report(&w, 1)));
                post.push((step + 5, 0, 2, m[1].report(&w, 0)));
            }
            for (_, to, car, v) in post.iter().filter(|p| p.0 == step) {
                assert!(m[*to].heed(*car, v, 5.0 / 60.0));
            }
            if step > 60 {
                for (a, b, car) in [(0, 1, 2), (1, 0, 2)] {
                    let d = (m[a].cars[car].pos - m[b].cars[0].pos).len();
                    assert!(d < 1.0, "step {step}: {d:.2} m apart at {:.0} m/s", m[b].cars[0].vel.len());
                }
                assert!((m[1].cars[1].pos - m[0].cars[1].pos).len() < 1.0);
            }
        }
        assert!(m[0].cars[0].vel.len() > 15.0);
        for (a, b) in [(0, 2), (2, 0), (1, 1)] {
            assert_eq!(m[0].position(a), m[1].position(b));
        }
        // nonsense is refused, and leaving takes only people away
        let good = m[0].report(&w, 0);
        let mut bad = good.clone();
        bad[4] = f64::NAN;
        assert!(!m[1].heed(2, &bad, 0.0) && !m[1].heed(9, &good, 0.0));
        m[1].leave(1);
        assert_eq!(m[1].cars.len(), 3);
        m[1].leave(2);
        assert_eq!(m[1].cars.len(), 2);
        // the other machine takes the opponent over where it is
        let was = m[1].cars[1].pos;
        m[1].cars[1].set_remote(&w, false);
        m[1].advance(&w, 1.0 / 60.0);
        assert!((m[1].cars[1].pos - was).len() < 1.5);
    }

    /// `cargo test --release pace -- --ignored --nocapture` prints how opponents fare over several courses.
    #[test]
    #[ignore]
    fn pace_report() {
        for seed in 1..=6u32 {
            let mut dem = base();
            let start = dir_from_latlon(-3.7535 + seed as f64 * 3.0, -61.94 + seed as f64 * 11.0);
            let line = route::circuit(&mut dem, start, 640.0, seed).unwrap();
            let mut w = World::default();
            let mut keys = std::collections::HashSet::new();
            for p in &line {
                for l in [14u8, 16, 17] {
                    let c = Key::at(to_face(*p), l);
                    for dy in 0..3 {
                        for dx in 0..3 {
                            keys.insert(Key { x: c.x + dx - 1, y: c.y + dy - 1, ..c });
                        }
                    }
                }
            }
            w.set_clear(&line, 6.5);
            let track = graded(&dem, &line);
            for k in keys {
                let m = build(k, &mut dem, v3(0.0, 0.0, 1.0), &track);
                w.insert(k, m.heights, m.center, &m.rocks);
            }
            for skill in [0.78, 0.92, 1.06] {
                let mut r = Race::new();
                r.autopilot = true;
                r.start(&w, Course::new(line.clone(), true), 1, 3, skill, 1, 0);
                let (mut t, mut top, mut resets, mut air, mut off) = (0.0, 0f64, 0, 0.0, 0f64);
                let mut last: Vec<V3> = r.cars.iter().map(|c| c.pos).collect();
                while t < 400.0 && r.prog.iter().any(|p| p.finish == 0.0) {
                    r.advance(&w, 1.0 / 60.0);
                    t += 1.0 / 60.0;
                    for (i, c) in r.cars.iter().enumerate() {
                        top = top.max(c.vel.len());
                        resets += ((c.pos - last[i]).len() > 4.0) as i32;
                        last[i] = c.pos;
                        if i > 0 {
                            air += (c.air > 0.0) as i32 as f64 / 180.0;
                            off = off.max(r.prog[i].off);
                        }
                    }
                }
                let v: Vec<String> = r.prog.iter().map(|p| format!("{:.0}", r.course.total / p.finish * 3.6)).collect();
                println!("seed {seed} skill {skill}: {:.0} m, mean km/h {v:?}, top {:.0}, resets {resets}, air {air:.1} s, widest {off:.0} m", r.course.total, top * 3.6);
            }
        }
    }

    #[test]
    fn start_grid_faces_down_the_course_and_waits() {
        let mut dem = base();
        let start = dir_from_latlon(4.0, 10.0);
        let line = route::sprint(&mut dem, start, 2000.0, 2).unwrap();
        let mut w = World::default();
        for f in 0..6 {
            let k = Key { face: f, level: 0, x: 0, y: 0 };
            w.insert(k, vec![0.0; NV * NV], V3::ZERO, &[]);
        }
        let mut r = Race::new();
        r.start(&w, Course::new(line, false), 1, 3, 0.9, 1, 0);
        let p0 = r.cars[0].pos;
        for _ in 0..180 {
            r.advance(&w, 1.0 / 60.0);
        }
        assert_eq!(r.phase, Phase::Countdown);
        assert!((r.cars[0].pos - p0).len() < 0.4);
        assert!(r.covered(0) < 0.0);
        let (_, d) = r.course.at(r.prog[0].s);
        assert!(r.cars[0].forward().dot(d) > 0.99);
        assert_eq!(r.position(0), 4);
    }
}
