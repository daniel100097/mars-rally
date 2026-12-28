pub mod car;
pub mod dem;
pub mod edits;
pub mod geo;
pub mod imagery;
pub mod mesh;
pub mod noise;
pub mod race;
pub mod route;
pub mod surface;
pub mod world;

use geo::*;
use wasm_bindgen::prelude::*;

fn ids(v: impl IntoIterator<Item = (u8, u32, u32)>) -> Vec<u32> {
    v.into_iter().flat_map(|(l, x, y)| [l as u32, x, y]).collect()
}
fn points(latlon: &[f64]) -> Vec<V3> {
    latlon.chunks_exact(2).map(|p| dir_from_latlon(p[0], p[1])).collect()
}

fn solids(v: &[f64]) -> Vec<world::Solid> {
    v.chunks_exact(10)
        .map(|s| {
            let p = v3(s[0], s[1], s[2]);
            let up = p.norm();
            world::Solid { p, up, fwd: v3(s[3], s[4], s[5]).reject(up).norm(), long: s[6], wide: s[7], tall: s[8], round: s[9] > 0.5 }
        })
        .collect()
}

/// Worker side: elevation tiles in, meshes and routes out.
#[wasm_bindgen]
pub struct Builder {
    dem: dem::Dem,
    sun: V3,
    edits: edits::Edits,
    mesh: Option<mesh::TileMesh>,
}

#[wasm_bindgen]
impl Builder {
    #[wasm_bindgen(constructor)]
    pub fn new(base: &[u8]) -> Result<Builder, String> {
        let mut dem = dem::Dem::new();
        if !dem.set_base(base) {
            return Err("base elevation is damaged".into());
        }
        Ok(Builder { dem, sun: v3(1.0, 0.0, 0.0), edits: Default::default(), mesh: None })
    }
    pub fn set_sun(&mut self, x: f64, y: f64, z: f64) {
        self.sun = v3(x, y, z).norm();
    }
    /// Roads, pads and ramps; see edits.rs for the records.
    pub fn set_edits(&mut self, v: &[f64]) {
        self.edits = edits::Edits::parse(v);
    }
    /// Elevation tiles still to be fetched for a mesh, as flat (level, x, y) triples.
    pub fn needs(&self, key: f64) -> Vec<u32> {
        ids(mesh::needs(Key::unpack(key)).into_iter().filter(|t| !self.dem.has(*t)))
    }
    /// `z` empty marks a tile the source does not have.
    pub fn add(&mut self, level: u8, x: u32, y: u32, z: &[u8]) -> bool {
        self.dem.insert((level, x, y), z)
    }
    pub fn forget(&mut self, level: u8, x: u32, y: u32) {
        self.dem.forget((level, x, y))
    }
    /// Builds a mesh; fetch its parts with the getters below.
    pub fn build(&mut self, key: f64) {
        self.mesh = Some(mesh::build(Key::unpack(key), &mut self.dem, self.sun, &self.edits));
        self.dem.trim();
    }
    pub fn vertices(&mut self) -> Vec<u8> {
        self.mesh.as_mut().map(|m| std::mem::take(&mut m.vertices)).unwrap_or_default()
    }
    pub fn heights(&mut self) -> Vec<f32> {
        self.mesh.as_mut().map(|m| std::mem::take(&mut m.heights)).unwrap_or_default()
    }
    pub fn rocks(&mut self) -> Vec<f32> {
        self.mesh.as_mut().map(|m| std::mem::take(&mut m.rocks)).unwrap_or_default()
    }
    /// Centre x, y, z, bounding radius, lowest and highest point.
    pub fn info(&self) -> Vec<f64> {
        self.mesh.as_ref().map(|m| vec![m.center.x, m.center.y, m.center.z, m.radius, m.min as f64, m.max as f64]).unwrap_or_default()
    }
    pub fn height(&self, lat: f64, lon: f64) -> f64 {
        self.dem.point(0, lat, lon)
    }

