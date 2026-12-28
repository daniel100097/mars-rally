//! Turns a quadtree tile into a drawable, drivable patch of ground.

use crate::dem::*;
use crate::edits::{Edits, Local};
use crate::geo::*;
use crate::noise::*;
use crate::surface::*;

/// Quads along a tile's edge.
pub const N: usize = 64;
pub const NV: usize = N + 1;
/// Grid vertices plus one skirt vertex per edge vertex.
pub const VERTS: usize = NV * NV + 4 * NV;
/// Vertex data comes in three blocks: f32 x 5 (position, morph, elevation), i8 x 8 (normal + pad, parent normal + track wear),
/// u8 x 4 (rock, sand, open sky, sunlight).
pub const FLOATS: usize = 20;
pub const NORMALS: usize = 8;
pub const MATS: usize = 4;
pub const STRIDE: usize = FLOATS + NORMALS + MATS;
/// x, y, z, half-width, nx, ny, nz, yaw, variant, tone.
pub const ROCK_F: usize = 10;
const B: usize = NV + 2; // grid with a one-vertex border

pub struct TileMesh {
    pub center: V3,
    pub vertices: Vec<u8>,
    pub heights: Vec<f32>,
    pub rocks: Vec<f32>,
    pub min: f32,
    pub max: f32,
    pub radius: f64,
}

/// The finest elevation level a tile's vertices can show.
pub fn dem_level(level: u8) -> usize {
    (12i32 - level as i32).clamp(0, BASE_LEVEL as i32) as usize
}

struct Grid {
    dirs: Vec<V3>,
    ll: Vec<(f64, f64)>,
    lat: (f64, f64),
    lon: (f64, f64),
}

fn grid(key: Key) -> Grid {
    let (u0, v0, s) = key.uv();
    let w = |o: f64, i: usize| warp(o + s * (i as f64 - 1.0) / N as f64);
    let a: Vec<f64> = (0..B).map(|i| w(u0, i)).collect();
    let b: Vec<f64> = (0..B).map(|i| w(v0, i)).collect();
    let c = key.center_dir();
    let (_, lon_c) = latlon(c);
    let mut g = Grid { dirs: Vec::with_capacity(B * B), ll: Vec::with_capacity(B * B), lat: (90.0, -90.0), lon: (1e9, -1e9) };
    for y in &b {
        for x in &a {
            let d = face_dir_warped(key.face, *x, *y);
            let (la, mut lo) = latlon(d);
            if lo - lon_c > 180.0 {
                lo -= 360.0
            } else if lo - lon_c < -180.0 {
                lo += 360.0
            }
            g.lat = (g.lat.0.min(la), g.lat.1.max(la));
            g.lon = (g.lon.0.min(lo), g.lon.1.max(lo));
            g.dirs.push(d);
            g.ll.push((la, lo));
        }
    }
    // a tile around (or touching) a pole sees every longitude
    let polar = key.face >= 4 && (u0 - 2.0 * s..=u0 + 3.0 * s).contains(&0.5) && (v0 - 2.0 * s..=v0 + 3.0 * s).contains(&0.5);
    if polar {
        g.lon = (lon_c - 180.0, lon_c + 180.0);
        if g.lat.1 > 0.0 { g.lat.1 = 90.0 } else { g.lat.0 = -90.0 }
    }
    g
}

/// The elevation tiles a mesh is built from: its own level, and one coarser for the shape it morphs to.
pub fn needs(key: Key) -> Vec<TileId> {
    let g = grid(key);
    let l = Dem::level_for(dem_level(key.level), g.lat, g.lon);
    let mut v = Dem::tiles_for(l, g.lat, g.lon);
    if key.level <= 12 && l < BASE_LEVEL {
        v.extend(Dem::tiles_for(l + 1, g.lat, g.lon));
    }
    v
}

fn pack_normal(n: V3, out: &mut [u8]) {
    for (o, c) in out.iter_mut().zip([n.x, n.y, n.z]) {
        *o = (c * 127.0).round() as i8 as u8;
    }
}

