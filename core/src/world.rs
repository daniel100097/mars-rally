//! The loaded part of Mars on the main thread: which quadtree tiles to draw and fetch, how high the ground is, and
//! the rocks lying on it.

use crate::geo::*;
use crate::mesh::{N, NV, ROCK_F};
use crate::noise::*;
use std::collections::HashMap;

pub struct Rock {
    pub p: V3,
    pub size: f64,
    pub n: V3,
    pub yaw: f32,
    pub variant: u8,
    pub tone: f32,
    pub cleared: bool,
}

/// Something solid that people built.
#[derive(Clone, Debug)]
pub struct Solid {
    /// Middle of the base.
    pub p: V3,
    pub up: V3,
    pub fwd: V3,
    /// Half length along `fwd`, half width; equal and `round` for a drum.
    pub long: f64,
    pub wide: f64,
    pub tall: f64,
    pub round: bool,
}

impl Solid {
    /// Push that frees a ball from this: direction and depth.
    pub fn against(&self, c: V3, r: f64) -> Option<(V3, f64)> {
        let q = c - self.p;
        let (x, y, z) = (q.dot(self.fwd), q.dot(self.fwd.cross(self.up)), q.dot(self.up));
        if z > self.tall + r || z < -4.0 {
            return None;
        }
        let side = self.fwd.cross(self.up);
        if self.round {
            let d = (x * x + y * y).sqrt();
            let depth = self.long + r - d;
            return (depth > 0.0).then(|| (if d > 1e-6 { (self.fwd * x + side * y) * (1.0 / d) } else { self.fwd }, depth));
        }
        let (dx, dy) = (x.abs() - self.long, y.abs() - self.wide);
        if dx > r || dy > r {
            return None;
        }
        if dx > 0.0 && dy > 0.0 {
            let d = (dx * dx + dy * dy).sqrt();
            return (d < r && d > 0.0).then(|| ((self.fwd * (dx * x.signum()) + side * (dy * y.signum())) * (1.0 / d), r - d));
        }
        Some(if dx > dy { (self.fwd * x.signum(), r - dx) } else { (side * y.signum(), r - dy) })
    }
}

struct Tile {
    heights: Vec<f32>,
    rocks: Vec<Rock>,
    min: f64,
    max: f64,
    used: u64,
}

#[derive(Default)]
pub struct World {
    tiles: HashMap<Key, Tile>,
    pending: HashMap<Key, u64>,
    frame: u64,
    pub draw: Vec<f64>,
    pub want: Vec<f64>,
    pub evicted: Vec<f64>,
    /// Places kept free of rocks (the race line), hashed by 32 m cells of planet space.
    clear: HashMap<(i32, i32, i32), Vec<V3>>,
    pub clear_radius: f64,
    rocks_dirty: bool,
    solids: Vec<Solid>,
    /// Traffic: few enough to look through every time.
    pub movers: Vec<Solid>,
    paved: HashMap<(i32, i32, i32), Vec<(V3, f64)>>,
    solid_cells: HashMap<(i32, i32, i32), Vec<u32>>,
}

/// What the traversal is steering by.
pub struct View {
    pub cam: V3,
    pub focus: V3,
    pub forward: V3,
    pub detail: f64,
    pub max_level: u8,
}

const CLEAR_CELL: f64 = 32.0;

impl World {
    pub fn insert(&mut self, key: Key, heights: Vec<f32>, center: V3, rocks: &[f32]) {
        let (mut min, mut max) = (f64::MAX, f64::MIN);
        for &h in &heights {
            min = min.min(h as f64);
            max = max.max(h as f64);
        }
        let rocks = rocks
            .chunks_exact(ROCK_F)
            .map(|r| {
                let f = |i: usize| r[i] as f64;
                let p = center + v3(f(0), f(1), f(2));
                Rock { p, size: f(3), n: v3(f(4), f(5), f(6)), yaw: r[7], variant: r[8] as u8, tone: r[9], cleared: self.is_clear(p, f(3)) }
            })
            .collect::<Vec<_>>();
        self.rocks_dirty |= !rocks.is_empty();
        self.pending.remove(&key);
        self.tiles.insert(key, Tile { heights, rocks, min, max, used: self.frame });
    }

