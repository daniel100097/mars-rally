//! What people build changes the ground: roads are cut and filled to a smooth grade, buildings stand on level pads,
//! ramps rise out of it. Applied inside the height function, so meshes, wheels and rocks all agree.

use crate::geo::*;

#[derive(Clone, Debug)]
enum Shape {
    /// Level disc.
    Pad { radius: f64 },
    /// Level rectangle, half sizes along `fwd` and across.
    Slab { fwd: V3, long: f64, wide: f64 },
    /// Graded strip through points (position on the sphere, height). `keep`: how much of the natural bumps stay.
    Road { half: f64, keep: f64, pts: Vec<(V3, f64)> },
    /// Wedge rising along `fwd` to `rise` metres.
    Ramp { fwd: V3, long: f64, wide: f64, rise: f64 },
}

#[derive(Clone, Debug)]
struct Edit {
    center: V3,
    reach: f64,
    h: f64,
    shape: Shape,
}

#[derive(Clone, Default, Debug)]
pub struct Edits {
    list: Vec<Edit>,
}

/// The edits that touch one tile, ready for many queries.
pub struct Local<'a> {
    flat: Vec<&'a Edit>,
    roads: Vec<(f64, f64, V3, V3, f64, f64)>, // half width, keep, ends, heights
}

/// Banks fall away no steeper than about 1 in 2.
const BANK: f64 = 2.1;
const MARGIN: f64 = 70.0;

impl Edits {
    /// Records of f64: kind, count of values that follow, values.
    /// 0 pad: dir xyz, height, radius. 1 road: half width, then dir xyz and height per point.
    /// 4 the same for a dirt track, which keeps a little of the ground's own roughness.
    /// 2 ramp: dir xyz, height, heading xyz, length, width, rise. 3 slab: dir xyz, height, heading xyz, length, width.
    pub fn parse(v: &[f64]) -> Edits {
        let mut list = Vec::new();
        let mut i = 0;
        while i + 2 <= v.len() {
            let (kind, n) = (v[i] as u8, v[i + 1] as usize);
            let Some(p) = v.get(i + 2..i + 2 + n) else { break };
            i += 2 + n;
            let at = |k: usize| v3(p[k], p[k + 1], p[k + 2]).norm() * R;
            match kind {
                0 if n == 5 => list.push(Edit { center: at(0), reach: p[4], h: p[3], shape: Shape::Pad { radius: p[4] } }),
                1 | 4 if n >= 9 => {
                    let pts: Vec<(V3, f64)> = p[1..].chunks_exact(4).map(|q| (v3(q[0], q[1], q[2]).norm() * R, q[3])).collect();
                    let c = pts.iter().fold(V3::ZERO, |a, q| a + q.0) * (1.0 / pts.len() as f64);
                    let reach = pts.iter().map(|q| (q.0 - c).len()).fold(0.0, f64::max) + p[0];
                    list.push(Edit { center: c, reach, h: 0.0, shape: Shape::Road { half: p[0], keep: if kind == 4 { 0.14 } else { 0.0 }, pts } });
                }
                2 if n == 10 => {
                    let c = at(0);
                    let fwd = v3(p[4], p[5], p[6]).reject(c.norm()).norm();
                    list.push(Edit { center: c, reach: p[7] + p[8], h: p[3], shape: Shape::Ramp { fwd, long: p[7] * 0.5, wide: p[8] * 0.5, rise: p[9] } });
                }
                3 if n == 9 => {
                    let c = at(0);
                    let fwd = v3(p[4], p[5], p[6]).reject(c.norm()).norm();
                    list.push(Edit { center: c, reach: p[7] + p[8], h: p[3], shape: Shape::Slab { fwd, long: p[7] * 0.5, wide: p[8] * 0.5 } });
                }
                _ => {}
            }
        }
        Edits { list }
    }

    pub fn near(&self, key: Key) -> Option<Local<'_>> {
        // coarser meshes than this cannot show a road
        if self.list.is_empty() || key.level < 13 {
            return None;
        }
        let (c, r) = (key.center_dir() * R, key.size() * 0.8 + MARGIN);
        let mut l = Local { flat: Vec::new(), roads: Vec::new() };
        for e in &self.list {
            if (e.center - c).len() > e.reach + r {
                continue;
            }
            match &e.shape {
                Shape::Road { half, keep, pts } => {
                    for w in pts.windows(2) {
                        let mid = (w[0].0 + w[1].0) * 0.5;
                        if (mid - c).len() < r + (w[1].0 - w[0].0).len() * 0.5 + half {
                            l.roads.push((*half, *keep, w[0].0, w[1].0, w[0].1, w[1].1));
                        }
                    }
                }
                _ => l.flat.push(e),
            }
        }
        (!l.flat.is_empty() || !l.roads.is_empty()).then_some(l)
    }
}

/// How far a rectangle's edge is, 0 inside.
fn outside(x: f64, y: f64, long: f64, wide: f64) -> f64 {
    let (dx, dy) = ((x.abs() - long).max(0.0), (y.abs() - wide).max(0.0));
    (dx * dx + dy * dy).sqrt()
}

