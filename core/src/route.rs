//! Finds drivable lines over real terrain: an A* search on the elevation model that trades distance against slope,
//! then smoothing. Builds circuits and sprints anywhere on the planet.

use crate::dem::*;
use crate::geo::*;
use crate::noise::Rng;
use std::cmp::Ordering;
use std::collections::BinaryHeap;

/// A square search area on the tangent plane at `up`.
pub struct Area {
    up: V3,
    east: V3,
    north: V3,
    half: f64,
    cell: f64,
    n: usize,
}

struct Field {
    h: Vec<f32>,
    cost: Vec<f32>,
}

const MAX_CELLS: usize = 380;

impl Area {
    pub fn new(center: V3, half: f64, cell: f64) -> Area {
        let up = center.norm();
        let (east, north) = east_north(up);
        let cell = cell.max(2.0 * half / MAX_CELLS as f64);
        Area { up, east, north, half, cell, n: (2.0 * half / cell).ceil() as usize + 1 }
    }
    /// An area holding every point with `margin` metres around.
    pub fn around(pts: &[V3], margin: f64, cell: f64) -> Area {
        let c = pts.iter().fold(V3::ZERO, |a, p| a + p.norm()).norm();
        let r = pts.iter().map(|p| (p.norm() - c).len() * R).fold(0.0, f64::max);
        Area::new(c, r + margin, cell)
    }
    fn level(&self) -> usize {
        ((self.cell / 18.0).max(1.0).log2().floor() as usize).min(BASE_LEVEL)
    }
    fn dir(&self, i: f64, j: f64) -> V3 {
        (self.up * R + self.east * (i * self.cell - self.half) + self.north * (j * self.cell - self.half)).norm()
    }
    fn index(&self, p: V3) -> (usize, usize) {
        let d = p.norm();
        let k = R / d.dot(self.up).max(1e-6);
        let q = |a: V3| (((d.dot(a) * k + self.half) / self.cell).round().max(0.0) as usize).min(self.n - 1);
        (q(self.east), q(self.north))
    }
    fn bounds(&self) -> ((f64, f64), (f64, f64)) {
        let (_, lc) = latlon(self.up);
        let (mut la, mut lo) = ((90.0f64, -90.0f64), (1e9f64, -1e9f64));
        let m = (self.n - 1) as f64;
        for k in 0..=16 {
            let t = k as f64 / 16.0 * m;
            for (i, j) in [(t, 0.0), (t, m), (0.0, t), (m, t)] {
                let (a, b) = latlon(self.dir(i, j));
                let b = b + ((lc - b) / 360.0).round() * 360.0;
                la = (la.0.min(a), la.1.max(a));
                lo = (lo.0.min(b), lo.1.max(b));
            }
        }
        if (90.0 - latlon(self.up).0.abs()).to_radians() * R < self.half * 1.5 {
            lo = (lc - 180.0, lc + 180.0);
            if self.up.z > 0.0 { la.1 = 90.0 } else { la.0 = -90.0 }
        }
        (la, lo)
    }
    pub fn needs(&self) -> Vec<TileId> {
        let (la, lo) = self.bounds();
        Dem::tiles_for(Dem::level_for(self.level(), la, lo), la, lo)
    }
    fn field(&self, dem: &mut Dem) -> Field {
        let (la, lo) = self.bounds();
        let w = dem.window(Dem::level_for(self.level(), la, lo), la, lo);
        let (_, lc) = latlon(self.up);
        let n = self.n;
        let mut h = Vec::with_capacity(n * n);
        for j in 0..n {
            for i in 0..n {
                let (a, b) = latlon(self.dir(i as f64, j as f64));
                h.push(w.cubic(a, b + ((lc - b) / 360.0).round() * 360.0) as f32);
            }
        }
        let mut cost = vec![0f32; n * n];
        for j in 0..n {
            for i in 0..n {
                let (i0, i1, j0, j1) = (i.max(1) - 1, (i + 1).min(n - 1), j.max(1) - 1, (j + 1).min(n - 1));
                let gx = (h[j * n + i1] - h[j * n + i0]) as f64 / ((i1 - i0) as f64 * self.cell);
                let gy = (h[j1 * n + i] - h[j0 * n + i]) as f64 / ((j1 - j0) as f64 * self.cell);
                let g = (gx * gx + gy * gy).sqrt();
                // gentle to ~10 %, costly by 25 %, all but closed above 45 %
                let mut c = 1.0 + (g / 0.13).powi(2);
                if g > 0.30 {
                    c += (g - 0.30) * 260.0;
                }
                let edge = i.min(j).min(n - 1 - i).min(n - 1 - j) as f64;
                if edge < 3.0 {
                    c += 30.0 * (3.0 - edge);
                }
                cost[j * n + i] = c as f32;
            }
        }
        Field { h, cost }
    }
}

