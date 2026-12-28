// Phobos and Deimos, on their real orbits. Their true discs are tiny (Phobos a third the width of our Moon), so they are
// drawn larger than life, and they move faster than they should to make the motion visible.
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { BufferAttribute, IcosahedronGeometry, Mesh, ShaderMaterial, Vector3, type IUniform } from 'three';
import { cross, dirOf, dot, latLonOf, len, norm, scale, sub, type Vec } from './math';
import { ATMOSPHERE } from './shaders';

const BIGGER = [12, 20], FASTER = 12;
interface Moon { mesh: Mesh; orbit: number; period: number; phase: number }

function shape(axes: Vec, seed: number, craters: number, groove: boolean) {
  const ball = new IcosahedronGeometry(1, 44);
  ball.deleteAttribute('uv');
  ball.deleteAttribute('normal');
  const g = mergeVertices(ball, 1e-5), p = g.getAttribute('position'), v = new Vector3(), shade = new Float32Array(p.count);
  let s = seed;
  const r = () => ((s = (s * 16807) % 2147483647) - 1) / 2147483646;
  const pit = Array.from({ length: craters }, (_, i) => {
    const z = r() * 2 - 1, a = r() * 6.283, q = Math.sqrt(1 - z * z);
    // the first is Stickney: nine kilometres across on a moon of twenty-two
    return i === 0 && groove ? { d: new Vector3(0.62, 0.05, 0.78).normalize(), w: 0.44, k: 0.15 } : { d: new Vector3(q * Math.cos(a), q * Math.sin(a), z), w: 0.05 + 0.20 * r() ** 3, k: 0.02 + 0.03 * r() };
  });
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).normalize();
    let h = 1 + 0.05 * Math.sin(v.x * 3.1 + 1) * Math.cos(v.y * 2.7) + 0.035 * Math.sin(v.z * 6.3 + v.x * 4.4) + 0.012 * Math.sin(v.y * 17 + v.z * 13);
    let c = 0;
    for (const q of pit) {
      const d = Math.acos(Math.min(1, v.dot(q.d))) / q.w;
      if (d < 1) h -= q.k * (1 - d * d);
      else if (d < 1.35) { h += q.k * 0.18 * (1.35 - d) / 0.35; c += 0.1; }
    }
    if (groove) h -= 0.006 * Math.max(0, Math.sin(v.y * 46 + v.x * 9)) * Math.max(0, 1 - Math.abs(v.x));
    shade[i] = 1 + c + 0.12 * Math.sin(v.x * 11 + v.y * 7);
    p.setXYZ(i, v.x * h * axes[0], v.y * h * axes[1], v.z * h * axes[2]);
  }
  g.computeVertexNormals();
  g.setAttribute('aShade', new BufferAttribute(shade, 1));
  return g;
}

export class Moons {
  readonly list: Moon[];
  private t = 0;

  constructor(air: Record<string, IUniform>) {
    const mat = () => new ShaderMaterial({
      uniforms: { ...air },
      vertexShader: 'attribute float aShade; varying vec3 vN, vW; varying float vS; void main() { vS = aShade; vN = mat3(modelMatrix) * normal; vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }',
      fragmentShader: `${ATMOSPHERE}
        varying vec3 vN, vW; varying float vS;
        void main() {
          vec3 d = normalize(vW), n = normalize(vN);
          float lit = max(dot(n, uSun), 0.0), h = dot(d, uUp);
          // sunlit rock, a breath of light from Mars below, seen through the dust in front of it
          vec3 c = vec3(0.60, 0.53, 0.47) * vS * (1.9 * pow(lit, 0.8) + 0.05 * max(-dot(n, uUp), 0.0));
          float through = exp(-uTau * dens(uAlt) * airmass(max(h, 0.0)) * 0.9);
          vec3 sky = uAlt < 60000.0 ? airlight(dot(d, uSun), dot(uUp, uSun)) * (1.0 - exp(-uTau * dens(uAlt) * airmass(h) * 2.1)) : vec3(0.0);
          gl_FragColor = vec4(c * through + sky, 1.0);
        }`,
    });
    this.list = [
      { mesh: new Mesh(shape([13.0, 9.1, 11.4], 41, 46, true), mat()), orbit: 9.376e6, period: 27554, phase: 0 },
      { mesh: new Mesh(shape([7.8, 5.1, 6.0], 97, 14, false), mat()), orbit: 23.463e6, period: 109075, phase: 0 },
    ];
    for (const [i, m] of this.list.entries()) {
      m.mesh.frustumCulled = false;
      m.mesh.renderOrder = 11; // over the sky, under the dust
      m.mesh.scale.setScalar(1000 * BIGGER[i]);
    }
  }

  /** Sets the moons in the sky of a place, on the side away from the sun, so they can be seen on arrival. */
  arrange(place: Vec, sun: Vec) {
    const [, lon] = latLonOf(place), up = norm(place), east = norm(cross([0, 0, 1], up)), way = dot(sun, east) > 0 ? -1 : 1;
    this.t = 0;
    this.list[0].phase = lon + way * 34;
    this.list[1].phase = lon + way * 58;
  }

  update(cam: Vec, dt: number) {
    this.t += dt * FASTER;
    for (const m of this.list) {
      // both go round eastward; seen from the turning ground only the difference to Mars's own day shows
      const deg = m.phase + this.t * (360 / m.period - 360 / 88643), p = scale(dirOf(0, deg), m.orbit), d = sub(p, cam);
      m.mesh.position.set(...d);
      const z = norm(scale(p, -1)); // one face always to Mars
      m.mesh.up.set(0, 0, 1);
      m.mesh.lookAt(new Vector3(...z).add(m.mesh.position));
      m.mesh.visible = len(d) > 5e5;
    }
  }
}