    /// A tile that could not be built: ask again later.
    pub fn fail(&mut self, key: Key) {
        self.pending.remove(&key);
    }

    pub fn len(&self) -> usize {
        self.tiles.len()
    }

    /// Forget everything except the coarse planet (used when the sun moves).
    pub fn reset_from(&mut self, level: u8) {
        let gone: Vec<Key> = self.tiles.keys().filter(|k| k.level >= level).copied().collect();
        for k in gone {
            self.tiles.remove(&k);
            self.evicted.push(k.pack());
        }
        self.pending.clear();
        self.rocks_dirty = true;
    }

    fn distance(key: Key, from: V3, min: f64, max: f64) -> f64 {
        let (u, v, s) = key.uv();
        let r = from.len();
        let d = from * (1.0 / r);
        let f = to_face_on(d, key.face);
        // on the far side of the planet the projection flips; the tile's middle is near enough there
        let near = if d.dot(key.center_dir()) > 0.1 || key.level == 0 {
            face_dir(FaceUv { face: key.face, u: f.u.clamp(u, u + s), v: f.v.clamp(v, v + s) })
        } else {
            key.center_dir()
        };
        (from - near * (r - R).clamp(min, max).max(-R * 0.01).mul_add(1.0, R)).len()
    }

    pub fn select(&mut self, view: &View, budget: usize) {
        self.frame += 1;
        self.draw.clear();
        self.want.clear();
        let mut want: Vec<(f64, Key)> = Vec::new();
        let mut stack: Vec<(Key, bool, f64, f64)> = (0..6).map(|f| (Key { face: f, level: 0, x: 0, y: 0 }, true, -8000.0, 21000.0)).collect();
        while let Some((key, visible, mut min, mut max)) = stack.pop() {
            let ready = if let Some(t) = self.tiles.get_mut(&key) {
                t.used = self.frame;
                (min, max) = (t.min, t.max);
                true
            } else {
                false
            };
            let size = key.size();
            let (dc, df) = (Self::distance(key, view.cam, min, max), Self::distance(key, view.focus, min, max));
            let dist = dc.min(df);
            if !ready {
                let to = (key.center_dir() * R - view.cam).norm();
                let behind = if dc < size { 0.0 } else { 0.8 * (1.0 - to.dot(view.forward)) };
                want.push((dist / size * (1.0 + behind) + key.level as f64 * 0.04, key));
            }
            // over the horizon: neither it nor anything inside it can be seen
            if key.level > 1 && self.hidden(key, view.cam, max, size) {
                continue;
            }
            if key.level < view.max_level && dist < view.detail * size {
                let kids = [0, 1, 2, 3].map(|i| key.child(i));
                let all = ready && kids.iter().all(|k| self.tiles.contains_key(k));
                if ready && visible && !all {
                    self.draw.push(key.pack());
                }
                for k in kids {
                    stack.push((k, visible && all, min, max));
                }
            } else if ready && visible {
                self.draw.push(key.pack());
            }
        }
        want.sort_by(|a, b| a.0.total_cmp(&b.0));
        for (_, k) in want {
            if self.pending.len() >= budget {
                break;
            }
            if self.pending.contains_key(&k) {
                continue;
            }
            self.pending.insert(k, self.frame);
            self.want.push(k.pack());
        }
    }

    fn hidden(&self, key: Key, cam: V3, max: f64, size: f64) -> bool {
        let r = cam.len();
        // the planet's smooth bulk, a little under the lowest ground, is what hides things
        let occ = R - 8300.0;
        if r <= occ {
            return false;
        }
        let reach = (r * r - occ * occ).sqrt() + ((R + max).powi(2) - occ * occ).max(0.0).sqrt();
        (key.center_dir() * R - cam).len() - size * 0.75 > reach
    }

    pub fn evict(&mut self, keep: usize) {
        if self.tiles.len() <= keep {
            return;
        }
        let mut v: Vec<(u64, Key)> = self.tiles.iter().filter(|(k, t)| k.level > 2 && t.used + 60 < self.frame).map(|(k, t)| (t.used, *k)).collect();
        v.sort();
        let n = (self.tiles.len() - keep).min(v.len());
        for (_, k) in v.into_iter().take(n) {
            if let Some(t) = self.tiles.remove(&k) {
                self.rocks_dirty |= !t.rocks.is_empty();
            }
            self.evicted.push(k.pack());
        }
    }

