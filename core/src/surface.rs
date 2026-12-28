//! Ground finer than the 18 m elevation model: rolling relief, small craters, wind ripples, bedrock ledges, and where
//! rocks lie. Everything is a pure function of the place on Mars, band-limited to the mesh spacing that asks for it.

use crate::geo::*;
use crate::noise::*;

#[derive(Clone, Copy, Debug, Default)]
pub struct Detail {
    /// Height to add to the elevation model, metres.
    pub dh: f64,
    /// 0..1: bare bedrock.
    pub rock: f64,
    /// 0..1: wind-blown sand.
    pub sand: f64,
    /// Rock scatter density, about 0..2.
    pub scatter: f64,
    /// 0..1: driven smooth, most along a track's middle.
    pub worn: f64,
}

/// How much of a feature of size `wl` a mesh of `sp` metre spacing can carry.
fn band(wl: f64, sp: f64) -> f64 {
    smoothstep(2.0, 4.0, wl / sp)
}

/// Bowl craters scattered on a jittered grid of `cell` metres: diameters `d0..d1`, one per cell with chance `p`.
fn craters(s: f64, t: f64, cell: f64, d0: f64, d1: f64, p: f64, sp: f64, face: u8, seed: u32) -> f64 {
    let (ci, cj) = ((s / cell).floor() as i64, (t / cell).floor() as i64);
    let mut dh = 0.0;
    for j in cj - 1..=cj + 1 {
        for i in ci - 1..=ci + 1 {
            let h = hash(i, j, face as i64, seed);
            if (h & 0xffff) as f64 / 65536.0 > p {
                continue;
            }
            let mut r = Rng::new(h.rotate_left(13));
            r.next();
            let q = r.next();
            let d = d0 + (d1 - d0) * q * q * q; // many small, few large
            let w = band(d, sp * 1.5);
            if w <= 0.0 {
                continue;
            }
            let (cx, cy) = ((i as f64 + r.next()) * cell, (j as f64 + r.next()) * cell);
            let x = ((s - cx).powi(2) + (t - cy).powi(2)).sqrt() / (d * 0.5);
            if x > 2.6 {
                continue;
            }
            let fresh = r.next();
            let depth = d * mix(0.035, 0.14, fresh * fresh * fresh);
            let rim = depth * 0.24;
            dh += w * if x < 1.0 {
                -depth + (depth + rim) * x.powf(mix(1.7, 2.6, fresh))
            } else {
                rim * x.powf(-3.4) * smoothstep(2.6, 1.6, x)
            };
        }
    }
    dh
}