#[derive(PartialEq)]
struct Open(f32, u32);
impl Eq for Open {}
impl Ord for Open {
    fn cmp(&self, o: &Open) -> Ordering {
        o.0.total_cmp(&self.0)
    }
}
impl PartialOrd for Open {
    fn partial_cmp(&self, o: &Open) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}

const STEPS: [(i32, i32); 16] =
    [(1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1), (2, 1), (1, 2), (-1, 2), (-2, 1), (-2, -1), (-1, -2), (1, -2), (2, -1)];

fn astar(f: &Field, n: usize, cell: f64, a: (usize, usize), b: (usize, usize)) -> Option<(Vec<(usize, usize)>, f32)> {
    let id = |p: (usize, usize)| p.1 * n + p.0;
    let mut g = vec![f32::MAX; n * n];
    let mut from = vec![u32::MAX; n * n];
    let mut open = BinaryHeap::new();
    let est = |i: usize| (((i % n) as f32 - b.0 as f32).powi(2) + ((i / n) as f32 - b.1 as f32).powi(2)).sqrt();
    g[id(a)] = 0.0;
    open.push(Open(est(id(a)), id(a) as u32));
    while let Some(Open(fc, k)) = open.pop() {
        let k = k as usize;
        if k == id(b) {
            let mut path = vec![b];
            let mut k = k;
            while from[k] != u32::MAX {
                k = from[k] as usize;
                path.push((k % n, k / n));
            }
            path.reverse();
            return Some((path, g[id(b)]));
        }
        if fc > g[k] + est(k) + 1e-3 {
            continue;
        }
        let (x, y) = ((k % n) as i32, (k / n) as i32);
        for (dx, dy) in STEPS {
            let (nx, ny) = (x + dx, y + dy);
            if nx < 0 || ny < 0 || nx >= n as i32 || ny >= n as i32 {
                continue;
            }
            let m = ny as usize * n + nx as usize;
            let len = ((dx * dx + dy * dy) as f32).sqrt();
            let climb = (f.h[m] - f.h[k]).abs() / (len * cell as f32);
            let c = g[k] + len * (0.5 * (f.cost[k] + f.cost[m]) + (climb / 0.12).powi(2));
            if c < g[m] {
                g[m] = c;
                from[m] = k as u32;
                open.push(Open(c + est(m), m as u32));
            }
        }
    }
    None
}

/// Evenly spaced points along a line, `step` metres apart, after `passes` of smoothing.
pub fn smooth(pts: &[V3], closed: bool, passes: usize, step: f64) -> Vec<V3> {
    let mut p = resample(pts, closed, step * 2.0);
    let n = p.len();
    if n < 4 {
        return p;
    }
    for _ in 0..passes {
        let q = p.clone();
        for i in 0..n {
            if !closed && (i == 0 || i == n - 1) {
                continue;
            }
            p[i] = (q[(i + n - 1) % n] + q[i] * 2.0 + q[(i + 1) % n]) * 0.25;
        }
    }
    resample(&p, closed, step)
}

fn resample(p: &[V3], closed: bool, step: f64) -> Vec<V3> {
    let mut v = p.to_vec();
    if closed {
        v.push(p[0]);
    }
    let total: f64 = v.windows(2).map(|w| (w[1] - w[0]).len()).sum();
    let n = (total / step).round().max(3.0) as usize;
    let d = total / n as f64;
    let mut out = Vec::with_capacity(n + 1);
    let (mut acc, mut next) = (0.0, 0.0);
    for w in v.windows(2) {
        let l = (w[1] - w[0]).len();
        while l > 0.0 && next <= acc + l + 1e-9 && out.len() < n {
            out.push(w[0].lerp(w[1], ((next - acc) / l).min(1.0)));
            next += d;
        }
        acc += l;
    }
    if !closed {
        out.push(v[v.len() - 1]);
    }
    out
}

/// Best line through `pts` in order.
pub fn legs(dem: &mut Dem, area: &Area, pts: &[V3]) -> Option<Vec<V3>> {
    let f = area.field(dem);
    let mut out: Vec<V3> = vec![pts[0].norm() * R];
    for w in pts.windows(2) {
        let (path, _) = astar(&f, area.n, area.cell, area.index(w[0]), area.index(w[1]))?;
        if path.len() > 2 {
            out.extend(path[1..path.len() - 1].iter().map(|&(i, j)| area.dir(i as f64, j as f64) * R));
        }
        out.push(w[1].norm() * R);
    }
    Some(out)
}

