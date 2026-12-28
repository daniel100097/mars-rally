//! Deterministic noise on the planet's surface. Lattice points are hashed from 64-bit integers, so the pattern is the
//! same whatever tile, level or worker asks, down to centimetres anywhere on the globe.

use crate::geo::V3;

pub fn hash(x: i64, y: i64, z: i64, seed: u32) -> u32 {
    let mut h = (x as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15)
        ^ (y as u64).wrapping_mul(0xC2B2_AE3D_27D4_EB4F)
        ^ (z as u64).wrapping_mul(0x1656_67B1_9E37_79F9)
        ^ (seed as u64).wrapping_mul(0xD6E8_FEB8_6659_FD93);
    h ^= h >> 32;
    h = h.wrapping_mul(0xD6E8_FEB8_6659_FD93);
    h ^= h >> 32;
    h = h.wrapping_mul(0xD6E8_FEB8_6659_FD93);
    (h ^ h >> 32) as u32
}

/// A small random stream seeded by a hash.
pub struct Rng(u32);
impl Rng {
    pub fn new(seed: u32) -> Rng {
        Rng(seed | 1)
    }
    pub fn next(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        self.0 as f64 / 4294967296.0
    }
    pub fn range(&mut self, a: f64, b: f64) -> f64 {
        a + (b - a) * self.next()
    }
}

/// Gradient noise at `p` (metres) with wavelength `wl`; about -1..1.
pub fn grad(p: V3, wl: f64, seed: u32) -> f64 {
    let (x, y, z) = (p.x / wl, p.y / wl, p.z / wl);
    let (fx, fy, fz) = (x.floor(), y.floor(), z.floor());
    let (ix, iy, iz) = (fx as i64, fy as i64, fz as i64);
    let (x, y, z) = (x - fx, y - fy, z - fz);
    let q = |t: f64| t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
    let (u, v, w) = (q(x), q(y), q(z));
    let g = |dx: i64, dy: i64, dz: i64| {
        let h = hash(ix + dx, iy + dy, iz + dz, seed) & 15;
        let (x, y, z) = (x - dx as f64, y - dy as f64, z - dz as f64);
        let a = if h < 8 { x } else { y };
        let b = if h < 4 { y } else if h == 12 || h == 14 { x } else { z };
        (if h & 1 == 0 { a } else { -a }) + (if h & 2 == 0 { b } else { -b })
    };
    let l = |a: f64, b: f64, t: f64| a + (b - a) * t;
    l(
        l(l(g(0, 0, 0), g(1, 0, 0), u), l(g(0, 1, 0), g(1, 1, 0), u), v),
        l(l(g(0, 0, 1), g(1, 0, 1), u), l(g(0, 1, 1), g(1, 1, 1), u), v),
        w,
    )
}

/// `n` octaves from wavelength `wl` down, each half the size of the last.
pub fn fbm(p: V3, wl: f64, n: u32, seed: u32) -> f64 {
    let (mut s, mut a, mut w) = (0.0, 0.5, wl);
    for i in 0..n {
        s += a * grad(p, w, seed + i * 101);
        a *= 0.5;
        w *= 0.49;
    }
    s
}