/// `dir`: unit direction; `f`: the same place on its face; `h0`, `slope`: height and gradient (rise over run) of the
/// elevation model there; `sp`: spacing of the mesh the result is for.
pub fn detail(dir: V3, f: FaceUv, h0: f64, slope: f64, sp: f64) -> Detail {
    let p = dir * R;
    let (s, t) = (f.u * FACE_M, f.v * FACE_M);
    let region = fbm(p, 1900.0, 3, 11);
    let patch = fbm(p, 260.0, 3, 29);
    let rough = smoothstep(-0.35, 0.45, region + 0.5 * patch);
    let steep = smoothstep(0.34, 0.72, slope + 0.22 * patch + 0.10 * grad(p, 23.0, 5));
    let flat = 1.0 - smoothstep(0.12, 0.36, slope);
    let sand = smoothstep(0.06, 0.34, -patch - 0.45 * region) * flat;
    let outcrop = smoothstep(0.16, 0.34, patch + 0.35 * region) * 0.75 * (1.0 - sand);
    let rock = steep.max(outcrop);

    let mut dh = 0.0;
    // rolling relief; bedrock is several times rougher and creased
    let mut wl = 42.0;
    let mut k = 0;
    while wl > sp * 2.0 {
        let w = band(wl, sp);
        let n = grad(p, wl, 200 + k);
        let soft = 0.021 * wl * mix(0.3, 1.0, rough) * (1.0 - 0.75 * sand);
        let hard = 0.085 * wl;
        dh += w * (n * soft * (1.0 - 0.6 * rock) + (0.42 - n.abs()) * hard * (rock * (0.25 + 0.75 * steep)));
        wl *= 0.5;
        k += 1;
    }
    // small impact craters, worn away on slopes and drowned in sand
    let keep = flat * (1.0 - 0.8 * sand);
    if keep > 0.01 && sp < 14.0 {
        let mut c = craters(s, t, 230.0, 26.0, 92.0, 0.38, sp, f.face, 71);
        c += craters(s, t, 74.0, 8.0, 27.0, 0.22, sp, f.face, 72);
        if sp < 2.0 {
            c += craters(s, t, 23.0, 2.4, 8.0, 0.16, sp, f.face, 73);
        }
        dh += c * keep;
    }
    // wind ripples: sharp crests across the prevailing wind, bent by a slow warp
    if sand > 0.0 && sp < 3.5 {
        let warp = 9.0 * grad(p, 70.0, 41) + 2.6 * grad(p, 19.0, 42);
        let crest = |x: f64| (1.0 - (x * std::f64::consts::PI).sin().abs()).powf(1.7);
        let q = s * 0.87 + t * 0.49 + warp;
        let swell = 0.35 + 0.9 * smoothstep(-0.3, 0.5, grad(p, 55.0, 43));
        dh += sand * swell * 0.34 * band(8.0, sp * 1.4) * crest(q / 8.0);
        if sp < 1.0 {
            dh += sand * 0.07 * band(2.3, sp * 1.1) * crest((s * 0.80 + t * 0.60 + warp * 0.6) / 2.3);
        }
    }
    // ledges: on steep ground harder beds stand out as near-level benches with short cliffs between
    if steep > 0.0 && sp < 7.0 {
        let und = 3.4 * grad(p, 160.0, 51) + 0.9 * grad(p, 37.0, 52);
        let bench = |period: f64| {
            let q = (h0 + und) / period;
            let fr = q - q.floor();
            let hard = 0.45 + 0.55 * ((hash(q.floor() as i64, period as i64, 0, 53) & 255) as f64 / 255.0);
            (smoothstep(0.30, 0.74, fr) - fr) * period * hard
        };
        dh += steep * (bench(13.0) * band(13.0, sp * 2.0) * 0.9 + bench(3.7) * band(3.7, sp * 1.6) * 0.6);
    }
    let talus = smoothstep(0.14, 0.30, slope) * (1.0 - smoothstep(0.5, 0.8, slope));
    let clump = smoothstep(-0.25, 0.4, grad(p, 34.0, 61) + 0.5 * grad(p, 11.0, 62));
    let scatter = (0.16 + 0.85 * rough * clump + 1.0 * talus + 0.6 * outcrop * clump) * (1.0 - 0.80 * sand);
    Detail { dh, rock, sand, scatter, worn: 0.0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(lat: f64, lon: f64, slope: f64, sp: f64) -> Detail {
        let d = dir_from_latlon(lat, lon);
        detail(d, to_face(d), -2000.0, slope, sp)
    }

    #[test]
    fn stays_drivable_on_flats_and_vanishes_when_coarse() {
        let (mut peak, mut prev, mut jump) = (0f64, at(-3.7, -61.9, 0.03, 0.64).dh, 0f64);
        for i in 1..20000 {
            // one metre steps east
            let a = at(-3.7, -61.9 + i as f64 / 59275.0, 0.03, 0.64);
            assert!(a.dh.is_finite());
            peak = peak.max(a.dh.abs());
            jump = jump.max((a.dh - prev).abs());
            prev = a.dh;
            assert_eq!(at(-3.7, -61.9 + i as f64 / 59275.0, 0.03, 80.0).dh, 0.0);
        }
        assert!(peak < 14.0, "peak {peak}");
        assert!(jump < 1.3, "jump {jump}");
        assert!(peak > 0.3);
    }

    #[test]
    fn steep_ground_is_rock() {
        assert!(at(-3.7, -61.9, 1.2, 0.64).rock > 0.9);
    }
}