    /// Tiles for a course. `kind`: 0 circuit of radius `size`, 1 sprint of length `size`, 2 drive through all points.
    pub fn course_needs(&self, kind: u8, latlon: &[f64], size: f64) -> Vec<u32> {
        let p = points(latlon);
        let area = match kind {
            0 => route::circuit_area(p[0], size),
            1 => route::sprint_area(p[0], size),
            _ => route::Area::around(&p, size, 0.0),
        };
        ids(area.needs().into_iter().filter(|t| !self.dem.has(*t)))
    }
    /// A course as flat (lat, lon, height) triples; empty when there is no way.
    pub fn course(&mut self, kind: u8, latlon: &[f64], size: f64, seed: u32) -> Vec<f64> {
        let p = points(latlon);
        let line = match kind {
            0 => route::circuit(&mut self.dem, p[0], size, seed),
            1 => route::sprint(&mut self.dem, p[0], size, seed),
            _ => {
                let area = route::Area::around(&p, size, 0.0);
                route::legs(&mut self.dem, &area, &p)
            }
        };
        let out = self.finish_line(line.unwrap_or_default(), kind == 0);
        self.dem.trim();
        out
    }
    /// Smooths points joined from several searches into an evenly spaced open line.
    pub fn smooth(&self, latlon: &[f64]) -> Vec<f64> {
        let p: Vec<V3> = points(latlon).into_iter().map(|d| d * R).collect();
        self.finish_line(route::smooth(&p, false, 14, 9.0), false)
    }
}

impl Builder {
    fn finish_line(&self, line: Vec<V3>, closed: bool) -> Vec<f64> {
        let h = route::grade(&self.dem, &line, closed);
        line.iter()
            .zip(h)
            .flat_map(|(p, h)| {
                let (la, lo) = latlon(*p);
                [la, lo, h]
            })
            .collect()
    }
}

/// Worker side: photo tiles in, ground textures out.
#[wasm_bindgen]
#[derive(Default)]
pub struct Photos {
    im: imagery::Imagery,
}

#[wasm_bindgen]
impl Photos {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Photos {
        Photos::default()
    }
    pub fn needs(&self, key: f64) -> Vec<u32> {
        ids(self.im.needs(Key::unpack(key)))
    }
    pub fn add(&mut self, z: u8, x: u32, y: u32, rgba: &[u8]) {
        self.im.insert((z, x, y), rgba)
    }
    pub fn forget(&mut self, z: u8, x: u32, y: u32) {
        self.im.forget((z, x, y))
    }
    pub fn build(&mut self, key: f64) -> Vec<u8> {
        self.im.build(Key::unpack(key))
    }
}

/// Main thread: the loaded world, the cars and the race.
#[wasm_bindgen]
pub struct Game {
    world: world::World,
    race: race::Race,
    course: Option<race::Course>,
    buckets: Vec<Vec<f32>>,
}

/// Values per car in `Game::cars`.
pub const CAR_F: usize = 18 + 4 * 9;

#[wasm_bindgen]
impl Game {
    #[wasm_bindgen(constructor)]
    #[allow(clippy::new_without_default)]
    pub fn new() -> Game {
        Game { world: world::World::default(), race: race::Race::new(), course: None, buckets: vec![Vec::new(); 24] }
    }

