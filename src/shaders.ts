// GLSL shared by the ground, the rocks, the dust and the sky: one atmosphere, so everything fades into the same air.

/** Where the colour map is pale and not red, far from the equator, it shows ice. */
const ICE = /* glsl */ `
float iceAt(vec3 c, float sinLat) {
  float l = dot(c, vec3(0.30, 0.55, 0.15));
  return smoothstep(0.80, 0.92, abs(sinLat)) * smoothstep(0.17, 0.34, l) * smoothstep(2.6, 1.5, c.r / max(c.b, 0.004));
}`;

export const ATMOSPHERE = /* glsl */ `
uniform vec3 uSun;    // toward the sun
uniform vec3 uUp;     // up at the camera
uniform float uAlt;   // camera altitude, m
uniform float uTau;   // dust optical depth, straight up from the datum
const float SCALE_H = 11100.0;
const float RADIUS = 3396190.0;

float airmass(float h) { return 1.0 / (max(h, 0.0) + 0.045 * exp(-9.0 * max(h, 0.0))); }
float dens(float alt) { return exp(-clamp(alt, -8000.0, 400000.0) / SCALE_H); }

float hg(float mu, float g) { float g2 = g * g; return (1.0 - g2) / pow(1.0 + g2 - 2.0 * g * mu, 1.5); }

// Light scattered toward the eye by dusty air thick enough to be opaque. mu: cosine to the sun; sh: sine of sun height.
// Mars is the reverse of Earth: butterscotch by day, blue around a low sun.
vec3 airlight(float mu, float sh) {
  float day = smoothstep(-0.20, 0.20, sh);
  float high = smoothstep(0.0, 0.40, sh);
  vec3 dust = mix(vec3(0.46, 0.255, 0.165), vec3(1.13, 0.735, 0.495), high);
  vec3 c = dust * (0.62 + 0.13 * hg(mu, 0.45));
  c += mix(vec3(0.33, 0.47, 0.66), vec3(0.60, 0.58, 0.54), high) * (0.055 * hg(mu, 0.80) + 0.010 * hg(mu, 0.95));
  return c * day * day + vec3(0.0022, 0.0026, 0.0040);
}

// Direct sunlight that makes it down to a given altitude.
vec3 sunlight(float sh, float alt) {
  float t = uTau * dens(alt) * airmass(sh) * smoothstep(-0.05, 0.02, sh);
  return vec3(1.0, 0.925, 0.83) * 3.3 * exp(-t * vec3(0.42, 0.50, 0.60)) * smoothstep(-0.015, 0.02, sh);
}

// Light from the whole sky on level ground.
vec3 skylight(float sh, float alt) {
  float day = smoothstep(-0.20, 0.25, sh);
  float thick = 1.0 - exp(-uTau * dens(alt) * 1.6);
  return mix(vec3(0.34, 0.27, 0.24), vec3(0.94, 0.68, 0.50), smoothstep(0.0, 0.4, sh)) * (day * day * thick * 0.95) + vec3(0.020, 0.021, 0.028);
}

// Haze between the camera and something at offset v whose altitude is alt.
vec3 haze(vec3 color, vec3 v, float alt, float sh) {
  float d = length(v);
  float a = clamp(uAlt, -8000.0, 4e5), b = clamp(alt, -8000.0, 4e5);
  float x = (b - a) / SCALE_H;
  float mean = abs(x) < 1e-3 ? dens(a) : dens(a) * (1.0 - exp(-x)) / x;
  // from orbit only the last stretch of the path is in air
  float len = uAlt > 4e5 ? d * 4e5 / uAlt : d;
  float t = exp(-uTau * mean * len / SCALE_H * 0.82);
  return mix(airlight(dot(v / d, uSun), sh), color, t);
}
`;

const DEPTH_V = /* glsl */ `#include <logdepthbuf_vertex>`;