pub fn circuit_area(start: V3, radius: f64) -> Area {
    Area::new(start, radius * 3.3, 20.0)
}

/// A closed loop that passes the gentlest ground near `start`.
pub fn circuit(dem: &mut Dem, start: V3, radius: f64, seed: u32) -> Option<Vec<V3>> {
    let area = circuit_area(start, radius);
    let mut f = area.field(dem);
    let n = area.n;
    let mut rng = Rng::new(seed.wrapping_mul(2654435761) ^ 0x5bd1e995);
    rng.next();
    let cells = |m: f64| m / area.cell;
    let best_near = |f: &Field, x: f64, y: f64, r: f64| -> (usize, usize) {
        let (mut best, mut at) = (f32::MAX, (0, 0));
        let r = r.max(1.0) as i64;
        for dy in -r..=r {
            for dx in -r..=r {
                let i = (x as i64 + dx).clamp(4, n as i64 - 5) as usize;
                let j = (y as i64 + dy).clamp(4, n as i64 - 5) as usize;
                let c = f.cost[j * n + i] * (1.0 + 0.5 * ((dx * dx + dy * dy) as f32).sqrt() / r as f32);
                if c < best {
                    (best, at) = (c, (i, j));
                }
            }
        }
        at
    };
    // lay the ring on the side of the start with the gentlest ground
    let mid = (n / 2) as f64;
    let turn = rng.range(0.0, std::f64::consts::TAU);
    let ring = |f: &Field, k: usize| {
        let a = turn + k as f64 * std::f64::consts::TAU / 12.0;
        let (cx, cy) = (mid + a.cos() * cells(radius), mid + a.sin() * cells(radius));
        let mut s = 0.0;
        for i in 0..24 {
            let b = i as f64 * std::f64::consts::TAU / 24.0;
            let (x, y) = (cx + b.cos() * cells(radius), cy + b.sin() * cells(radius));
            s += f.cost[(y as usize).min(n - 1) * n + (x as usize).min(n - 1)].min(60.0);
        }
        (s, a, cx, cy)
    };
    let (_, a0, cx, cy) = (0..12).map(|k| ring(&f, k)).min_by(|a, b| a.0.total_cmp(&b.0))?;
    let count = 7;
    let mut way = vec![best_near(&f, mid, mid, cells(radius * 0.15))];
    for i in 1..count {
        let b = a0 + std::f64::consts::PI + i as f64 * std::f64::consts::TAU / count as f64 + rng.range(-0.16, 0.16);
        let r = cells(radius) * rng.range(0.62, 1.38);
        way.push(best_near(&f, cx + b.cos() * r, cy + b.sin() * r, cells(radius * 0.2)));
    }
    way.push(way[0]);
    let mut line = Vec::new();
    for w in way.windows(2) {
        let (path, _) = astar(&f, n, area.cell, w[0], w[1])?;
        // later legs keep clear of earlier ones, so the track does not run back along itself
        for &(i, j) in &path {
            let r = 4i64;
            for y in (j as i64 - r).max(0)..=(j as i64 + r).min(n as i64 - 1) {
                for x in (i as i64 - r).max(0)..=(i as i64 + r).min(n as i64 - 1) {
                    f.cost[y as usize * n + x as usize] += 1.2;
                }
            }
        }
        line.extend(path[..path.len() - 1].iter().map(|&(i, j)| area.dir(i as f64, j as f64) * R));
    }
    Some(smooth(&line, true, 16, 9.0))
}

pub fn sprint_area(start: V3, length: f64) -> Area {
    Area::new(start, length * 0.95, 24.0)
}

