//! Cuts the global CTX photo mosaic (512-pixel latitude/longitude tiles) into textures for cube-sphere tiles.

use crate::geo::*;
use std::collections::HashMap;

pub const SRC: usize = 512;
pub const OUT: usize = 256;
/// Quadtree levels that get a texture of their own; at level z a texel matches a mosaic pixel of zoom z.
pub const MIN_LEVEL: u8 = 4;
pub const MAX_LEVEL: u8 = 12;

struct Tile {
    /// Grey values; 0 marks missing pixels. None: no photo here at all.
    px: Option<Vec<u8>>,
    used: u64,
}

#[derive(Default)]
pub struct Imagery {
    tiles: HashMap<(u8, u32, u32), Tile>,
    clock: u64,
}

struct Coords {
    lat: Vec<f64>,
    lon: Vec<f64>,
}

fn coords(key: Key) -> Coords {
    let (u0, v0, s) = key.uv();
    let ax = |o: f64| (0..OUT).map(|i| warp(o + s * i as f64 / (OUT - 1) as f64)).collect::<Vec<_>>();
    let (a, b) = (ax(u0), ax(v0));
    let (_, lc) = latlon(key.center_dir());
    let mut c = Coords { lat: Vec::with_capacity(OUT * OUT), lon: Vec::with_capacity(OUT * OUT) };
    for y in &b {
        for x in &a {
            let (la, lo) = latlon(face_dir_warped(key.face, *x, *y));
            c.lat.push(la);
            c.lon.push(lo + ((lc - lo) / 360.0).round() * 360.0);
        }
    }
    c
}

fn covering(z: u8, c: &Coords) -> Vec<(u8, u32, u32)> {
    let d = 180.0 / (1u64 << z) as f64;
    let cols = 2i64 << z;
    let rows = 1i64 << z;
    let mut v = Vec::new();
    for (la, lo) in c.lat.iter().zip(&c.lon).step_by(5).chain([(c.lat[OUT * OUT - 1], c.lon[OUT * OUT - 1])].iter().map(|(a, b)| (a, b))) {
        let id = (z, (((lo + 180.0) / d).floor() as i64).rem_euclid(cols) as u32, (((90.0 - la) / d) as i64).clamp(0, rows - 1) as u32);
        if v.last() != Some(&id) && !v.contains(&id) {
            v.push(id);
        }
    }
    v
}

fn zoom_for(key: Key, c: &Coords) -> u8 {
    // toward the poles one tile spans ever more columns of the mosaic: step down rather than fetch dozens
    let mut z = key.level.min(MAX_LEVEL);
    while z > 1 && covering(z, c).len() > 9 {
        z -= 1;
    }
    z
}

impl Imagery {
    pub fn needs(&self, key: Key) -> Vec<(u8, u32, u32)> {
        let c = coords(key);
        covering(zoom_for(key, &c), &c).into_iter().filter(|t| !self.tiles.contains_key(t)).collect()
    }

    /// `rgba`: a decoded 512 x 512 image, or empty when the mosaic has none.
    pub fn insert(&mut self, id: (u8, u32, u32), rgba: &[u8]) {
        self.clock += 1;
        let px = (rgba.len() == SRC * SRC * 4).then(|| rgba.chunks_exact(4).map(|p| if p[3] < 200 { 0 } else { p[0].max(1) }).collect());
        self.tiles.insert(id, Tile { px, used: self.clock });
        while self.tiles.len() > 90 {
            let Some(k) = self.tiles.iter().min_by_key(|(_, t)| t.used).map(|(k, _)| *k) else { break };
            self.tiles.remove(&k);
        }
    }

    pub fn forget(&mut self, id: (u8, u32, u32)) {
        self.tiles.remove(&id);
    }

    pub fn build(&mut self, key: Key) -> Vec<u8> {
        let c = coords(key);
        let z = zoom_for(key, &c);
        self.clock += 1;
        for id in covering(z, &c) {
            if let Some(t) = self.tiles.get_mut(&id) {
                t.used = self.clock;
            }
        }
        c.lat.iter().zip(&c.lon).map(|(&la, &lo)| (0..3).filter_map(|k| z.checked_sub(k)).find_map(|z| self.sample(z, la, lo)).unwrap_or(0)).collect()
    }

    fn sample(&self, z: u8, lat: f64, lon: f64) -> Option<u8> {
        let n = (SRC as f64) * (1u64 << z) as f64 / 180.0;
        let (w, h) = ((SRC as i64) << (z + 1), (SRC as i64) << z);
        let (fx, fy) = ((lon + 180.0) * n - 0.5, (90.0 - lat) * n - 0.5);
        let (ix, iy) = (fx.floor(), fy.floor());
        let (tx, ty) = (fx - ix, fy - iy);
        let at = |x: i64, y: i64| -> Option<f64> {
            let (x, y) = (x.rem_euclid(w) as usize, y.clamp(0, h - 1) as usize);
            let t = self.tiles.get(&(z, (x / SRC) as u32, (y / SRC) as u32))?.px.as_ref()?;
            let v = t[(y % SRC) * SRC + x % SRC];
            (v > 0).then_some(v as f64)
        };
        let (ix, iy) = (ix as i64, iy as i64);
        let (mut s, mut sw) = (0.0, 0.0);
        for (dx, dy, w) in [(0, 0, (1.0 - tx) * (1.0 - ty)), (1, 0, tx * (1.0 - ty)), (0, 1, (1.0 - tx) * ty), (1, 1, tx * ty)] {
            if let Some(v) = at(ix + dx, iy + dy) {
                s += v * w;
                sw += w;
            }
        }
        (sw > 0.3).then(|| (s / sw).round().clamp(1.0, 255.0) as u8)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn samples_the_right_place() {
        let mut im = Imagery::default();
        let k = Key::at(to_face(dir_from_latlon(-3.75, -61.94)), 12);
        let need = im.needs(k);
        assert!(!need.is_empty() && need.len() <= 9, "{need:?}");
        for id in &need {
            // brightness encodes the pixel column
            let mut px = vec![255u8; SRC * SRC * 4];
            for (i, p) in px.chunks_exact_mut(4).enumerate() {
                p[0] = ((id.1 as usize * SRC + i % SRC) / 8 % 200 + 20) as u8;
            }
            im.insert(*id, &px);
        }
        assert!(im.needs(k).is_empty());
        let out = im.build(k);
        let (_, lon) = latlon(k.center_dir());
        let col = ((lon + 180.0) / 360.0 * (SRC << 13) as f64) as usize;
        let want = (col / 8 % 200 + 20) as i32;
        assert!((out[128 * OUT + 128] as i32 - want).abs() <= 1);
    }

    #[test]
    fn works_at_the_poles() {
        let im = Imagery::default();
        for lat in [90.0, 89.9, -89.9, 85.0] {
            for l in MIN_LEVEL..=MAX_LEVEL {
                assert!(im.needs(Key::at(to_face(dir_from_latlon(lat, 30.0)), l)).len() <= 9);
            }
        }
    }
}