/// Heights with detail on a `b` x `b` grid (one border vertex on each side) plus its materials.
#[allow(clippy::too_many_arguments)]
fn heights(dirs: &[V3], ll: &[(f64, f64)], b: usize, key: Key, win: &Window, sp: f64, step: f64, built: Option<&Local>, mats: Option<&mut Vec<Detail>>) -> Vec<f64> {
    let h0: Vec<f64> = ll.iter().map(|&(la, lo)| win.cubic(la, lo)).collect();
    if sp > 14.0 && mats.is_none() && built.is_none() {
        return h0;
    }
    let (u0, v0, s) = key.uv();
    let mut out = h0.clone();
    let mut m = Vec::with_capacity(b * b);
    for j in 0..b {
        for i in 0..b {
            let (i0, i1, j0, j1) = (i.max(1) - 1, (i + 1).min(b - 1), j.max(1) - 1, (j + 1).min(b - 1));
            let gx = (h0[j * b + i1] - h0[j * b + i0]) / ((i1 - i0) as f64 * sp);
            let gy = (h0[j1 * b + i] - h0[j0 * b + i]) / ((j1 - j0) as f64 * sp);
            let f = FaceUv { face: key.face, u: u0 + s * step * (i as f64 - 1.0) / N as f64, v: v0 + s * step * (j as f64 - 1.0) / N as f64 };
            let mut d = detail(dirs[j * b + i], f, h0[j * b + i], (gx * gx + gy * gy).sqrt(), sp);
            if sp <= 14.0 {
                out[j * b + i] += d.dh;
            }
            if let Some(l) = built {
                let (h, gone, worn) = l.apply(dirs[j * b + i], out[j * b + i], sp);
                out[j * b + i] = h;
                d.dh = h - h0[j * b + i];
                d.worn = worn;
                d.rock *= 1.0 - gone;
                d.sand *= 1.0 - gone;
            }
            m.push(d);
        }
    }
    if let Some(x) = mats {
        *x = m;
    }
    out
}

/// Sunlight (0..1, soft-edged) and open sky (0..1) at a point, from the elevation model around it.
struct Light<'a> {
    dem: &'a Dem,
    sun: V3,
    level: usize,
    near: f64,
}

impl Light<'_> {
    fn rise(&self, up: V3, h: f64, side: V3, d: f64) -> f64 {
        let p = up * R + side * d;
        let (la, lo) = latlon(p);
        let l = self.level.max((d / 400.0).max(1.0).log2() as usize).min(BASE_LEVEL);
        // height above the tangent plane through the point
        self.dem.point(l, la, lo) - d * d / (2.0 * R) - h
    }
    fn sun(&self, up: V3, h: f64) -> f64 {
        let se = self.sun.dot(up);
        let side = self.sun.reject(up).norm();
        let el = se.clamp(-1.0, 1.0).asin();
        if el < -0.03 {
            return 0.0;
        }
        let mut worst = 1.0f64;
        let mut d = self.near;
        while d < 90_000.0 {
            let a = ((self.rise(up, h, side, d) - 1.5) / d).atan();
            worst = worst.min((el - a) / 0.012 * 0.5 + 0.5);
            if worst <= 0.0 {
                return 0.0;
            }
            d *= 1.38;
        }
        smoothstep(0.0, 1.0, worst)
    }
    fn sky(&self, up: V3, h: f64) -> f64 {
        let (e, n) = east_north(up);
        let mut open = 0.0;
        for k in 0..8 {
            let (s, c) = (k as f64 * std::f64::consts::FRAC_PI_4).sin_cos();
            let side = e * c + n * s;
            let mut top = 0f64;
            for f in [1.5, 5.0, 17.0] {
                let d = self.near * f;
                top = top.max(self.rise(up, h, side, d) / d);
            }
            open += 1.0 / (1.0 + top * top); // cos² of the horizon angle
        }
        open / 8.0
    }
}

