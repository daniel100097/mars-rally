import { DataArrayTexture, LinearFilter, LinearMipmapLinearFilter, NoColorSpace, RepeatWrapping, SRGBColorSpace, Texture, Vector3 } from 'three';

export const file = (path: string) => new URL(path, document.baseURI).href;

async function bitmap(path: string) {
  const r = await fetch(file(path));
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return createImageBitmap(await r.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
}

/** A vertical strip of square images as a texture array, with each layer's mean linear colour. */
export async function layers(path: string, srgb: boolean, anisotropy: number) {
  const img = await bitmap(path);
  const n = img.width, count = img.height / n;
  const c = new OffscreenCanvas(n, n);
  const g = c.getContext('2d', { willReadFrequently: true })!;
  const data = new Uint8Array(n * n * 4 * count);
  const mean: Vector3[] = [];
  const lin = Float32Array.from({ length: 256 }, (_, i) => ((i /= 255) <= 0.04045 ? i / 12.92 : ((i + 0.055) / 1.055) ** 2.4));
  for (let i = 0; i < count; i++) {
    g.drawImage(img, 0, -i * n);
    const d = g.getImageData(0, 0, n, n).data;
    data.set(d, i * n * n * 4);
    const m = [0, 0, 0];
    for (let k = 0; k < d.length; k += 28) for (let j = 0; j < 3; j++) m[j] += lin[d[k + j]];
    mean.push(new Vector3(...m.map((v) => (v * 28) / d.length)));
  }
  img.close();
  const t = new DataArrayTexture(data, n, n, count);
  t.colorSpace = srgb ? SRGBColorSpace : NoColorSpace;
  t.wrapS = t.wrapT = RepeatWrapping;
  t.minFilter = LinearMipmapLinearFilter;
  t.magFilter = LinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = anisotropy;
  t.needsUpdate = true;
  return { texture: t, mean };
}

/** The planet's colour map, north up, v = 0 at the south pole. */
export async function planetMap(path: string) {
  const img = await bitmap(path);
  // image bitmaps ignore flipY, so turn it over here
  const c = new OffscreenCanvas(img.width, img.height);
  const g = c.getContext('2d')!;
  g.scale(1, -1);
  g.drawImage(img, 0, -img.height);
  img.close();
  const t = new Texture(c);
  t.colorSpace = SRGBColorSpace;
  t.wrapS = RepeatWrapping;
  t.minFilter = LinearMipmapLinearFilter;
  t.generateMipmaps = true;
  t.anisotropy = 4;
  t.flipY = false;
  t.needsUpdate = true;
  return t;
}
