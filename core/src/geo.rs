//! Planet geometry: vectors, latitude/longitude and the equal-angle cube sphere the terrain quadtree lives on.
//! All positions are planet-centred, planet-fixed metres in f64: x to 0°E, y to 90°E, z to the north pole.

use std::f64::consts::{FRAC_PI_4, PI};
use std::ops::{Add, AddAssign, Mul, Neg, Sub, SubAssign};

/// Radius of the sphere every source raster is mapped on (IAU Mars 2015), metres.
pub const R: f64 = 3_396_190.0;
pub const GRAVITY: f64 = 3.71;
/// Width of one cube face along the ground, metres.
pub const FACE_M: f64 = R * PI / 2.0;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct V3 {
    pub x: f64,
    pub y: f64,
    pub z: f64,
}

pub const fn v3(x: f64, y: f64, z: f64) -> V3 {
    V3 { x, y, z }
}

impl V3 {
    pub const ZERO: V3 = v3(0.0, 0.0, 0.0);
    pub fn dot(self, o: V3) -> f64 {
        self.x * o.x + self.y * o.y + self.z * o.z
    }
    pub fn cross(self, o: V3) -> V3 {
        v3(self.y * o.z - self.z * o.y, self.z * o.x - self.x * o.z, self.x * o.y - self.y * o.x)
    }
    pub fn len(self) -> f64 {
        self.dot(self).sqrt()
    }
    pub fn norm(self) -> V3 {
        let l = self.len();
        if l > 0.0 {
            self * (1.0 / l)
        } else {
            self
        }
    }
    /// The part of `self` perpendicular to the unit vector `n`.
    pub fn reject(self, n: V3) -> V3 {
        self - n * self.dot(n)
    }
    pub fn lerp(self, o: V3, t: f64) -> V3 {
        self + (o - self) * t
    }
}
impl Add for V3 {
    type Output = V3;
    fn add(self, o: V3) -> V3 {
        v3(self.x + o.x, self.y + o.y, self.z + o.z)
    }
}
impl Sub for V3 {
    type Output = V3;
    fn sub(self, o: V3) -> V3 {
        v3(self.x - o.x, self.y - o.y, self.z - o.z)
    }
}
impl Mul<f64> for V3 {
    type Output = V3;
    fn mul(self, s: f64) -> V3 {
        v3(self.x * s, self.y * s, self.z * s)
    }
}
impl Neg for V3 {
    type Output = V3;
    fn neg(self) -> V3 {
        self * -1.0
    }
}
impl AddAssign for V3 {
    fn add_assign(&mut self, o: V3) {
        *self = *self + o;
    }
}
impl SubAssign for V3 {
    fn sub_assign(&mut self, o: V3) {
        *self = *self - o;
    }
}

/// Unit quaternion, (w, x, y, z).
#[derive(Clone, Copy, Debug)]
pub struct Quat {
    pub w: f64,
    pub v: V3,
}