    /// Height of the drawn ground under a point (any length) and the level of the tile it came from.
    pub fn ground(&self, p: V3) -> Option<(f64, u8)> {
        let f = to_face(p);
        let mut key = Key::at(f, 17);
        loop {
            if let Some(t) = self.tiles.get(&key) {
                let (u, v, s) = key.uv();
                let x = ((f.u - u) / s * N as f64).clamp(0.0, N as f64 - 1e-9);
                let y = ((f.v - v) / s * N as f64).clamp(0.0, N as f64 - 1e-9);
                let (i, j) = (x as usize, y as usize);
                let (x, y) = (x - i as f64, y - j as f64);
                let h = |i: usize, j: usize| t.heights[j * NV + i] as f64;
                let (a, d) = (h(i, j), h(i + 1, j + 1));
                let z = if x >= y {
                    let b = h(i + 1, j);
                    a + (b - a) * x + (d - b) * y
                } else {
                    let c = h(i, j + 1);
                    a + (c - a) * y + (d - c) * x
                };
                return Some((z, key.level));
            }
            if key.level == 0 {
                return None;
            }
            key = key.parent();
        }
    }

    /// Height above the ground.
    pub fn altitude(&self, p: V3) -> f64 {
        p.len() - R - self.ground(p).map_or(0.0, |g| g.0)
    }

    /// Ground normal over a baseline of `e` metres, under a point of any length.
    pub fn normal(&self, p: V3, e: f64) -> V3 {
        let up = p.norm();
        let p = up * R;
        let (east, north) = east_north(up);
        let h = |d: V3| self.ground(p + d * e).map_or(0.0, |g| g.0);
        let (dx, dy) = ((h(east) - h(-east)) / (2.0 * e), (h(north) - h(-north)) / (2.0 * e));
        (up - east * dx - north * dy).norm()
    }

    /// Whether a spot was graded for a road or a building (told by the paved cells the page sends).
    fn is_paved(&self, dir: V3) -> bool {
        !self.paved.is_empty() && {
            let p = dir * R;
            self.paved.get(&Self::cell(p)).is_some_and(|v| v.iter().any(|(q, r)| (*q - p).len() < *r + 2.5))
        }
    }

    /// Discs (centre on the sphere, radius) where no pebbles lie.
    pub fn set_paved(&mut self, discs: &[(V3, f64)]) {
        self.paved.clear();
        for (p, r) in discs {
            let n = ((r + 3.0) / CLEAR_CELL).ceil() as i32;
            let (x, y, z) = Self::cell(*p);
            for a in x - n..=x + n {
                for b in y - n..=y + n {
                    for c in z - n..=z + n {
                        self.paved.entry((a, b, c)).or_default().push((*p, *r));
                    }
                }
            }
        }
        self.rocks_dirty = true;
    }

    pub fn set_clear(&mut self, line: &[V3], radius: f64) {
        self.clear.clear();
        self.clear_radius = radius;
        for p in line {
            self.clear.entry(Self::cell(*p)).or_default().push(*p);
        }
        let mut tiles = std::mem::take(&mut self.tiles);
        for t in tiles.values_mut() {
            for r in &mut t.rocks {
                r.cleared = self.is_clear(r.p, r.size);
            }
        }
        self.tiles = tiles;
        self.rocks_dirty = true;
    }

    fn cell(p: V3) -> (i32, i32, i32) {
        let q = |v: f64| (v / CLEAR_CELL).floor() as i32;
        (q(p.x), q(p.y), q(p.z))
    }

    fn is_clear(&self, p: V3, size: f64) -> bool {
        if self.clear.is_empty() || size < 0.12 {
            return false;
        }
        let (x, y, z) = Self::cell(p);
        for a in x - 1..=x + 1 {
            for b in y - 1..=y + 1 {
                for c in z - 1..=z + 1 {
                    if let Some(v) = self.clear.get(&(a, b, c)) {
                        if v.iter().any(|q| (*q - p).len() < self.clear_radius + size) {
                            return true;
                        }
                    }
                }
            }
        }
        false
    }

