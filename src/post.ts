// Final picture: a float buffer with real depth, bloom, exposure, film curve, and a little lens.
import {
  AdditiveBlending, BufferAttribute, BufferGeometry, DepthTexture, FloatType, HalfFloatType, LinearFilter, Mesh, NoBlending, OrthographicCamera, RGBAFormat, Scene, ShaderMaterial, Vector2,
  WebGLRenderTarget, type PerspectiveCamera, type WebGLRenderer,
} from 'three';

const tri = new BufferGeometry();
tri.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
const VERT = 'varying vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }';
const pass = (fragmentShader: string, uniforms: Record<string, { value: unknown }>, additive = false) =>
  new ShaderMaterial({ vertexShader: VERT, fragmentShader, uniforms, depthTest: false, depthWrite: false, transparent: additive, blending: additive ? AdditiveBlending : NoBlending });

export class Post {
  private main!: WebGLRenderTarget;
  private mips: WebGLRenderTarget[] = [];
  private quad = new Mesh(tri);
  private scene = new Scene();
  private cam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private down = pass(`uniform sampler2D t; uniform vec2 px; uniform float first; varying vec2 vUv;
    vec3 s(vec2 o) { vec3 c = min(texture2D(t, vUv + o * px).rgb, vec3(40.0)); return first > 0.5 ? c * smoothstep(0.9, 2.2, max(c.r, max(c.g, c.b))) : c; }
    void main() { gl_FragColor = vec4((s(vec2(0.0)) * 4.0 + s(vec2(-1.0)) + s(vec2(1.0)) + s(vec2(-1.0, 1.0)) + s(vec2(1.0, -1.0))) / 8.0, 1.0); }`,
    { t: { value: null }, px: { value: new Vector2() }, first: { value: 0 } });
  private up = pass(`uniform sampler2D t; uniform vec2 px; varying vec2 vUv;
    void main() { vec3 c = vec3(0.0); for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) c += texture2D(t, vUv + vec2(i, j) * px).rgb * float((2 - abs(i)) * (2 - abs(j)));
      gl_FragColor = vec4(c / 16.0, 1.0); }`, { t: { value: null }, px: { value: new Vector2() } }, true);
  private out = pass(`uniform sampler2D t, b; uniform float exposure, bloom, time, rush, fade; uniform vec2 px; varying vec2 vUv;
    // fitted film curve (after Hill's ACES): soft shoulder, warm dust keeps its hue
    vec3 film(vec3 c) {
      const mat3 a = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
      const mat3 z = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
      c = a * c; c = (c * (c + 0.0245786) - 0.000090537) / (c * (0.983729 * c + 0.4329510) + 0.238081); return clamp(z * c, 0.0, 1.0);
    }
    float rnd(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
    void main() {
      vec2 d = vUv - 0.5; float r2 = dot(d, d);
      vec3 c = texture2D(t, vUv).rgb;
      if (rush > 0.01) {
        // speed smears the edges of the view, never the middle
        float k = rush * smoothstep(0.06, 0.42, r2) * 0.045, j = rnd(vUv + fract(time));
        for (int i = 1; i < 7; i++) c += texture2D(t, vUv - d * k * (float(i) + j - 0.5)).rgb;
        c /= 7.0;
      }
      c = (c + texture2D(b, vUv).rgb * bloom) * exposure * (1.0 - 0.55 * r2);
      c = film(c);
      c = pow(c, vec3(1.0 / 2.2));
      c += (rnd(vUv * 1.7 + fract(time * 1.3)) - 0.5) * 0.018;
      gl_FragColor = vec4(c * fade, 1.0);
    }`, { t: { value: null }, b: { value: null }, exposure: { value: 1 }, bloom: { value: 0.05 }, time: { value: 0 }, rush: { value: 0 }, fade: { value: 1 }, px: { value: new Vector2() } });
  exposure = 1;
  rush = 0;
  fade = 1;

  constructor(private renderer: WebGLRenderer, private samples: number, private bloom: boolean) {
    this.scene.add(this.quad);
    this.quad.frustumCulled = false;
  }

  resize(w: number, h: number, samples = this.samples, bloom = this.bloom) {
    this.samples = samples;
    this.bloom = bloom;
    this.main?.depthTexture?.dispose();
    this.main?.dispose();
    this.mips.forEach((m) => m.dispose());
    this.main = new WebGLRenderTarget(w, h, { type: HalfFloatType, format: RGBAFormat, samples, depthTexture: new DepthTexture(w, h, FloatType) });
    this.mips = [];
    for (let i = 1; i <= (bloom ? 6 : 0) && Math.min(w, h) >> i > 4; i++)
      this.mips.push(new WebGLRenderTarget(w >> i, h >> i, { type: HalfFloatType, depthBuffer: false, minFilter: LinearFilter, magFilter: LinearFilter }));
  }

  private blit(m: ShaderMaterial, to: WebGLRenderTarget | null) {
    this.quad.material = m;
    this.renderer.setRenderTarget(to);
    this.renderer.render(this.scene, this.cam);
  }

  render(scene: Scene, camera: PerspectiveCamera, time: number) {
    const r = this.renderer;
    r.setRenderTarget(this.main);
    r.clear();
    r.render(scene, camera);
    r.autoClear = false;
    let from = this.main;
    this.mips.forEach((m, i) => {
      const u = this.down.uniforms;
      u.t.value = from.texture;
      u.px.value.set(1 / from.width, 1 / from.height);
      u.first.value = i === 0 ? 1 : 0;
      this.blit(this.down, m);
      from = m;
    });
    for (let i = this.mips.length - 1; i > 0; i--) {
      this.up.uniforms.t.value = this.mips[i].texture;
      this.up.uniforms.px.value.set(1 / this.mips[i].width, 1 / this.mips[i].height);
      this.blit(this.up, this.mips[i - 1]);
    }
    const u = this.out.uniforms;
    u.t.value = this.main.texture;
    u.b.value = this.mips[0]?.texture ?? this.main.texture;
    u.bloom.value = this.mips.length ? 0.045 : 0;
    u.exposure.value = this.exposure;
    u.time.value = time;
    u.rush.value = this.rush;
    u.fade.value = this.fade;
    this.blit(this.out, null);
    r.autoClear = true;
  }
}