impl Quat {
    pub fn rotate(self, p: V3) -> V3 {
        let t = self.v.cross(p) * 2.0;
        p + t * self.w + self.v.cross(t)
    }
    pub fn inv(self) -> Quat {
        Quat { w: self.w, v: -self.v }
    }
    /// Advance by angular velocity `om` (world frame) over `dt`.
    pub fn integrate(self, om: V3, dt: f64) -> Quat {
        let h = om * (0.5 * dt);
        let w = self.w - h.dot(self.v);
        let v = self.v + h * self.w + h.cross(self.v);
        let l = (w * w + v.dot(v)).sqrt();
        Quat { w: w / l, v: v * (1.0 / l) }
    }
    /// A step of `t` (0..1) toward another orientation, the short way round.
    pub fn toward(self, o: Quat, t: f64) -> Quat {
        let s = if self.w * o.w + self.v.dot(o.v) < 0.0 { -1.0 } else { 1.0 };
        let (w, v) = (mix(self.w, o.w * s, t), self.v.lerp(o.v * s, t));
        let l = (w * w + v.dot(v)).sqrt().max(1e-9);
        Quat { w: w / l, v: v * (1.0 / l) }
    }
    /// From three orthonormal columns (images of the body x, y and z axes).
    pub fn from_axes(x: V3, y: V3, z: V3) -> Quat {
        let t = x.x + y.y + z.z;
        let (w, v) = if t > 0.0 {
            let s = (t + 1.0).sqrt() * 2.0;
            (0.25 * s, v3((y.z - z.y) / s, (z.x - x.z) / s, (x.y - y.x) / s))
        } else if x.x > y.y && x.x > z.z {
            let s = (1.0 + x.x - y.y - z.z).sqrt() * 2.0;
            ((y.z - z.y) / s, v3(0.25 * s, (y.x + x.y) / s, (z.x + x.z) / s))
        } else if y.y > z.z {
            let s = (1.0 + y.y - x.x - z.z).sqrt() * 2.0;
            ((z.x - x.z) / s, v3((y.x + x.y) / s, 0.25 * s, (z.y + y.z) / s))
        } else {
            let s = (1.0 + z.z - x.x - y.y).sqrt() * 2.0;
            ((x.y - y.x) / s, v3((z.x + x.z) / s, (z.y + y.z) / s, 0.25 * s))
        };
        Quat { w, v }
    }
}

pub fn dir_from_latlon(lat: f64, lon: f64) -> V3 {
    let (la, lo) = (lat.to_radians(), lon.to_radians());
    v3(la.cos() * lo.cos(), la.cos() * lo.sin(), la.sin())
}

/// Latitude and longitude in degrees of a direction (any length).
pub fn latlon(d: V3) -> (f64, f64) {
    (d.z.atan2((d.x * d.x + d.y * d.y).sqrt()).to_degrees(), d.y.atan2(d.x).to_degrees())
}

/// East and north unit vectors at `up`.
pub fn east_north(up: V3) -> (V3, V3) {
    let e = v3(-up.y, up.x, 0.0);
    let e = if e.len() < 1e-9 { v3(0.0, 1.0, 0.0) } else { e.norm() };
    (e, up.cross(e))
}

/// Face axes: centre, u, v (right-handed, so triangles wind outward).
const FACES: [(V3, V3, V3); 6] = [
    (v3(1.0, 0.0, 0.0), v3(0.0, 1.0, 0.0), v3(0.0, 0.0, 1.0)),
    (v3(0.0, 1.0, 0.0), v3(-1.0, 0.0, 0.0), v3(0.0, 0.0, 1.0)),
    (v3(-1.0, 0.0, 0.0), v3(0.0, -1.0, 0.0), v3(0.0, 0.0, 1.0)),
    (v3(0.0, -1.0, 0.0), v3(1.0, 0.0, 0.0), v3(0.0, 0.0, 1.0)),
    (v3(0.0, 0.0, 1.0), v3(0.0, 1.0, 0.0), v3(-1.0, 0.0, 0.0)),
    (v3(0.0, 0.0, -1.0), v3(0.0, 1.0, 0.0), v3(1.0, 0.0, 0.0)),
];

/// Face plus equal-angle coordinates, each in 0..1.
#[derive(Clone, Copy, Debug)]
pub struct FaceUv {
    pub face: u8,
    pub u: f64,
    pub v: f64,
}

/// The gnomonic coordinate of an equal-angle one.
pub fn warp(t: f64) -> f64 {
    ((t * 2.0 - 1.0) * FRAC_PI_4).tan()
}

pub fn face_dir_warped(face: u8, a: f64, b: f64) -> V3 {
    let (c, u, v) = FACES[face as usize];
    (c + u * a + v * b).norm()
}

pub fn face_dir(f: FaceUv) -> V3 {
    face_dir_warped(f.face, warp(f.u), warp(f.v))
}

pub fn to_face(d: V3) -> FaceUv {
    let (ax, ay, az) = (d.x.abs(), d.y.abs(), d.z.abs());
    let face = if ax >= ay && ax >= az {
        if d.x > 0.0 { 0 } else { 2 }
    } else if ay >= az {
        if d.y > 0.0 { 1 } else { 3 }
    } else if d.z > 0.0 { 4 } else { 5 };
    to_face_on(d, face)
}