    pub fn rocks_near(&self, p: V3, reach: f64, min_size: f64, out: &mut Vec<(V3, f64)>) {
        out.clear();
        let f = to_face(p);
        for level in [14u8, 16, 17] {
            let c = Key::at(f, level);
            let n = 1i64 << level;
            for dy in -1..=1 {
                for dx in -1..=1 {
                    let (x, y) = (c.x as i64 + dx, c.y as i64 + dy);
                    if x < 0 || y < 0 || x >= n || y >= n {
                        continue;
                    }
                    if let Some(t) = self.tiles.get(&Key { x: x as u32, y: y as u32, ..c }) {
                        out.extend(t.rocks.iter().filter(|r| !r.cleared && r.size > min_size && (r.p - p).len() < reach + r.size).map(|r| (r.p, r.size)));
                    }
                }
            }
        }
    }

    pub fn set_solids(&mut self, list: Vec<Solid>) {
        self.solid_cells.clear();
        for (i, s) in list.iter().enumerate() {
            let r = s.long.max(s.wide) * 1.42 + 6.0;
            let n = (r / CLEAR_CELL).ceil() as i32;
            let (x, y, z) = Self::cell(s.p);
            for a in x - n..=x + n {
                for b in y - n..=y + n {
                    for c in z - n..=z + n {
                        self.solid_cells.entry((a, b, c)).or_default().push(i as u32);
                    }
                }
            }
        }
        self.solids = list;
    }

    pub fn solids_near(&self, p: V3) -> impl Iterator<Item = &Solid> {
        self.solid_cells
            .get(&Self::cell(p))
            .into_iter()
            .flatten()
            .map(|&i| &self.solids[i as usize])
            .chain(self.movers.iter().filter(move |m| (m.p - p).len() < 14.0))
    }

    pub fn take_rocks_dirty(&mut self) -> bool {
        std::mem::replace(&mut self.rocks_dirty, false)
    }

    /// Instances for every rock in sight, sorted into variant x level-of-detail buckets.
    /// Each is 12 floats: position from `origin` (3), size, quaternion (4), tone, fade distance, variant, dust.
    pub fn fill_rocks(&self, origin: V3, quality: f64, pebbles: f64, buckets: &mut [Vec<f32>]) {
        for b in buckets.iter_mut() {
            b.clear();
        }
        // how far each size class is drawn
        let far = [(14u8, 1500.0 * quality), (16, 330.0 * quality), (17, 105.0 * quality)];
        for (k, t) in &self.tiles {
            let Some(&(_, reach)) = far.iter().find(|f| f.0 == k.level) else { continue };
            if t.rocks.is_empty() || (k.center_dir() * origin.len() - origin).len() > reach + k.size() {
                continue;
            }
            for r in &t.rocks {
                let p = r.p - origin;
                let d = p.len();
                if r.cleared || d > reach {
                    continue;
                }
                let px = r.size / d.max(1.0);
                let lod = if px > 0.055 { 0 } else if px > 0.012 { 1 } else { 2 };
                push_rock(&mut buckets[r.variant as usize * 3 + lod], p, r.size, r.n, r.p.norm(), r.yaw as f64, r.tone, reach, r.variant);
            }
        }
        if pebbles > 0.0 {
            self.fill_pebbles(origin, pebbles, buckets);
        }
    }

