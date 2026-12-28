//! The global MESA elevation pyramid: decoding of its GeoTIFF tiles, a tile cache, and smooth windows cut from it.

use std::collections::HashMap;

pub const TILE: usize = 512;
/// Width and height in pixels of each pyramid level (18 m, 36 m, 72 m, …), as read from the file by tools/cog-index.mjs.
pub const LEVELS: [(u32, u32); 10] = [
    (1185494, 592747),
    (592747, 296373),
    (296373, 148186),
    (148186, 74093),
    (74093, 37046),
    (37046, 18523),
    (18523, 9261),
    (9261, 4630),
    (4630, 2315),
    (2315, 1157),
];
pub const BASE_LEVEL: usize = 9;

pub type TileId = (u8, u32, u32);

/// DEFLATE + TIFF floating-point predictor -> heights. Missing or impossible values become NaN.
pub fn decode_tile(z: &[u8]) -> Option<Vec<f32>> {
    let mut raw = miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(z, TILE * TILE * 4).ok()?;
    if raw.len() != TILE * TILE * 4 {
        return None;
    }
    let mut out = vec![0f32; TILE * TILE];
    for (row, px) in raw.chunks_exact_mut(TILE * 4).zip(out.chunks_exact_mut(TILE)) {
        for i in 1..row.len() {
            row[i] = row[i].wrapping_add(row[i - 1]);
        }
        for x in 0..TILE {
            let v = f32::from_be_bytes([row[x], row[TILE + x], row[2 * TILE + x], row[3 * TILE + x]]);
            px[x] = if v > -9000.0 && v < 23000.0 { v } else { f32::NAN };
        }
    }
    Some(out)
}

struct Tile {
    /// None: the source has nothing here (or it could not be loaded), so coarser levels stand in.
    px: Option<Vec<f32>>,
    used: u64,
}

pub struct Dem {
    tiles: HashMap<TileId, Tile>,
    base: Vec<f32>,
    clock: u64,
    pub capacity: usize,
}

/// A rectangle of one level, copied out so that sampling needs no lookups.
pub struct Window {
    pub level: usize,
    x0: i64,
    y0: i64,
    w: usize,
    h: usize,
    px: Vec<f32>,
}

impl Dem {
    pub fn new() -> Dem {
        Dem { tiles: HashMap::new(), base: Vec::new(), clock: 0, capacity: 72 }
    }

    /// The bundled whole-planet level (see tools/bake-planet.mjs).
    pub fn set_base(&mut self, bytes: &[u8]) -> bool {
        let (w, h) = (LEVELS[BASE_LEVEL].0 as usize, LEVELS[BASE_LEVEL].1 as usize);
        let n = w * h;
        let Ok(d) = miniz_oxide::inflate::decompress_to_vec_zlib_with_limit(&bytes[8..], n * 2) else { return false };
        if d.len() != n * 2 {
            return false;
        }
        self.base = vec![0.0; n];
        for y in 0..h {
            let mut p = 0u16;
            for i in y * w..(y + 1) * w {
                p = p.wrapping_add(d[i] as u16 | (d[n + i] as u16) << 8);
                self.base[i] = p as i16 as f32;
            }
        }
        true
    }

    pub fn has(&self, id: TileId) -> bool {
        self.tiles.contains_key(&id)
    }

    /// `z` empty: remember that there is nothing here.
    pub fn insert(&mut self, id: TileId, z: &[u8]) -> bool {
        let px = decode_tile(z);
        let ok = px.is_some();
        self.clock += 1;
        self.tiles.insert(id, Tile { px, used: self.clock });
        ok
    }

    pub fn forget(&mut self, id: TileId) {
        self.tiles.remove(&id);
    }

    pub fn trim(&mut self) {
        while self.tiles.len() > self.capacity {
            let Some(k) = self.tiles.iter().min_by_key(|(_, t)| t.used).map(|(k, _)| *k) else { return };
            self.tiles.remove(&k);
        }
    }

    /// Pixel rectangle covering a lat/lon box with a margin for cubic sampling. `lon0..lon1` may run past ±180.
    fn rect(level: usize, lat: (f64, f64), lon: (f64, f64)) -> (i64, i64, usize, usize) {
        let (w, h) = (LEVELS[level].0 as f64, LEVELS[level].1 as f64);
        let x0 = ((lon.0 + 180.0) / 360.0 * w).floor() as i64 - 2;
        let x1 = ((lon.1 + 180.0) / 360.0 * w).ceil() as i64 + 2;
        let y0 = ((90.0 - lat.1) / 180.0 * h).floor() as i64 - 2;
        let y1 = ((90.0 - lat.0) / 180.0 * h).ceil() as i64 + 2;
        (x0, y0, (x1 - x0 + 1) as usize, (y1 - y0 + 1) as usize)
    }