pub fn build(key: Key, dem: &mut Dem, sun: V3, edits: &Edits) -> TileMesh {
    let built = edits.near(key);
    let g = grid(key);
    let sp = key.size() / N as f64;
    let l0 = Dem::level_for(dem_level(key.level), g.lat, g.lon);
    let win = dem.window(l0, g.lat, g.lon);
    let mut mats = Vec::new();
    let h = heights(&g.dirs, &g.ll, B, key, &win, sp, 1.0, built.as_ref(), Some(&mut mats));

    let hc = h[(N / 2 + 1) * B + N / 2 + 1];
    let cdir = g.dirs[(N / 2 + 1) * B + N / 2 + 1];
    let center = cdir * (R + hc);
    let pos: Vec<V3> = g.dirs.iter().zip(&h).map(|(d, h)| *d * (R + h) - center).collect();
    let normal = |p: &[V3], b: usize, i: usize, j: usize| (p[j * b + i + 1] - p[j * b + i - 1]).cross(p[(j + 1) * b + i] - p[(j - 1) * b + i]).norm();

    // the parent's surface on every second vertex (with its own border)
    const PB: usize = N / 2 + 3;
    let (mut pp, mut ph) = (Vec::new(), Vec::new());
    if key.level > 0 {
        let pwin = if key.level <= 12 { Some(dem.window((l0 + 1).min(BASE_LEVEL), g.lat, g.lon)) } else { None };
        let (u0, v0, s) = key.uv();
        let (mut dirs, mut ll) = (Vec::with_capacity(PB * PB), Vec::with_capacity(PB * PB));
        let (_, lon_c) = latlon(cdir);
        for j in 0..PB {
            for i in 0..PB {
                let q = |o: f64, i: usize| warp(o + s * 2.0 * (i as f64 - 1.0) / N as f64);
                let d = face_dir_warped(key.face, q(u0, i), q(v0, j));
                let (la, lo) = latlon(d);
                dirs.push(d);
                ll.push((la, lo + ((lon_c - lo) / 360.0).round() * 360.0));
            }
        }
        ph = heights(&dirs, &ll, PB, key, pwin.as_ref().unwrap_or(&win), sp * 2.0, 2.0, built.as_ref(), None);
        pp = dirs.iter().zip(&ph).map(|(d, h)| *d * (R + h) - center).collect();
    }

    // light on a coarser grid, interpolated
    let light = Light { dem, sun, level: l0, near: (sp * 6.0).max(26.0) };
    const LQ: usize = 16;
    const LN: usize = LQ + 1;
    let mut lit = vec![(1.0, 1.0); LN * LN];
    if key.level >= 6 {
        for j in 0..LN {
            for i in 0..LN {
                let k = (j * N / LQ + 1) * B + i * N / LQ + 1;
                let hh = h[k] - mats[k].dh * (sp <= 14.0) as u8 as f64;
                let sky = if (i | j) & 1 == 0 { light.sky(g.dirs[k], hh) } else { -1.0 };
                lit[j * LN + i] = (light.sun(g.dirs[k], hh), sky);
            }
        }
        for j in 0..LN {
            for i in 0..LN {
                if (i | j) & 1 == 1 {
                    let e = |a: usize, b: usize| lit[(b.min(LQ) & !1) * LN + (a.min(LQ) & !1)].1;
                    lit[j * LN + i].1 = 0.25 * (e(i, j) + e(i + 1, j) + e(i, j + 1) + e(i + 1, j + 1));
                }
            }
        }
    }

    let mut vertices = vec![0u8; VERTS * STRIDE];
    let mut out_h = vec![0f32; NV * NV];
    let (mut min, mut max, mut radius) = (f32::MAX, f32::MIN, 0f64);
    let skirt = (sp * 3.0).max(0.6) + if key.level < 12 { sp * 0.6 } else { 2.0 };
    let mut put = |slot: usize, i: usize, j: usize, drop: f64| {
        let k = (j + 1) * B + i + 1;
        let p = pos[k] - g.dirs[k] * drop;
        let n = normal(&pos, B, i + 1, j + 1);
        let (mut dm, mut n2) = (0.0, n);
        if key.level > 0 {
            let (a, b) = (i / 2 + 1, j / 2 + 1);
            let (oa, ob) = (a + (i & 1), b + (j & 1));
            // odd vertices lie midway along an edge (or the a–d diagonal) of the parent's quad
            dm = 0.5 * (ph[b * PB + a] + ph[ob * PB + oa]) - h[k];
            n2 = (normal(&pp, PB, a, b) + normal(&pp, PB, oa, ob)).norm();
        }
        for (o, c) in [p.x, p.y, p.z, dm, h[k]].iter().enumerate() {
            let at = slot * FLOATS + o * 4;
            vertices[at..at + 4].copy_from_slice(&(*c as f32).to_le_bytes());
        }
        let at = VERTS * FLOATS + slot * NORMALS;
        pack_normal(n, &mut vertices[at..at + 3]);
        pack_normal(n2, &mut vertices[at + 4..at + 7]);
        vertices[at + 7] = (mats[k].worn.clamp(0.0, 1.0) * 127.0) as u8;
        let (fx, fy) = (i as f64 * LQ as f64 / N as f64, j as f64 * LQ as f64 / N as f64);
        let (ix, iy) = ((fx as usize).min(LQ - 1), (fy as usize).min(LQ - 1));
        let (tx, ty) = (fx - ix as f64, fy - iy as f64);
        let e = |f: fn(&(f64, f64)) -> f64| {
            mix(mix(f(&lit[iy * LN + ix]), f(&lit[iy * LN + ix + 1]), tx), mix(f(&lit[(iy + 1) * LN + ix]), f(&lit[(iy + 1) * LN + ix + 1]), tx), ty)
        };
        for (o, c) in [mats[k].rock, mats[k].sand, e(|l| l.1), e(|l| l.0)].iter().enumerate() {
            vertices[VERTS * (FLOATS + NORMALS) + slot * MATS + o] = (c.clamp(0.0, 1.0) * 255.0) as u8;
        }
        radius = radius.max(p.len());
    };
    for j in 0..NV {
        for i in 0..NV {
            put(j * NV + i, i, j, 0.0);
            let z = h[(j + 1) * B + i + 1] as f32;
            out_h[j * NV + i] = z;
            min = min.min(z);
            max = max.max(z);
        }
    }
    for i in 0..NV {
        let o = NV * NV;
        put(o + i, i, 0, skirt);
        put(o + NV + i, i, N, skirt);
        put(o + 2 * NV + i, 0, i, skirt);
        put(o + 3 * NV + i, N, i, skirt);
    }
    let rocks = rocks(key, &win, center, built.as_ref());
    TileMesh { center, vertices, heights: out_h, rocks, min, max, radius }
}

