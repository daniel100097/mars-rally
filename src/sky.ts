// Sky, sunlight and the reflections cars pick up. The light formulas mirror ATMOSPHERE in shaders.ts.
import {
  BackSide, BufferAttribute, BufferGeometry, Color, DirectionalLight, FogExp2, HemisphereLight, Matrix3, Matrix4, Mesh, PerspectiveCamera, PMREMGenerator,
  Scene, ShaderMaterial, SphereGeometry, Vector3, type IUniform, type WebGLRenderer, type WebGLRenderTarget,
} from 'three';
import { clamp, cross, dot, norm, smooth, type Vec } from './math';
import { ATMOSPHERE, SKY_FRAG, SKY_VERT } from './shaders';

const H = 11100;
const dens = (alt: number) => Math.exp(-clamp(alt, -8000, 4e5) / H);
const airmass = (h: number) => 1 / (Math.max(h, 0) + 0.045 * Math.exp(-9 * Math.max(h, 0)));

export class Sky {
  readonly mesh: Mesh;
  readonly sun = new DirectionalLight(0xffffff, 1);
  readonly fill = new HemisphereLight(0xffffff, 0x884422, 1);
  readonly fog = new FogExp2(0x000000, 0);
  private inv = { value: new Matrix4() };
  private rot = { value: new Matrix3() };
  private env?: WebGLRenderTarget;
  private envKey = '';
  /** 0 night … 1 full day, for headlights and the like. */
  daylight = 1;

  constructor(private air: Record<string, IUniform>, reversed: boolean) {
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
    const m = new ShaderMaterial({
      vertexShader: SKY_VERT, fragmentShader: SKY_FRAG, depthWrite: false,
      defines: { SKY_DEPTH: reversed ? '0.0' : '1.0' },
      uniforms: { ...air, uInvProj: this.inv, uCamRot: this.rot },
    });
    this.mesh = new Mesh(g, m);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 10; // after the opaque ground: only what is still empty gets shaded
    this.sun.castShadow = true;
  }

  setShadow(size: number, half: number) {
    const s = this.sun.shadow, c = s.camera;
    this.sun.castShadow = size > 0;
    if (!size) return;
    s.map?.dispose();
    s.map = null;
    s.mapSize.set(size, size);
    [c.left, c.right, c.top, c.bottom, c.near, c.far] = [-half, half, half, -half, 1, 700];
    c.updateProjectionMatrix();
    s.bias = -0.0004;
    s.normalBias = 0.07;
    s.radius = 1.6;
  }

  /** Widens or narrows the area with drawn shadows, in steps so the edges do not swim. */
  reach(half: number) {
    const c = this.sun.shadow.camera;
    if (c.right === half) return;
    [c.left, c.right, c.top, c.bottom] = [-half, half, half, -half];
    c.far = 700 + half * 2;
    c.updateProjectionMatrix();
    this.sun.shadow.normalBias = 0.07 * Math.max(1, half / 90);
  }

  update(cam: PerspectiveCamera, camPos: Vec, target: Vec, alt: number, up: Vec, sun: Vec) {
    this.inv.value.copy(cam.projectionMatrixInverse);
    this.rot.value.setFromMatrix4(cam.matrixWorld);
    const sh = dot(up, sun);
    const t = this.air.uTau.value * dens(alt);
    const a = t * airmass(sh) * smooth(-0.05, 0.02, sh);
    const k = 3.3 * Math.PI * smooth(-0.015, 0.02, sh);
    this.sun.color.setRGB(Math.exp(-a * 0.42), 0.925 * Math.exp(-a * 0.5), 0.83 * Math.exp(-a * 0.6));
    this.sun.intensity = Math.max(k, 1e-4);
    const day = smooth(-0.2, 0.25, sh), thick = 1 - Math.exp(-t * 1.6), w = smooth(0, 0.4, sh);
    this.daylight = smooth(-0.1, 0.12, sh);
    const s = day * day * thick * 0.95;
    this.fill.color.setRGB((0.34 + 0.60 * w) * s + 0.020, (0.27 + 0.41 * w) * s + 0.021, (0.24 + 0.26 * w) * s + 0.028);
    this.fill.groundColor.setRGB(0.10 * s + 0.12 * Math.max(sh, 0), 0.05 * s + 0.06 * Math.max(sh, 0), 0.025 * s + 0.032 * Math.max(sh, 0));
    this.fill.intensity = Math.PI * 0.55;
    this.fill.position.set(...up);
    this.fog.color.copy(new Color(0.46, 0.255, 0.165).lerp(new Color(1.13, 0.735, 0.495), w)).multiplyScalar(0.78 * day * day);
    this.fog.density = alt < 6e4 ? (this.air.uTau.value * dens(alt) * 0.82) / H * 0.5 : 0;

    // the shadow box follows the car in whole texels, measured on the planet, so shadow edges hold still
    if (this.sun.castShadow) {
      const half = this.sun.shadow.camera.right, texel = (2 * half) / this.sun.shadow.mapSize.x;
      const x = norm(cross(Math.abs(sun[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0], sun)), y = cross(sun, x);
      const f = (v: number) => v - Math.floor(v / texel) * texel;
      const [dx, dy] = [f(dot(target, x)), f(dot(target, y))];
      const c = [0, 1, 2].map((i) => target[i] - camPos[i] - x[i] * dx - y[i] * dy) as Vec;
      this.sun.target.position.set(...c);
      this.sun.position.set(c[0] + sun[0] * (350 + half), c[1] + sun[1] * (350 + half), c[2] + sun[2] * (350 + half));
      this.sun.shadow.camera.up.set(...y);
      this.sun.updateMatrixWorld();
      this.sun.target.updateMatrixWorld();
    } else this.sun.position.set(...sun);
  }

  /** Reflections for car paint and glass, redrawn when the light has changed. */
  reflections(renderer: WebGLRenderer, scene: Scene, up: Vec, sun: Vec, alt: number) {
    const key = [...up.map((v) => v.toFixed(2)), ...sun.map((v) => v.toFixed(2)), Math.round(alt / 3000)].join();
    if (key === this.envKey) return;
    this.envKey = key;
    const s = new Scene();
    const m = new ShaderMaterial({
      side: BackSide,
      uniforms: { uSun: { value: new Vector3(...sun) }, uUp: { value: new Vector3(...up) }, uAlt: { value: alt }, uTau: this.air.uTau },
      vertexShader: 'varying vec3 vD; void main() { vD = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: `${ATMOSPHERE}
        varying vec3 vD;
        void main() {
          vec3 d = normalize(vD); float h = dot(d, uUp), sh = dot(uUp, uSun);
          vec3 sky = airlight(dot(d, uSun), sh) * (1.0 - exp(-uTau * dens(uAlt) * airmass(h) * 2.1));
          vec3 ground = vec3(0.24, 0.12, 0.065) * (sunlight(sh, uAlt) * max(sh, 0.0) + skylight(sh, uAlt)) * 0.8;
          gl_FragColor = vec4(mix(ground, sky, smoothstep(-0.03, 0.03, h)), 1.0);
        }`,
    });
    s.add(new Mesh(new SphereGeometry(10, 48, 32), m));
    const p = new PMREMGenerator(renderer);
    const rt = p.fromScene(s, 0.02);
    p.dispose();
    this.env?.dispose();
    this.env = rt;
    scene.environment = rt.texture;
    scene.environmentIntensity = 0.9;
  }
}
