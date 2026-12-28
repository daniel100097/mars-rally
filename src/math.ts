import { Vector3 } from 'three';

export const R = 3_396_190;
export const DEG = Math.PI / 180;
export type Vec = [number, number, number];

export const dirOf = (lat: number, lon: number): Vec => {
  const a = lat * DEG, b = lon * DEG;
  return [Math.cos(a) * Math.cos(b), Math.cos(a) * Math.sin(b), Math.sin(a)];
};
export const latLonOf = (v: ArrayLike<number>): [number, number] => [
  Math.atan2(v[2], Math.hypot(v[0], v[1])) / DEG,
  Math.atan2(v[1], v[0]) / DEG,
];
export const add = (a: Vec, b: Vec, s = 1): Vec => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
export const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: Vec, s: number): Vec => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec, b: Vec): Vec => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a: Vec) => Math.hypot(a[0], a[1], a[2]);
export const norm = (a: Vec): Vec => scale(a, 1 / (len(a) || 1));
/** The part of `a` across the unit vector `n`. */
export const reject = (a: Vec, n: Vec): Vec => add(a, n, -dot(a, n));
export const lerp = (a: Vec, b: Vec, t: number): Vec => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
export const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const smooth = (a: number, b: number, x: number) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
/** East and north at a place. */
export const eastNorth = (up: Vec): [Vec, Vec] => {
  const e = Math.hypot(up[0], up[1]) < 1e-9 ? ([0, 1, 0] as Vec) : norm([-up[1], up[0], 0]);
  return [e, cross(up, e)];
};
export const toThree = (v: Vec) => new Vector3(v[0], v[1], v[2]);
/** Great-circle distance in metres between two unit directions. */
export const arc = (a: Vec, b: Vec) => R * Math.atan2(len(cross(a, b)), dot(a, b));