    /// The finest level, no finer than `want`, whose rectangle for this box is of a sensible size (near the poles a
    /// lat/lon raster gets very wide).
    pub fn level_for(want: usize, lat: (f64, f64), lon: (f64, f64)) -> usize {
        (want..BASE_LEVEL).find(|&l| Self::rect(l, lat, lon).2 <= 1400).unwrap_or(BASE_LEVEL)
    }

    pub fn tiles_for(level: usize, lat: (f64, f64), lon: (f64, f64)) -> Vec<TileId> {
        if level >= BASE_LEVEL {
            return Vec::new();
        }
        let (x0, y0, w, h) = Self::rect(level, lat, lon);
        let (lw, lh) = (LEVELS[level].0 as i64, LEVELS[level].1 as i64);
        let mut v = Vec::new();
        for ty in y0.max(0) / TILE as i64..=(y0 + h as i64 - 1).min(lh - 1) / TILE as i64 {
            let mut x = x0;
            while x < x0 + w as i64 {
                let c = x.rem_euclid(lw);
                let id = (level as u8, (c / TILE as i64) as u32, ty as u32);
                if !v.contains(&id) {
                    v.push(id);
                }
                x += (TILE as i64 - c % TILE as i64).min(lw - c);
            }
        }
        v
    }

    pub fn window(&mut self, level: usize, lat: (f64, f64), lon: (f64, f64)) -> Window {
        let (x0, y0, w, h) = Self::rect(level, lat, lon);
        let (lw, lh) = (LEVELS[level].0 as i64, LEVELS[level].1 as i64);
        let mut px = vec![f32::NAN; w * h];
        self.clock += 1;
        if level < BASE_LEVEL {
            for id in Self::tiles_for(level, lat, lon) {
                if let Some(t) = self.tiles.get_mut(&id) {
                    t.used = self.clock;
                }
            }
        }
        for j in 0..h {
            // rows past a pole repeat the last one
            let y = (y0 + j as i64).clamp(0, lh - 1);
            let mut i = 0;
            while i < w {
                let c = (x0 + i as i64).rem_euclid(lw);
                let run = ((TILE as i64 - c % TILE as i64).min(lw - c) as usize).min(w - i);
                let dst = &mut px[j * w + i..j * w + i + run];
                if level >= BASE_LEVEL {
                    let o = (y * lw + c) as usize;
                    dst.copy_from_slice(&self.base[o..o + run]);
                } else if let Some(Tile { px: Some(s), .. }) =
                    self.tiles.get(&(level as u8, (c / TILE as i64) as u32, (y / TILE as i64) as u32))
                {
                    let o = (y as usize % TILE) * TILE + c as usize % TILE;
                    dst.copy_from_slice(&s[o..o + run]);
                }
                i += run;
            }
        }
        if level < BASE_LEVEL && px.iter().any(|v| v.is_nan()) {
            for j in 0..h {
                for i in 0..w {
                    if px[j * w + i].is_nan() {
                        let la = 90.0 - ((y0 + j as i64) as f64 + 0.5) / lh as f64 * 180.0;
                        let lo = ((x0 + i as i64) as f64 + 0.5) / lw as f64 * 360.0 - 180.0;
                        px[j * w + i] = self.point(level + 1, la, lo) as f32;
                    }
                }
            }
        }
        Window { level, x0, y0, w, h, px }
    }

    /// Bilinear height from the finest loaded level at or above `level`. Slow path: single points only.
    pub fn point(&self, level: usize, lat: f64, lon: f64) -> f64 {
        for l in level..=BASE_LEVEL {
            let (lw, lh) = (LEVELS[l].0 as i64, LEVELS[l].1 as i64);
            let fx = (lon + 180.0) / 360.0 * lw as f64 - 0.5;
            let fy = (90.0 - lat) / 180.0 * lh as f64 - 0.5;
            let (ix, iy) = (fx.floor() as i64, fy.floor() as i64);
            let (tx, ty) = (fx - ix as f64, fy - iy as f64);
            let at = |x: i64, y: i64| -> f64 {
                let (c, y) = (x.rem_euclid(lw), y.clamp(0, lh - 1));
                if l == BASE_LEVEL {
                    return self.base.get((y * lw + c) as usize).copied().unwrap_or(0.0) as f64;
                }
                match self.tiles.get(&(l as u8, (c / TILE as i64) as u32, (y / TILE as i64) as u32)) {
                    Some(Tile { px: Some(s), .. }) => s[(y as usize % TILE) * TILE + c as usize % TILE] as f64,
                    _ => f64::NAN,
                }
            };
            let v = (at(ix, iy) * (1.0 - tx) + at(ix + 1, iy) * tx) * (1.0 - ty)
                + (at(ix, iy + 1) * (1.0 - tx) + at(ix + 1, iy + 1) * tx) * ty;
            if !v.is_nan() {
                return v;
            }
        }
        0.0
    }
}

impl Window {
    /// Metres per pixel, north to south.
    pub fn pixel(&self) -> f64 {
        18.0 * (1u32 << self.level) as f64
    }