/// Finished ground height (all detail) and its slope at any place inside a window.
fn full_height(win: &Window, f: FaceUv) -> (f64, V3, Detail) {
    let eval = |f: FaceUv| {
        let d = face_dir(f);
        let (la, lo) = latlon(d);
        let q = (9.0 / R).to_degrees();
        let cl = la.to_radians().cos().max(0.02);
        let gx = (win.cubic(la, lo + q / cl) - win.cubic(la, lo - q / cl)) / 18.0;
        let gy = (win.cubic(la + q, lo) - win.cubic(la - q, lo)) / 18.0;
        let h0 = win.cubic(la, lo);
        let det = detail(d, f, h0, (gx * gx + gy * gy).sqrt(), 0.64);
        (h0 + det.dh, d, det)
    };
    let e = 0.5 / FACE_M;
    let (h, d, det) = eval(f);
    let (hx, dx, _) = eval(FaceUv { u: f.u + e, ..f });
    let (hy, dy, _) = eval(FaceUv { v: f.v + e, ..f });
    let p = d * (R + h);
    let n = (dx * (R + hx) - p).cross(dy * (R + hy) - p).norm();
    (h, n, det)
}

/// Level of tiles that carry each size class: tile level, rocks tried per tile, diameter range.
pub const ROCK_CLASSES: [(u8, u32, f64, f64); 3] = [(14, 240, 1.3, 7.0), (16, 260, 0.42, 1.5), (17, 900, 0.11, 0.55)];

fn rocks(key: Key, win: &Window, center: V3, built: Option<&Local>) -> Vec<f32> {
    let Some(&(_, tries, d0, d1)) = ROCK_CLASSES.iter().find(|c| c.0 == key.level) else { return Vec::new() };
    if win.level > 2 {
        return Vec::new();
    }
    let (u0, v0, s) = key.uv();
    let mut rng = Rng::new(hash(key.x as i64, key.y as i64, key.face as i64, 900 + key.level as u32));
    let mut out = Vec::new();
    for _ in 0..tries {
        let f = FaceUv { face: key.face, u: u0 + s * rng.next(), v: v0 + s * rng.next() };
        let (keep, q, yaw, var, tone) = (rng.next(), rng.next(), rng.next(), rng.next(), rng.next());
        // cheap rejection before the full surface is evaluated
        if keep > 0.95 {
            continue;
        }
        let (h, n, det) = full_height(win, f);
        if keep > det.scatter * 0.62 {
            continue;
        }
        let up = face_dir(f);
        if built.is_some_and(|l| l.apply(up, h, 0.64).1 > 0.02) {
            continue; // cleared for building
        }
        if n.dot(up) < 0.62 {
            continue; // nothing rests on a cliff
        }
        let d = d0 * (1.0 - q * (1.0 - (d0 / d1).powf(2.4))).powf(-1.0 / 2.4); // power-law sizes
        let p = up * (R + h) - center;
        out.extend([p.x, p.y, p.z, d * 0.5, n.x, n.y, n.z, yaw * std::f64::consts::TAU, (var * 8.0).floor(), tone].map(|v| v as f32));
    }
    out
}