export const TERRAIN_VERT = /* glsl */ `
#include <common>
#include <shadowmap_pars_vertex>
#include <logdepthbuf_pars_vertex>
attribute float aMorph;
attribute float aElev;
attribute vec3 aN;
attribute vec4 aN2;  // the coarser tile's normal, and how worn by driving
attribute vec4 aMat;
attribute vec2 aSt;
uniform vec3 uCenter;
uniform vec2 uMorph;
varying vec3 vW;
varying vec3 vN;
varying vec3 vUp;
varying vec4 vMat;
varying vec2 vSt;
varying float vElev;
varying float vWorn;
void main() {
  vUp = normalize(uCenter + position);
  vec4 w = modelMatrix * vec4(position, 1.0);
  // the camera is always at the origin: slide toward the coarser tile's surface with distance, so nothing pops
  float m = smoothstep(uMorph.x, uMorph.y, length(w.xyz));
  w.xyz += vUp * (aMorph * m);
  vN = mix(aN, aN2.xyz, m);
  vWorn = aN2.w;
  vW = w.xyz;
  vMat = aMat;
  vSt = aSt;
  vElev = aElev + aMorph * m;
  vec4 mvPosition = viewMatrix * w;
  gl_Position = projectionMatrix * mvPosition;
  ${DEPTH_V}
  #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
    vDirectionalShadowCoord[0] = directionalShadowMatrix[0] * vec4(w.xyz + normalize(vN) * directionalLightShadows[0].shadowNormalBias, 1.0);
  #endif
}`;