impl Local<'_> {
    /// Height with everything built taken into account, how much of the natural surface is gone (0..1), and how far in
    /// from the edge of a dirt track this is (1 on its middle line, 0 off it).
    pub fn apply(&self, dir: V3, h: f64, sp: f64) -> (f64, f64, f64) {
        let p = dir * R;
        // a coarse mesh gets wider cuts, so distant roads do not sink into bumps it cannot resolve
        let slack = sp * 0.75;
        let (mut sum, mut wsum, mut top, mut worn) = (0.0, 0.0, 0.0f64, 0.0f64);
        let mut take = |d: f64, target: f64| {
            let bank = (BANK * (h - target).abs()).max(2.5 + sp);
            let w = 1.0 - smoothstep(0.0, bank, d);
            if w > 0.0 {
                // whoever is nearest rules; equals share, which is what a junction wants
                let k = w.powi(4) + if d <= 0.0 { 1.0 } else { 0.0 };
                sum += k * target;
                wsum += k;
                top = top.max(w);
            }
        };
        for &(half, keep, a, b, ha, hb) in &self.roads {
            let (ab, ap) = (b - a, p - a);
            let t = (ap.dot(ab) / ab.dot(ab).max(1e-9)).clamp(0.0, 1.0);
            let d = (ap - ab * t).len() - half - slack;
            if keep > 0.0 {
                worn = worn.max(1.0 - (d + half + slack) / half);
            }
            if d < 60.0 {
                take(d, mix(ha + (hb - ha) * t, h, keep));
            }
        }
        for e in &self.flat {
            let q = p - e.center;
            match &e.shape {
                Shape::Pad { radius } => take(q.len() - radius - slack, e.h),
                Shape::Slab { fwd, long, wide } => {
                    let side = fwd.cross(e.center.norm());
                    take(outside(q.dot(*fwd), q.dot(side), *long, *wide) - slack, e.h);
                }
                _ => {}
            }
        }
        let mut out = if wsum > 0.0 { mix(h, sum / wsum, top) } else { h };
        for e in &self.flat {
            if let Shape::Ramp { fwd, long, wide, rise } = &e.shape {
                let q = p - e.center;
                let (x, y) = (q.dot(*fwd), q.dot(fwd.cross(e.center.norm())));
                let d = outside(x, y, *long, *wide);
                if d < sp.max(0.35) {
                    // a kicker: gentle at the foot, straight at the lip
                    let t = ((x + long) / (2.0 * long)).clamp(0.0, 1.0);
                    out = out.max(e.h + rise * t * mix(t, 1.0, smoothstep(0.0, 0.5, t)));
                    top = 1.0;
                }
            }
        }
        (out, top, worn)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(d: V3, e: f64, n: f64) -> V3 {
        let (east, north) = east_north(d);
        (d * R + east * e + north * n).norm()
    }

    #[test]
    fn road_is_level_across_and_banked_outside() {
        let d = dir_from_latlon(-3.75, -61.94);
        let (a, b) = (step(d, -200.0, 0.0), step(d, 200.0, 0.0));
        let e = Edits::parse(&[1.0, 9.0, 4.0, a.x, a.y, a.z, 100.0, b.x, b.y, b.z, 110.0]);
        let k = Key::at(to_face(d), 17);
        let l = e.near(k).unwrap();
        for n in [-3.9, 0.0, 3.9] {
            let (h, w, _) = l.apply(step(d, 0.0, n), 90.0, 0.64);
            assert!((h - 105.0).abs() < 0.05, "{h}");
            assert!(w > 0.999);
        }
        let (h, w, _) = l.apply(step(d, 0.0, 200.0), 90.0, 0.64);
        assert_eq!((h, w), (90.0, 0.0));
        let (h, ..) = l.apply(step(d, 0.0, 14.0), 90.0, 0.64);
        assert!(h > 90.0 && h < 105.0);
        assert!(e.near(Key::at(to_face(dir_from_latlon(10.0, 10.0)), 17)).is_none());
    }

    #[test]
    fn ramp_rises_along_its_heading() {
        let d = dir_from_latlon(20.0, 30.0);
        let (east, _) = east_north(d);
        let e = Edits::parse(&[2.0, 10.0, d.x, d.y, d.z, 50.0, east.x, east.y, east.z, 20.0, 8.0, 4.0]);
        let l = e.near(Key::at(to_face(d), 17)).unwrap();
        let h = |x: f64| l.apply(step(d, x, 0.0), 50.0, 0.64).0;
        assert!(h(-9.5) < 50.2 && h(0.0) > 51.0 && h(9.8) > 53.8 && h(12.0) == 50.0);
    }

    #[test]
    fn damaged_records_are_ignored() {
        assert!(Edits::parse(&[1.0, 500.0, 3.0]).list.is_empty());
        assert!(Edits::parse(&[9.0, 1.0, 3.0, 0.0]).list.is_empty());
    }
}