/// Triangles for every tile: the grid, then its skirts.
pub fn indices() -> Vec<u16> {
    let mut v = Vec::with_capacity(N * N * 6 + N * 24);
    let id = |i: usize, j: usize| (j * NV + i) as u16;
    for j in 0..N {
        for i in 0..N {
            v.extend([id(i, j), id(i + 1, j), id(i + 1, j + 1), id(i, j), id(i + 1, j + 1), id(i, j + 1)]);
        }
    }
    let o = NV * NV;
    let sk = |e: usize, i: usize| (o + e * NV + i) as u16;
    for i in 0..N {
        let mut quad = |a: u16, b: u16, c: u16, d: u16| v.extend([a, b, d, a, d, c]);
        quad(sk(0, i), sk(0, i + 1), id(i, 0), id(i + 1, 0));
        quad(id(i, N), id(i + 1, N), sk(1, i), sk(1, i + 1));
        quad(sk(2, i + 1), sk(2, i), id(0, i + 1), id(0, i));
        quad(id(N, i + 1), id(N, i), sk(3, i + 1), sk(3, i));
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    fn flat_dem() -> Dem {
        let mut d = Dem::new();
        let (w, h) = (LEVELS[9].0 as usize, LEVELS[9].1 as usize);
        let raw = vec![0u8; w * h * 2];
        let mut b = vec![0u8; 8];
        b.extend(miniz_oxide::deflate::compress_to_vec_zlib(&raw, 1));
        assert!(d.set_base(&b));
        d
    }

    #[test]
    fn tile_edges_match_their_neighbours() {
        let mut dem = flat_dem();
        let f = to_face(dir_from_latlon(-3.75, -61.94));
        let a = Key::at(f, 17);
        let b = Key { x: a.x + 1, ..a };
        let (ma, mb) = (build(a, &mut dem, v3(0.0, 0.0, 1.0), &Edits::default()), build(b, &mut dem, v3(0.0, 0.0, 1.0), &Edits::default()));
        for j in 0..NV {
            assert!((ma.heights[j * NV + N] - mb.heights[j * NV]).abs() < 1e-3);
        }
        assert_eq!(ma.vertices.len(), VERTS * STRIDE);
        assert!(ma.radius < 60.0 && ma.radius > 20.0, "{}", ma.radius);
    }

    #[test]
    fn morph_target_is_the_parents_surface() {
        let mut dem = flat_dem();
        let k = Key::at(to_face(dir_from_latlon(12.0, 40.0)), 16);
        let (c, p) = (build(k, &mut dem, v3(0.0, 0.0, 1.0), &Edits::default()), build(k.parent(), &mut dem, v3(0.0, 0.0, 1.0), &Edits::default()));
        let (ox, oy) = ((k.x & 1) as usize * N / 2, (k.y & 1) as usize * N / 2);
        for j in (0..NV).step_by(2) {
            for i in (0..NV).step_by(2) {
                let o = (j * NV + i) * FLOATS + 12;
                let dm = f32::from_le_bytes(c.vertices[o..o + 4].try_into().unwrap());
                let want = p.heights[(oy + j / 2) * NV + ox + i / 2];
                assert!((c.heights[j * NV + i] + dm - want).abs() < 2e-3);
            }
        }
    }

    #[test]
    fn every_kind_of_tile_builds() {
        let mut dem = flat_dem();
        for lat in [-90.0, -89.999, -45.0, 0.0, 45.0, 89.99, 90.0] {
            for lon in [-180.0, -45.0, 0.0, 135.0, 179.9999] {
                for l in [0, 3, 8, 12, 14, 17] {
                    let k = Key::at(to_face(dir_from_latlon(lat, lon)), l);
                    assert!(needs(k).len() < 40);
                    let m = build(k, &mut dem, v3(0.3, 0.2, 0.8).norm(), &Edits::default());
                    assert!(m.heights.iter().all(|h| h.is_finite()));
                    assert!(m.radius < k.size() * 1.3 + 50.0);
                }
            }
        }
    }

    #[test]
    fn indices_fit_the_vertices() {
        assert!(indices().iter().all(|&i| (i as usize) < VERTS));
    }
}