export const TERRAIN_FRAG = /* glsl */ `
#include <common>
#include <bsdfs>
#include <lights_pars_begin>
#include <logdepthbuf_pars_fragment>
#include <shadowmap_pars_fragment>
#include <shadowmask_pars_fragment>
precision highp sampler2DArray;
${ATMOSPHERE}
uniform sampler2D uColor;         // whole-planet colour
uniform sampler2D uPhoto;         // orbital photo of this tile or an ancestor
uniform vec4 uPhotoAt;            // offset, scale, and how much there is of it
uniform sampler2DArray uAlbedo;   // 0 sand, 1 gravel, 2 rock, 3 cliff
uniform sampler2DArray uSurface;  // normal x, normal y, height
uniform vec3 uMean[4];
uniform vec2 uOrigin;             // tile corner, metres modulo 64
uniform float uSize;
uniform vec3 uS, uT;
uniform float uDetail;
uniform float uShadowFar;
uniform float uTraced;            // 0 while the light follows the viewer round the globe
uniform vec4 uLamp[2];            // headlight position and strength
uniform vec3 uLampDir;
varying vec3 vW;
varying vec3 vN;
varying vec3 vUp;
varying vec4 vMat;
varying vec2 vSt;
varying float vElev;
varying float vWorn;

float h21(vec2 p) { p = fract(p * vec2(0.1031, 0.11369)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y);
}
// period 64 m in both axes, so it is continuous from tile to tile
float pnoise(vec2 p, float n) {
  vec2 q = p / 64.0 * n, i = floor(q), f = fract(q); f = f * f * (3.0 - 2.0 * f);
  vec2 a = mod(i, n), b = mod(i + 1.0, n);
  return mix(mix(h21(a), h21(vec2(b.x, a.y)), f.x), mix(h21(vec2(a.x, b.y)), h21(b), f.x), f.y);
}

struct Layer { vec3 c; vec2 n; float h; };
Layer layer(float i, vec2 uv, vec2 dx, vec2 dy) {
  Layer l;
  l.c = textureGrad(uAlbedo, vec3(uv, i), dx, dy).rgb / uMean[int(i)];
  vec3 s = textureGrad(uSurface, vec3(uv, i), dx, dy).rgb;
  l.n = s.xy * 2.0 - 1.0;
  l.h = s.z;
  return l;
}

${ICE}
// The Viking mosaic's colours are stretched: dark sand comes out violet and dust neon. Keep where it is red and where it is
// not, and paint that with colours rovers have measured: grey-brown basalt, rust, pale dust, ice.
vec3 marsHue(vec3 c) {
  float l = max(dot(c, vec3(0.30, 0.55, 0.15)), 0.004);
  float red = smoothstep(1.2, 4.2, c.r / max(c.b, 0.004));
  vec3 h = mix(vec3(1.60, 0.84, 0.53), vec3(1.86, 0.73, 0.36), red);
  h = mix(h, vec3(1.62, 0.86, 0.50), smoothstep(0.18, 0.42, l));
  return h;
}

Layer scaled(float i, vec2 p, vec2 dx, vec2 dy, float ka, float kb, float t) {
  Layer a = layer(i, p * ka, dx * ka, dy * ka);
  if (t < 0.02) return a;
  Layer b = layer(i, p * kb, dx * kb, dy * kb);
  a.c = mix(a.c, b.c, t); a.n = mix(a.n, b.n, t); a.h = mix(a.h, b.h, t);
  return a;
}

vec3 planetColor(vec3 up) {
  float lat = asin(clamp(up.z, -1.0, 1.0)), lon = atan(up.y, up.x);
  vec2 uv = vec2(lon / 6.2831853 + 0.5, lat / 3.14159265 + 0.5);
  // the date line: take derivatives on whichever side of it is continuous
  vec2 a = vec2(dFdx(uv.x), dFdy(uv.x)), w = vec2(fract(uv.x + 0.5));
  vec2 b = vec2(dFdx(w.x), dFdy(w.x));
  vec2 g = abs(a.x) + abs(a.y) < abs(b.x) + abs(b.y) ? a : b;
  return textureGrad(uColor, uv, vec2(g.x, dFdx(uv.y)), vec2(g.y, dFdy(uv.y))).rgb;
}

void main() {
  #include <logdepthbuf_fragment>
  float dist = length(vW);
  vec3 up = normalize(vUp);
  vec3 N = normalize(vN);
  float sh = dot(up, uSun);
  float slope = 1.0 - clamp(dot(N, up), 0.0, 1.0);

  // colour from orbit: hue from Viking, light and dark from the sharper CTX photo
  vec3 vik = planetColor(up);
  float lv = dot(vik, vec3(0.30, 0.55, 0.15));
  vec3 hue = marsHue(vik);
  // seen whole, the planet needs the contrast that nearby ground gets from its photos
  vec3 macro = hue * mix(lv, 2.1 * pow(lv, 1.42), smoothstep(2e4, 4e5, uAlt)) * 1.05;
  float photo = 0.0;
  if (uPhotoAt.w > 0.0) {
    float p = texture2D(uPhoto, (uPhotoAt.xy + vSt * uPhotoAt.z) * (255.0 / 256.0) + 0.5 / 256.0).r;
    photo = smoothstep(0.004, 0.02, p) * uPhotoAt.w;
    float tone = 0.026 + 0.50 * pow(p, 1.7);
    // up close a 5 m pixel is a blur: let the ground's own grain take over
    float near = 1.0 - smoothstep(30.0, 500.0, dist);
    tone = mix(tone, mix(tone, 0.19, 0.30), near);
    macro = mix(macro, hue * tone, photo);
  }

  float ice = iceAt(vik, up.z);
  macro = mix(macro, vec3(0.63, 0.66, 0.70) * (0.72 + 0.28 * clamp(dot(macro, vec3(1.6)), 0.0, 1.4)), ice);
  float rock = vMat.x, sand = vMat.y;
  vec3 albedo = macro;
  float ao = vMat.z;
  float gloss = 0.0;
  float fade = uDetail * (1.0 - smoothstep(1500.0, 6000.0, dist));
  if (fade > 0.0) {
    vec2 D = uOrigin + vSt * uSize;
    vec2 dx = dFdx(D), dy = dFdy(D);
    float dzx = dFdx(vElev), dzy = dFdy(vElev);
    float n1 = pnoise(D, 9.0), n2 = pnoise(D, 31.0);
    // two scales of each ground, blended by noise, so the tiling does not show
    float k = 1.0 / 64.0;
    vec3 dc; vec2 dn; float dh;
    float mixG = smoothstep(0.34, 0.70, n1 * 0.6 + n2 * 0.4 - sand * 0.7 + slope);
    // textures grow with distance, 4 m up to 64 m across, to fill the gap between a photo's 5 m pixels and the screen's
    float zl = clamp(log2(max(dist, 1.0) / 11.0), 0.0, 4.0), zi = floor(zl), zb = smoothstep(0.25, 0.75, zl - zi);
    float ka = k * exp2(4.0 - zi), kb = ka * 0.5;
    if (zb < 0.02) kb = ka;
    // only the grounds that show are read
    Layer sa, ga;
    if (mixG < 0.98) sa = scaled(0.0, D, dx, dy, ka, kb, zb);
    if (mixG > 0.02) ga = scaled(1.0, D.yx, dx.yx, dy.yx, ka, kb, zb);
    ga.n = ga.n.yx;
    float gravel = mixG;
    if (mixG >= 0.98) { gravel = 1.0; dc = ga.c; dn = ga.n; dh = ga.h; }
    else if (mixG <= 0.02) { gravel = 0.0; dc = sa.c; dn = sa.n; dh = sa.h; }
    else {
      // stones stand proud of the sand that drifts between them
      gravel = smoothstep(0.25, 0.75, mixG + (ga.h - 0.5) * 0.45);
      dc = mix(sa.c, ga.c, gravel); dn = mix(sa.n, ga.n, gravel); dh = mix(sa.h, ga.h, gravel);
    }
    // hand-high ripples in the sand
    if (sand > 0.02 && dist < 60.0) {
      float w = (n1 - 0.5) * 2.2 + (n2 - 0.5) * 0.7;
      float q = D.x * 6.2831853 + D.y * 4.7123890 + w * 6.0; // whole waves in 64 m
      float r = cos(q) * sand * (1.0 - smoothstep(18.0, 60.0, dist)) * (1.0 - gravel);
      dn += vec2(0.80, 0.60) * r * 0.42;
      dc *= 1.0 + 0.10 * sin(q) * sand * (1.0 - smoothstep(18.0, 60.0, dist));
    }
    vec3 dNorm = uS * dn.x + uT * dn.y;

    // a dirt track: packed smooth and dark, with two pairs of ruts
    if (vWorn > 0.0) {
      float w = vWorn + (n2 - 0.5) * 0.07, on = smoothstep(0.02, 0.34, w);
      float rut = exp(-pow((w - 0.62) / 0.055, 2.0)) + 0.7 * exp(-pow((w - 0.78) / 0.045, 2.0));
      dc *= 1.0 - on * (0.20 + 0.10 * n1) - on * min(rut, 1.0) * 0.24;
      dn *= 1.0 - 0.55 * on;
    }
    // bedrock and cliffs: from above where flat, from the side where steep
    float rk = smoothstep(0.30, 0.62, rock + (0.5 - dh) * 0.30 + (n2 - 0.5) * 0.35);
    if (rk > 0.0) {
      vec3 ln = vec3(dot(N, uS), dot(N, uT), dot(N, up));
      float side = smoothstep(0.16, 0.50, 1.0 - abs(ln.z));
      vec3 rc = vec3(1.0), rn = vec3(0.0);
      float rh = 0.5;
      if (side < 0.98) {
        Layer ra = scaled(2.0, D, dx, dy, ka, kb, zb);
        rc = ra.c; rn = uS * ra.n.x + uT * ra.n.y; rh = ra.h;
      }
      if (side > 0.02) {
        float sx = step(0.5, abs(ln.x) / (abs(ln.x) + abs(ln.y) + 1e-4));
        vec2 us = mix(vec2(D.x, vElev), vec2(D.y, vElev), sx);
        vec2 ux = mix(vec2(dx.x, dzx), vec2(dx.y, dzx), sx), uy = mix(vec2(dy.x, dzy), vec2(dy.y, dzy), sx);
        // beds are wider than they are high
        Layer ca = scaled(3.0, us, ux, uy, max(ka * 0.5, k), max(kb * 0.5, k), zb);
        vec3 along = mix(uS, uT, sx);
        rc = mix(rc, ca.c, side);
        rn = mix(rn, (along * ca.n.x + up * ca.n.y) * 1.25, side);
        rh = mix(rh, ca.h, side);
      }
      // dust settles in the low, level parts of the rock
      float bare = rk * smoothstep(0.10, 0.42, rh + slope * 1.5 + rock * 0.12);
      dc = mix(dc, rc, bare);
      dNorm = mix(dNorm, rn * 1.35, bare);
      dh = mix(dh, rh, rk);
      float lm = dot(macro, vec3(0.30, 0.55, 0.15));
      macro = mix(macro, mix(macro, lm * vec3(1.52, 0.91, 0.62), 0.60), bare);
    }
    dc = mix(vec3(dot(dc, vec3(0.333))), dc, 0.45);
    albedo = mix(macro, macro * dc, fade * 0.95);
    // broad stains and drifts between a texture's repeat and a photo pixel
    albedo *= mix(1.0, 0.80 + 0.40 * (n1 * 0.55 + n2 * 0.45), fade);
    float nf = fade * mix(1.0, 0.75, smoothstep(200.0, 1500.0, dist));
    N = normalize(N + dNorm * 0.72 * nf);
    ao *= mix(1.0, 0.62 + 0.38 * smoothstep(0.05, 0.60, dh), nf);
    gloss = rk * 0.03 + ice * (0.05 + 0.35 * smoothstep(0.72, 0.95, n2) * (1.0 - smoothstep(20.0, 90.0, dist)));
  }
  // beds of different hardness and colour, seen across a whole wall
  if (rock > 0.05 && dist < 60000.0) {
    float bed = vnoise(vec2(vElev * 0.045, 3.7)) * 0.6 + vnoise(vec2(vElev * 0.17, 9.1)) * 0.4;
    albedo *= mix(1.0, 0.66 + 0.68 * bed, rock * smoothstep(0.05, 0.30, slope) * (1.0 - smoothstep(20000.0, 60000.0, dist)));
  }

  float ndl = dot(N, uSun);
  float lit = max(ndl, 0.0);
  // the far shadow is traced in the elevation model, the near one drawn from the car, rocks and bumps
  float traced = mix(1.0, vMat.w, uTraced);
  float shadow = traced;
  if (dist < uShadowFar) shadow *= mix(getShadowMask(), 1.0, smoothstep(uShadowFar * 0.75, uShadowFar, dist));
  vec3 V = -vW / dist;
  // dust reflects back toward the light: flat-looking ground, a little brighter with the sun behind you
  float back = pow(max(dot(V, uSun), 0.0), 6.0);
  vec3 sunC = sunlight(sh, vElev);
  vec3 L = sunC * lit * shadow * (0.92 + 0.22 * back);
  vec3 sky = skylight(sh, vElev);
  float open = 0.5 + 0.5 * dot(N, up);
  L += sky * ao * open;
  // light bounced off the ground around
  L += (sunC * max(sh, 0.0) * traced * 0.14 + sky * 0.10) * vec3(0.80, 0.42, 0.24) * (1.0 - open * 0.6) * ao;
  vec3 c = albedo * L;
  c += gloss * sunC * shadow * pow(max(dot(N, normalize(V + uSun)), 0.0), 24.0);
  for (int i = 0; i < 2; i++) {
    vec3 r = vW - uLamp[i].xyz;
    float rd = length(r);
    if (uLamp[i].w > 0.0 && rd < 260.0) {
      vec3 rn = r / rd;
      float cone = (0.10 * smoothstep(0.55, 0.9, dot(rn, uLampDir)) + 0.90 * smoothstep(0.86, 0.992, dot(rn, uLampDir)));
      c += albedo * vec3(1.0, 0.94, 0.84) * (uLamp[i].w * cone * max(dot(N, -rn), 0.0) / (1.0 + 0.0035 * rd * rd));
    }
  }
  gl_FragColor = vec4(haze(c, vW, vElev, sh), 1.0);
}`;