/// The best way out to a point about `length` metres off, in a direction picked by `seed` among the kinder ones.
pub fn sprint(dem: &mut Dem, start: V3, length: f64, seed: u32) -> Option<Vec<V3>> {
    let area = sprint_area(start, length);
    let f = area.field(dem);
    let n = area.n;
    let mid = area.index(start);
    let mut rng = Rng::new(seed.wrapping_mul(2654435761) ^ 0x2545F491);
    let turn = rng.range(0.0, 1.0);
    let mut all: Vec<(f32, Vec<(usize, usize)>)> = Vec::new();
    for k in 0..8 {
        let a = (k as f64 + turn) * std::f64::consts::TAU / 8.0;
        let r = length * 0.82 / area.cell;
        let b = ((mid.0 as f64 + a.cos() * r) as usize, (mid.1 as f64 + a.sin() * r) as usize);
        if b.0 >= n || b.1 >= n {
            continue;
        }
        if let Some((p, c)) = astar(&f, n, area.cell, mid, b) {
            all.push((c, p));
        }
    }
    all.sort_by(|a, b| a.0.total_cmp(&b.0));
    let ok = all.iter().filter(|p| p.0 < all[0].0 * 1.6).count().clamp(1, 4);
    let (_, p) = all.into_iter().nth((rng.next() * ok as f64) as usize)?;
    let line: Vec<V3> = p.iter().map(|&(i, j)| area.dir(i as f64, j as f64) * R).collect();
    Some(smooth(&line, false, 14, 9.0))
}

/// Heights for a graded track: the terrain under each point, evened out along the way.
pub fn grade(dem: &Dem, line: &[V3], closed: bool) -> Vec<f64> {
    let n = line.len();
    let mut h: Vec<f64> = line
        .iter()
        .map(|p| {
            let (la, lo) = latlon(*p);
            dem.point(0, la, lo)
        })
        .collect();
    for _ in 0..14 {
        let q = h.clone();
        for i in 0..n {
            if closed || (i > 0 && i + 1 < n) {
                h[i] = 0.25 * q[(i + n - 1) % n] + 0.5 * q[i] + 0.25 * q[(i + 1) % n];
            }
        }
    }
    for i in jumps(line) {
        // a kicker: climbs for three points, then drops away
        for (k, up) in [0.45, 1.2, 1.95, 0.4].iter().enumerate() {
            h[(i + k) % n] += up;
        }
    }
    h
}

/// Where a track gets its jumps: at the start of straights long enough to land on.
pub fn jumps(line: &[V3]) -> Vec<usize> {
    let n = line.len();
    let straight = 21; // points of 9 m that must run true
    let mut out: Vec<usize> = Vec::new();
    if n < 90 {
        return out;
    }
    let turn = |i: usize| {
        let (a, b, c) = (line[(i + n - 1) % n], line[i % n], line[(i + 1) % n]);
        (b - a).norm().dot((c - b).norm()).clamp(-1.0, 1.0).acos()
    };
    let mut i = 22; // never on the start
    while i + straight + 8 < n {
        let clear = (i..i + straight).map(turn).sum::<f64>() < 0.20;
        if clear && out.last().is_none_or(|l| i - l > 75) {
            out.push(i);
            i += straight;
        }
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dem() -> Dem {
        let mut d = Dem::new();
        let raw = vec![0u8; (LEVELS[9].0 * LEVELS[9].1 * 2) as usize];
        let mut b = vec![0u8; 8];
        b.extend(miniz_oxide::deflate::compress_to_vec_zlib(&raw, 1));
        d.set_base(&b);
        d
    }

    #[test]
    fn circuit_closes_and_is_even() {
        let mut d = dem();
        for (lat, lon) in [(-3.75, -61.94), (18.4, 77.5), (88.0, 10.0), (0.0, 180.0)] {
            let s = dir_from_latlon(lat, lon);
            let c = circuit(&mut d, s, 700.0, 3).unwrap();
            let n = c.len();
            assert!(n > 250, "{n}");
            for i in 0..n {
                let l = (c[(i + 1) % n] - c[i]).len();
                assert!(l < 12.0, "gap {l} at {i}/{n}");
            }
            assert!(c.iter().map(|p| (*p - s * R).len()).fold(f64::MAX, f64::min) < 200.0);
        }
    }

    #[test]
    fn walls_are_avoided() {
        let area = Area::new(dir_from_latlon(0.0, 0.0), 1000.0, 20.0);
        let n = area.n;
        let mut f = Field { h: vec![0.0; n * n], cost: vec![1.0; n * n] };
        for j in 0..n - 10 {
            f.cost[j * n + n / 2] = 500.0;
        }
        for j in 0..n - 10 {
            f.cost[j * n + n / 2 + 1] = 500.0;
        }
        let (p, _) = astar(&f, n, 20.0, (10, 10), (n - 10, 10)).unwrap();
        assert!(p.iter().any(|q| q.1 >= n - 11));
    }

    #[test]
    fn sprint_reaches_out() {
        let mut d = dem();
        let s = dir_from_latlon(-13.9, -59.2);
        let p = sprint(&mut d, s, 5000.0, 9).unwrap();
        assert!((p[0] - s * R).len() < 40.0);
        assert!((p[p.len() - 1] - s * R).len() > 3000.0);
    }
}