    // ---- terrain ----
    pub fn insert_tile(&mut self, key: f64, heights: Vec<f32>, x: f64, y: f64, z: f64, rocks: &[f32]) {
        self.world.insert(Key::unpack(key), heights, v3(x, y, z), rocks);
    }
    pub fn fail_tile(&mut self, key: f64) {
        self.world.fail(Key::unpack(key));
    }
    pub fn reset_from(&mut self, level: u8) {
        self.world.reset_from(level);
    }
    /// `v`: camera xyz, focus xyz, forward xyz.
    pub fn select(&mut self, v: &[f64], detail: f64, max_level: u8, budget: usize, keep: usize) {
        let p = |i: usize| v3(v[i], v[i + 1], v[i + 2]);
        self.world.select(&world::View { cam: p(0), focus: p(3), forward: p(6), detail, max_level }, budget);
        self.world.evict(keep);
    }
    pub fn draw(&self) -> Vec<f64> {
        self.world.draw.clone()
    }
    pub fn want(&self) -> Vec<f64> {
        self.world.want.clone()
    }
    pub fn evicted(&mut self) -> Vec<f64> {
        std::mem::take(&mut self.world.evicted)
    }
    pub fn tiles(&self) -> usize {
        self.world.len()
    }
    /// Ground height under a point; NaN before anything is loaded.
    pub fn ground(&self, x: f64, y: f64, z: f64) -> f64 {
        self.world.ground(v3(x, y, z)).map_or(f64::NAN, |g| g.0)
    }
    /// Quadtree level of the ground loaded under a point (17 is the finest), or -1.
    pub fn ground_level(&self, x: f64, y: f64, z: f64) -> i32 {
        self.world.ground(v3(x, y, z)).map_or(-1, |g| g.1 as i32)
    }
    pub fn normal(&self, x: f64, y: f64, z: f64, base: f64) -> Vec<f64> {
        let n = self.world.normal(v3(x, y, z), base);
        vec![n.x, n.y, n.z]
    }
    /// Refills the rock instance buckets (variant x level of detail) around a point.
    pub fn fill_rocks(&mut self, x: f64, y: f64, z: f64, quality: f64, pebbles: f64) {
        self.world.fill_rocks(v3(x, y, z), quality, pebbles, &mut self.buckets);
    }
    pub fn rocks_dirty(&mut self) -> bool {
        self.world.take_rocks_dirty()
    }
    pub fn rock_bucket(&self, i: usize) -> Vec<f32> {
        self.buckets[i].clone()
    }

    /// Solid things people built, 10 values each: base xyz, heading xyz, half length, half width, height, round.
    pub fn set_solids(&mut self, v: &[f64]) {
        self.world.set_solids(solids(v));
    }
    /// The same for traffic, renewed every frame.
    pub fn set_movers(&mut self, v: &[f64]) {
        self.world.movers = solids(v);
    }
    /// Discs kept free of pebbles, 4 values each: direction xyz, radius.
    pub fn set_paved(&mut self, v: &[f64]) {
        let d: Vec<(V3, f64)> = v.chunks_exact(4).map(|s| (v3(s[0], s[1], s[2]).norm() * R, s[3])).collect();
        self.world.set_paved(&d);
    }

    // ---- driving ----
    pub fn free_drive(&mut self, x: f64, y: f64, z: f64, dx: f64, dy: f64, dz: f64) {
        self.course = None;
        self.world.set_clear(&[], 0.0);
        self.race.free(&self.world, v3(x, y, z), v3(dx, dy, dz));
    }
    /// Loads a course from (lat, lon, height) triples and clears its line of rocks. Returns its length.
    pub fn load_course(&mut self, line: &[f64], closed: bool) -> f64 {
        let pts: Vec<V3> = line.chunks_exact(3).map(|p| dir_from_latlon(p[0], p[1]) * (R + p[2])).collect();
        self.world.set_clear(&pts, 6.5);
        let c = race::Course::new(pts, closed);
        let len = c.total;
        self.course = Some(c);
        len
    }
    /// Position and heading of a place `s` metres along the loaded course.
    pub fn course_at(&self, s: f64) -> Vec<f64> {
        let c = self.course.as_ref().unwrap_or(&self.race.course);
        if c.pts.len() < 2 {
            return Vec::new();
        }
        let (p, d) = c.at(s);
        vec![p.x, p.y, p.z, d.x, d.y, d.z]
    }
    /// `back`: grid places left for other people ahead of the player.
    pub fn start_race(&mut self, laps: i32, rivals: usize, skill: f64, seed: u32, back: usize) {
        if let Some(c) = self.course.take() {
            self.race.start(&self.world, c, laps, rivals, skill, seed, back);
        }
    }