/** Colour of the soil around the camera, for things that lie on it or are thrown up from it. */
export const SOIL = /* glsl */ `
${ICE}
uniform sampler2D uColor;
uniform vec2 uGround;
vec3 localSoil() {
  vec3 c = textureLod(uColor, uGround, 1.0).rgb;
  vec3 soil = vec3(1.80, 0.76, 0.40) * clamp(dot(c, vec3(0.30, 0.55, 0.15)), 0.05, 0.22);
  return mix(soil, vec3(0.52, 0.50, 0.49), iceAt(c, sin((uGround.y - 0.5) * 3.14159265)));
}`;

const ROCK_PLACE = /* glsl */ `
attribute vec4 iPos;   // offset, size
attribute vec4 iRot;
attribute vec4 iMisc;  // tone, fade distance, variant
vec3 turn(vec4 q, vec3 v) { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
`;

export const ROCK_VERT = /* glsl */ `
#include <common>
#include <shadowmap_pars_vertex>
#include <logdepthbuf_pars_vertex>
${ROCK_PLACE}
${SOIL}
uniform vec3 uShift;
varying vec3 vW;
varying vec3 vN;
varying vec2 vUv;
varying vec4 vRock;  // variant, tone, height above its base (in sizes), size
varying vec3 vGround;
void main() {
  vec3 c = iPos.xyz + uShift;
  float d = length(c);
  float grow = 1.0 - smoothstep(iMisc.y * 0.80, iMisc.y, d);
  vec3 p = turn(iRot, position * iPos.w * grow);
  vN = turn(iRot, normal);
  vUv = uv;
  vRock = vec4(iMisc.z, iMisc.x, position.y, iPos.w);
  vGround = localSoil();
  vec4 w = vec4(c + p, 1.0);
  vW = w.xyz;
  vec4 mvPosition = viewMatrix * w;
  gl_Position = projectionMatrix * mvPosition;
  ${DEPTH_V}
  #if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
    vDirectionalShadowCoord[0] = directionalShadowMatrix[0] * vec4(w.xyz + vN * directionalLightShadows[0].shadowNormalBias, 1.0);
  #endif
}`;