    /// Cubic B-spline: twice differentiable, so neither the ground nor its shading shows the 18 m grid.
    pub fn cubic(&self, lat: f64, lon: f64) -> f64 {
        let (lw, lh) = (LEVELS[self.level].0 as f64, LEVELS[self.level].1 as f64);
        let fx = (lon + 180.0) / 360.0 * lw - 0.5 - self.x0 as f64;
        let fy = (90.0 - lat) / 180.0 * lh - 0.5 - self.y0 as f64;
        let (ix, iy) = (fx.floor(), fy.floor());
        let (wx, wy) = (bspline(fx - ix), bspline(fy - iy));
        let (ix, iy) = (ix as i64, iy as i64);
        let mut s = 0.0;
        for (j, wj) in wy.iter().enumerate() {
            let y = (iy + j as i64 - 1).clamp(0, self.h as i64 - 1) as usize * self.w;
            let mut r = 0.0;
            for (i, wi) in wx.iter().enumerate() {
                let x = (ix + i as i64 - 1).clamp(0, self.w as i64 - 1) as usize;
                r += self.px[y + x] as f64 * wi;
            }
            s += r * wj;
        }
        s
    }
}

fn bspline(t: f64) -> [f64; 4] {
    let u = 1.0 - t;
    let (t2, t3) = (t * t, t * t * t);
    [u * u * u / 6.0, (3.0 * t3 - 6.0 * t2 + 4.0) / 6.0, (-3.0 * t3 + 3.0 * t2 + 3.0 * t + 1.0) / 6.0, t3 / 6.0]
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Encodes heights the way the source file does.
    pub fn encode(px: &[f32]) -> Vec<u8> {
        let mut raw = vec![0u8; TILE * TILE * 4];
        for y in 0..TILE {
            let row = &mut raw[y * TILE * 4..(y + 1) * TILE * 4];
            for x in 0..TILE {
                for (k, b) in px[y * TILE + x].to_be_bytes().iter().enumerate() {
                    row[k * TILE + x] = *b;
                }
            }
            for i in (1..row.len()).rev() {
                row[i] = row[i].wrapping_sub(row[i - 1]);
            }
        }
        miniz_oxide::deflate::compress_to_vec_zlib(&raw, 6)
    }

    #[test]
    fn decodes_float_predictor() {
        let src: Vec<f32> = (0..TILE * TILE).map(|i| (i as f32 * 0.37).sin() * 4000.0).collect();
        assert_eq!(decode_tile(&encode(&src)).unwrap(), src);
        assert!(decode_tile(&[1, 2, 3]).is_none());
    }

    #[test]
    fn window_reproduces_a_slope_and_falls_back() {
        let mut d = Dem::new();
        d.base = vec![7.0; (LEVELS[9].0 * LEVELS[9].1) as usize];
        // level 0 tile holding lat 10, lon 20
        let (px, py) = (200.0 / 360.0 * 1185494.0, 80.0 / 180.0 * 592747.0);
        let (tx, ty) = (px as u32 / 512, py as u32 / 512);
        let src: Vec<f32> = (0..TILE * TILE).map(|i| (i % TILE) as f32 * 2.0).collect();
        assert!(d.insert((0, tx, ty), &encode(&src)));
        let deg = |x: f64| x / 1185494.0 * 360.0 - 180.0;
        let lat_of = |y: f64| 90.0 - y / 592747.0 * 180.0;
        let (cx, cy) = ((tx * 512 + 256) as f64, (ty * 512 + 256) as f64);
        let (lat, lon) = ((lat_of(cy + 20.0), lat_of(cy - 20.0)), (deg(cx - 20.0), deg(cx + 20.0)));
        let w = d.window(0, lat, lon);
        let v = w.cubic(lat_of(cy + 0.3), deg(cx + 3.25));
        assert!((v - (256.0 + 3.25 - 0.5) * 2.0).abs() < 1e-3, "{v}");
        // a window over an unloaded area takes the base level
        let w = d.window(0, (40.0, 40.001), (20.0, 20.001));
        assert!((w.cubic(40.0005, 20.0005) - 7.0).abs() < 1e-6);
    }

    #[test]
    fn tiles_wrap_the_date_line() {
        let v = Dem::tiles_for(0, (0.0, 0.01), (179.99, 180.01));
        let last = (LEVELS[0].0 - 1) / 512;
        assert!(v.iter().any(|t| t.1 == last) && v.iter().any(|t| t.1 == 0), "{v:?}");
    }

    #[test]
    fn polar_boxes_stay_small() {
        let l = Dem::level_for(0, (89.0, 89.01), (-180.0, 180.0));
        assert!(LEVELS[l].0 <= 1400 || l == BASE_LEVEL);
        assert!(Dem::tiles_for(l, (89.0, 89.01), (-180.0, 180.0)).len() <= 12);
    }
}