    /// Hand-sized stones right around the camera, made up on the spot from the place's hash.
    fn fill_pebbles(&self, origin: V3, density: f64, buckets: &mut [Vec<f32>]) {
        let f = to_face(origin);
        let cell = 4.0;
        let reach = 30.0;
        if self.ground(origin).map_or(true, |g| g.1 < 17) || self.altitude(origin) > 25.0 {
            return;
        }
        let (ci, cj) = ((f.u * FACE_M / cell).floor() as i64, (f.v * FACE_M / cell).floor() as i64);
        let n = (reach / cell) as i64;
        for j in cj - n..=cj + n {
            for i in ci - n..=ci + n {
                let mut r = Rng::new(hash(i, j, f.face as i64, 977));
                r.next();
                let mid = face_dir(FaceUv { face: f.face, u: (i as f64 + 0.5) * cell / FACE_M, v: (j as f64 + 0.5) * cell / FACE_M });
                if self.solids_near(mid * origin.len()).any(|s| s.against(mid * s.p.len(), 3.0).is_some()) || self.is_paved(mid) {
                    continue;
                }
                let clump = smoothstep(-0.45, 0.5, fbm(mid * R, 14.0, 2, 63) + 0.4 * grad(mid * R, 90.0, 64));
                for _ in 0..(26.0 * density * (0.12 + clump)) as u32 {
                    let (a, b, q, yaw, var, tone) = (r.next(), r.next(), r.next(), r.next(), r.next(), r.next());
                    let d = face_dir(FaceUv { face: f.face, u: (i as f64 + a) * cell / FACE_M, v: (j as f64 + b) * cell / FACE_M });
                    let Some((h, _)) = self.ground(d) else { continue };
                    let p = d * (R + h) - origin;
                    if p.len() > reach {
                        continue;
                    }
                    let size = 0.014 + 0.05 * q * q * q;
                    let v = (var * 8.0) as u8;
                    let lod = if p.len() < 7.0 && size > 0.03 { 1 } else { 2 };
                    push_rock(&mut buckets[v as usize * 3 + lod], p, size, d, d, yaw * std::f64::consts::TAU, tone as f32, reach, v);
                }
            }
        }
    }
}

fn push_rock(b: &mut Vec<f32>, p: V3, size: f64, n: V3, up: V3, yaw: f64, tone: f32, fade: f64, variant: u8) {
    // rocks settle part way between level and the slope they lie on, sunk a little
    let y = (up * 0.35 + n * 0.65).norm();
    let (e, _) = east_north(y);
    let e2 = y.cross(e);
    let x = e * yaw.cos() + e2 * yaw.sin();
    let q = Quat::from_axes(x, y, x.cross(y));
    let p = p - y * (size * (0.10 + 0.22 * tone as f64));
    b.extend([p.x as f32, p.y as f32, p.z as f32, size as f32, q.v.x as f32, q.v.y as f32, q.v.z as f32, q.w as f32, tone, fade as f32, variant as f32, 0.0]);
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn flat(h: f32) -> Vec<f32> {
        vec![h; NV * NV]
    }

    #[test]
    fn selection_requests_the_chain_and_draws_when_ready() {
        let mut w = World::default();
        let d = dir_from_latlon(-3.7535, -61.94);
        let cam = d * (R + 3.0);
        let view = View { cam, focus: cam, forward: east_north(d).0, detail: 1.7, max_level: 17 };
        let mut rounds = 0;
        loop {
            w.select(&view, 4000);
            if w.want.is_empty() {
                break;
            }
            rounds += 1;
            assert!(rounds < 5, "everything should be asked for at once");
            for k in w.want.clone() {
                w.insert(Key::unpack(k), flat(0.0), V3::ZERO, &[]);
            }
        }
        assert!(w.draw.len() > 150 && w.draw.len() < 900, "{} tiles", w.draw.len());
        assert_eq!(w.ground(cam).unwrap().1, 17);
        // drawn tiles tile the ground: no key is an ancestor of another
        let set: std::collections::HashSet<Key> = w.draw.iter().map(|k| Key::unpack(*k)).collect();
        for k in &set {
            let mut p = *k;
            while p.level > 0 {
                p = p.parent();
                assert!(!set.contains(&p));
            }
        }
    }

    #[test]
    fn whole_globe_view_is_cheap() {
        let mut w = World::default();
        let cam = dir_from_latlon(10.0, 50.0) * (R * 3.5);
        let view = View { cam, focus: cam, forward: -cam.norm(), detail: 2.3, max_level: 17 };
        for _ in 0..8 {
            w.select(&view, 4000);
            for k in w.want.clone() {
                w.insert(Key::unpack(k), flat(0.0), V3::ZERO, &[]);
            }
        }
        assert!(w.draw.len() < 200 && w.draw.len() >= 6, "{}", w.draw.len());
    }
}