pub fn to_face_on(d: V3, face: u8) -> FaceUv {
    let (c, u, v) = FACES[face as usize];
    let w = d.dot(c);
    let un = |t: f64| (t.atan() / FRAC_PI_4 + 1.0) * 0.5;
    FaceUv { face, u: un(d.dot(u) / w), v: un(d.dot(v) / w) }
}

/// A quadtree tile. Packed as face·2^43 + level·2^38 + x·2^19 + y, which stays exact in a JavaScript number.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Key {
    pub face: u8,
    pub level: u8,
    pub x: u32,
    pub y: u32,
}

impl Key {
    pub fn pack(self) -> f64 {
        ((self.face as u64) << 43 | (self.level as u64) << 38 | (self.x as u64) << 19 | self.y as u64) as f64
    }
    pub fn unpack(k: f64) -> Key {
        let k = k as u64;
        Key { face: (k >> 43) as u8, level: (k >> 38 & 31) as u8, x: (k >> 19 & 0x7ffff) as u32, y: (k & 0x7ffff) as u32 }
    }
    pub fn at(f: FaceUv, level: u8) -> Key {
        let n = (1u32 << level) as f64;
        let q = |t: f64| (t * n).clamp(0.0, n - 1.0) as u32;
        Key { face: f.face, level, x: q(f.u), y: q(f.v) }
    }
    pub fn parent(self) -> Key {
        Key { level: self.level - 1, x: self.x >> 1, y: self.y >> 1, ..self }
    }
    pub fn child(self, i: u32) -> Key {
        Key { level: self.level + 1, x: self.x * 2 + (i & 1), y: self.y * 2 + (i >> 1), ..self }
    }
    /// Width in metres.
    pub fn size(self) -> f64 {
        FACE_M / (1u64 << self.level) as f64
    }
    /// Lower corner and width in face coordinates.
    pub fn uv(self) -> (f64, f64, f64) {
        let s = 1.0 / (1u64 << self.level) as f64;
        (self.x as f64 * s, self.y as f64 * s, s)
    }
    pub fn center_dir(self) -> V3 {
        let (u, v, s) = self.uv();
        face_dir(FaceUv { face: self.face, u: u + s * 0.5, v: v + s * 0.5 })
    }
}

pub fn smoothstep(a: f64, b: f64, x: f64) -> f64 {
    let t = ((x - a) / (b - a)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}
pub fn mix(a: f64, b: f64, t: f64) -> f64 {
    a + (b - a) * t
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn face_round_trip_everywhere() {
        for i in 0..400 {
            let lat = -90.0 + (i as f64) * 0.45;
            let lon = -180.0 + (i as f64 * 37.7) % 360.0;
            let d = dir_from_latlon(lat, lon);
            let e = face_dir(to_face(d));
            assert!((d - e).len() < 1e-12, "{lat} {lon}");
            let (la, lo) = latlon(d);
            assert!((la - lat).abs() < 1e-9);
            if lat.abs() < 89.9 {
                assert!((lo - lon).abs() < 1e-9 || (lo - lon).abs() > 359.9);
            }
        }
    }

    #[test]
    fn faces_wind_outward() {
        for (c, u, v) in FACES {
            assert!((u.cross(v) - c).len() < 1e-12);
        }
    }

    #[test]
    fn key_round_trip() {
        let k = Key { face: 5, level: 17, x: 131071, y: 77777 };
        assert_eq!(Key::unpack(k.pack()), k);
        assert!(k.pack() < 9.0e15);
    }

    #[test]
    fn quat_matches_axes() {
        let up = dir_from_latlon(-3.7, -61.9);
        let (e, n) = east_north(up);
        let q = Quat::from_axes(e, n, up);
        assert!((q.rotate(v3(1.0, 0.0, 0.0)) - e).len() < 1e-9);
        assert!((q.rotate(v3(0.0, 0.0, 1.0)) - up).len() < 1e-9);
        assert!((q.inv().rotate(up) - v3(0.0, 0.0, 1.0)).len() < 1e-9);
    }
}