export const ROCK_DEPTH_VERT = /* glsl */ `
${ROCK_PLACE}
uniform vec3 uShift;
void main() {
  vec3 c = iPos.xyz + uShift;
  float grow = 1.0 - smoothstep(iMisc.y * 0.80, iMisc.y, length(c));
  gl_Position = projectionMatrix * viewMatrix * vec4(c + turn(iRot, position * iPos.w * grow), 1.0);
}`;
export const DEPTH_FRAG = /* glsl */ `void main() { gl_FragColor = vec4(1.0); }`;

export const ROCK_FRAG = /* glsl */ `
#include <common>
#include <bsdfs>
#include <lights_pars_begin>
#include <logdepthbuf_pars_fragment>
#include <shadowmap_pars_fragment>
#include <shadowmask_pars_fragment>
precision highp sampler2DArray;
${ATMOSPHERE}
uniform sampler2DArray uRockAlbedo;
uniform sampler2DArray uRockNormal;
uniform vec3 uRockMean[8];
uniform float uShadowFar;
uniform vec4 uLamp[2];
uniform vec3 uLampDir;
varying vec3 vW;
varying vec3 vN;
varying vec2 vUv;
varying vec4 vRock;
varying vec3 vGround;
void main() {
  #include <logdepthbuf_fragment>
  float dist = length(vW);
  vec3 N = normalize(vN);
  int v = int(vRock.x + 0.5);
  // tangent frame from screen derivatives
  vec3 q0 = dFdx(vW), q1 = dFdy(vW);
  vec2 s0 = dFdx(vUv), s1 = dFdy(vUv);
  vec3 T = cross(q1, N) * s0.x + cross(N, q0) * s1.x, B = cross(q1, N) * s0.y + cross(N, q0) * s1.y;
  float m = max(dot(T, T), dot(B, B));
  vec3 nm = texture(uRockNormal, vec3(vUv, float(v))).xyz * 2.0 - 1.0;
  if (m > 0.0) { float k = inversesqrt(m); N = normalize(T * k * nm.x + B * k * nm.y + N * max(nm.z, 0.2)); }
  vec3 tex = texture(uRockAlbedo, vec3(vUv, float(v))).rgb / uRockMean[v];
  tex = pow(tex, vec3(0.72));
  tex = mix(vec3(dot(tex, vec3(0.333))), tex, 0.16);
  float g = dot(vGround, vec3(0.30, 0.55, 0.15));
  // pale buff slabs through to dark basalt, all a little dusty
  vec3 pale = vec3(0.40, 0.255, 0.165), dark = vec3(0.115, 0.082, 0.064);
  vec3 base = mix(dark, pale, smoothstep(0.05, 0.55, vRock.y));
  base = mix(base, base * (vGround / max(g, 0.02)), 0.35);
  vec3 soil = vGround * 0.86;
  float dust = smoothstep(0.45, 0.95, dot(N, uUp)) * 0.42 + (1.0 - smoothstep(0.02, 0.34, vRock.z)) * 0.65;
  vec3 albedo = mix(base * tex, soil, clamp(dust, 0.0, 0.85));
  float sh = dot(uUp, uSun);
  float shadow = 1.0;
  if (dist < uShadowFar) shadow = mix(getShadowMask(), 1.0, smoothstep(uShadowFar * 0.75, uShadowFar, dist));
  vec3 V = -vW / dist;
  vec3 sunC = sunlight(sh, uAlt), sky = skylight(sh, uAlt);
  float open = 0.5 + 0.5 * dot(N, uUp), low = 0.45 + 0.55 * smoothstep(0.0, 0.45, vRock.z);
  vec3 L = sunC * max(dot(N, uSun), 0.0) * shadow + sky * open * low;
  L += (sunC * max(sh, 0.0) * 0.16 + sky * 0.10) * vec3(0.80, 0.42, 0.24) * (1.0 - open * 0.6);
  vec3 c = albedo * L + 0.035 * sunC * shadow * pow(max(dot(N, normalize(V + uSun)), 0.0), 30.0);
  for (int i = 0; i < 2; i++) {
    vec3 r = vW - uLamp[i].xyz;
    float rd = length(r);
    if (uLamp[i].w > 0.0 && rd < 260.0) {
      vec3 rn = r / rd;
      c += albedo * (uLamp[i].w * (0.10 * smoothstep(0.55, 0.9, dot(rn, uLampDir)) + 0.90 * smoothstep(0.86, 0.992, dot(rn, uLampDir))) * max(dot(N, -rn), 0.0) / (1.0 + 0.0035 * rd * rd));
    }
  }
  gl_FragColor = vec4(haze(c, vW, uAlt, sh), 1.0);
}`;