    // ---- other people's cars; see Race for each ----
    pub fn set_clock(&mut self, t: f64) {
        self.race.set_clock(t);
    }
    pub fn set_remote(&mut self, i: usize, on: bool) {
        if let Some(c) = self.race.cars.get_mut(i) {
            c.set_remote(&self.world, on);
        }
    }
    pub fn report(&self, i: usize) -> Vec<f64> {
        self.race.report(&self.world, i)
    }
    pub fn heed(&mut self, i: usize, v: &[f64], age: f64) -> bool {
        self.race.heed(i, v, age)
    }
    pub fn leave_car(&mut self, i: usize) {
        self.race.leave(i);
    }

    /// Loaded course again, for a restart.
    pub fn restart(&mut self, laps: i32, rivals: usize, skill: f64, seed: u32) {
        self.course = Some(std::mem::take(&mut self.race.course));
        self.start_race(laps, rivals, skill, seed, 0);
    }
    pub fn input(&mut self, throttle: f64, brake: f64, steer: f64, handbrake: bool, boost: bool) {
        self.race.player = car::Input { throttle, brake, steer, handbrake, boost };
    }
    pub fn autopilot(&mut self, on: bool) {
        self.race.autopilot = on;
    }
    pub fn recover(&mut self) {
        self.race.recover(&self.world);
    }
    pub fn advance(&mut self, dt: f64) {
        self.race.advance(&self.world, dt);
    }
    /// Per car: position 3, quaternion 4 (x y z w), velocity 3, forward speed, steer, boost, boosting, hit, air time,
    /// upside-down time, wheels down, then per wheel: extension, angle, spin, load, slip, grounded, contact 3.
    pub fn cars(&self) -> Vec<f64> {
        let t = self.race.blend();
        let mut out = Vec::with_capacity(self.race.cars.len() * CAR_F);
        for c in &self.race.cars {
            let p = c.prev.0.lerp(c.pos, t);
            let Quat { w, v } = c.prev.1.toward(c.q, t);
            out.extend([p.x, p.y, p.z, v.x, v.y, v.z, w, c.vel.x, c.vel.y, c.vel.z]);
            out.extend([c.vel.dot(c.forward()), c.steer, c.boost.max(0.0), c.boosting as u8 as f64, c.hit, c.air, c.flipped]);
            out.push(c.wheels.iter().filter(|w| w.grounded).count() as f64);
            for w in &c.wheels {
                out.extend([w.ext, w.angle, w.spin, w.load, w.slip, w.grounded as u8 as f64, w.contact.x, w.contact.y, w.contact.z]);
            }
        }
        out
    }
    /// Phase (0 free, 1 countdown, 2 racing), clock, laps, course length, closed, then per car: distance covered,
    /// place, lap, current lap time, last lap, best lap, finish time, metres off course, wrong-way seconds.
    pub fn race_state(&self) -> Vec<f64> {
        let r = &self.race;
        let mut out = vec![r.phase as u8 as f64, r.clock, r.laps as f64, r.course.total, r.course.closed as u8 as f64];
        for (i, p) in r.prog.iter().enumerate() {
            let lap_time = if r.clock > 0.0 { r.clock - p.lap_start } else { 0.0 };
            out.extend([r.covered(i), r.position(i) as f64, p.lap as f64, lap_time, p.last_lap, p.best_lap, p.finish, p.off, p.wrong_way]);
        }
        out
    }
}

#[wasm_bindgen]
pub fn tile_indices() -> Vec<u16> {
    mesh::indices()
}
/// Face, level, x, y and width in metres of a tile key.
#[wasm_bindgen]
pub fn tile_info(key: f64) -> Vec<f64> {
    let k = Key::unpack(key);
    vec![k.face as f64, k.level as f64, k.x as f64, k.y as f64, k.size()]
}
#[wasm_bindgen]
pub fn planet_radius() -> f64 {
    R
}
