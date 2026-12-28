import { file } from './assets';
import { arc, dirOf, type Vec } from './math';

export interface Place { name: string; type: string; lat: number; lon: number; km: number; dir: Vec }

export const SITES = [
  { name: 'Juventae Chasma', note: 'Canyon floor, layered ridge', lat: -3.7535, lon: -61.94 },
  { name: 'Olympus Mons', note: 'Inside the caldera, 18 km up', lat: 18.35, lon: -133.3 },
  { name: 'Jezero Crater', note: 'River delta', lat: 18.445, lon: 77.42 },
  { name: 'Gale Crater', note: 'Foot of Mount Sharp', lat: -4.62, lon: 137.41 },
  { name: 'Candor Chasma', note: 'Heart of Valles Marineris', lat: -6.45, lon: -75.6 },
  { name: 'Nili Patera', note: 'Moving dunes', lat: 8.75, lon: 67.32 },
  { name: 'Hellas Planitia', note: 'Seven km below datum', lat: -41.9, lon: 63.2 },
  { name: 'Victoria Crater', note: 'Opportunity, Meridiani', lat: -2.06, lon: -5.52 },
  { name: 'Noctis Labyrinthus', note: 'Maze of valleys', lat: -6.95, lon: -99.2 },
  { name: 'Korolev Crater', note: 'A crater full of ice', lat: 72.62, lon: 164.3 },
];

export let places: Place[] = [];

export async function loadPlaces() {
  const rows: [string, string, number, number, number][] = await fetch(file('data/places.json')).then((r) => r.json());
  places = rows.map(([name, type, lat, lon, km]) => ({ name, type, lat, lon, km, dir: dirOf(lat, lon) }));
}

/** The smallest named feature a spot lies in, or near. */
export function placeAt(dir: Vec): string {
  let best = '', size = 1e9;
  for (const p of places) {
    if (p.km >= size || p.km < 1) continue;
    if (arc(dir, p.dir) < p.km * 500 * (p.type === 'Crater' ? 1 : 0.8)) [best, size] = [p.name + (p.type === 'Crater' ? ' Crater' : ''), p.km];
  }
  return best || 'Mars';
}

export function search(q: string): Place[] {
  const s = q.trim().toLowerCase();
  const m = s.match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/);
  if (m) {
    const lat = Number(m[1]), lon = ((((Number(m[2]) + 180) % 360) + 360) % 360) - 180;
    if (Math.abs(lat) <= 90) return [{ name: `${lat}, ${lon}`, type: 'Coordinates', lat, lon, km: 0, dir: dirOf(lat, lon) }];
  }
  if (!s) return [];
  const plain = (t: string) => t.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '');
  const k = plain(s);
  return places
    .map((p) => ({ p, n: plain(p.name) }))
    .filter((x) => x.n.includes(k))
    .sort((a, b) => Number(b.n.startsWith(k)) - Number(a.n.startsWith(k)) || b.p.km - a.p.km)
    .slice(0, 12)
    .map((x) => x.p);
}

export const showAt = (lat: number, lon: number) => `${Math.abs(lat).toFixed(3)}°${lat < 0 ? 'S' : 'N'}, ${Math.abs(lon).toFixed(3)}°${lon < 0 ? 'W' : 'E'}`;