export const SKY_VERT = /* glsl */ `
varying vec3 vDir;
uniform mat4 uInvProj;
uniform mat3 uCamRot;
void main() {
  vec4 v = uInvProj * vec4(position.xy, 0.5, 1.0);
  vDir = uCamRot * (v.xyz / v.w);
  gl_Position = vec4(position.xy, SKY_DEPTH, 1.0);
}`;

export const SKY_FRAG = /* glsl */ `
#include <common>
${ATMOSPHERE}
varying vec3 vDir;
float hash13(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
float noise3(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash13(i), hash13(i + vec3(1, 0, 0)), f.x), mix(hash13(i + vec3(0, 1, 0)), hash13(i + vec3(1, 1, 0)), f.x), f.y),
             mix(mix(hash13(i + vec3(0, 0, 1)), hash13(i + vec3(1, 0, 1)), f.x), mix(hash13(i + vec3(0, 1, 1)), hash13(i + vec3(1, 1, 1)), f.x), f.y), f.z);
}
vec3 stars(vec3 d) {
  vec3 c = vec3(0.0);
  for (int k = 0; k < 2; k++) {
    float s = k == 0 ? 90.0 : 220.0;
    vec3 p = d * s, i = floor(p);
    float h = hash13(i + float(k) * 71.0);
    if (h > 0.955) {
      vec3 o = vec3(hash13(i + 1.3), hash13(i + 2.7), hash13(i + 4.1)) * 0.6 + 0.2;
      float r = length(fract(p) - o);
      float b = pow(hash13(i + 9.0), 5.0) * 4.0 + 0.22;
      c += mix(vec3(1.0, 0.82, 0.66), vec3(0.72, 0.84, 1.0), hash13(i + 5.0)) * b * smoothstep(k == 0 ? 0.10 : 0.16, 0.0, r);
    }
  }
  // the Milky Way: a soft band, mottled by dark lanes
  float x = dot(d, normalize(vec3(0.48, -0.62, 0.62)));
  float cloud = noise3(d * 5.0) * 0.6 + noise3(d * 13.0) * 0.3 + noise3(d * 31.0) * 0.1;
  float band = exp(-pow(x * 3.4, 2.0)) * smoothstep(0.28, 0.75, cloud + 0.18 * exp(-pow(x * 9.0, 2.0)));
  return c + band * vec3(0.030, 0.026, 0.031);
}
void main() {
  vec3 d = normalize(vDir);
  float h = dot(d, uUp), r0 = RADIUS + uAlt;
  float mu = dot(d, uSun);
  vec3 at = uUp;        // up where the light we see was scattered
  float col;            // air along the ray, in scale heights
  float e0 = dens(uAlt);
  float low = r0 * sqrt(max(1.0 - h * h, 0.0)) - RADIUS;  // lowest point of the ray's line
  if (h >= 0.0) col = e0 * airmass(h);
  else {
    float full = dens(low) * 44.0;
    col = low > -9000.0 ? max(full - e0 * airmass(-h), 0.0) + (uAlt < 60000.0 ? e0 * 6.0 : 0.0) : 60.0;
    at = normalize(uUp * r0 + d * (-r0 * h));
    if (uAlt < 60000.0) at = uUp;
  }
  float sh = dot(at, uSun);
  float t = exp(-uTau * col * (uAlt < 60000.0 ? 2.1 : 0.82));
  vec3 c = airlight(mu, sh) * (1.0 - t);
  c += stars(d) * pow(t, 0.4) * (1.0 - smoothstep(-0.22, 0.02, dot(uUp, uSun)) * exp(-max(uAlt, 0.0) / 30000.0));
  // the sun, two thirds the size it has on Earth
  float disc = smoothstep(0.9999925, 0.9999955, mu);
  if (low > -4000.0 || h > 0.0) c += disc * t * vec3(1.0, 0.95, 0.88) * 90.0;
  gl_FragColor = vec4(c, 1.0);
}`;
