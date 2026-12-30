// A leaf in the air on screen: its points (bend.js puts them where they go), and what it does to the light.
//
// Light: between one sheet and the next (page, leaf, …, page) there is a pocket that is open at the head, the tail and
// the outer edges. How much of the room each point in it sees is the opening's outline as seen from there, which has an
// exact answer; the rest of what it sees is paper, lit in turn. So a page darkens softly under a leaf coming over it,
// deepest near the spine, and the leaf's underside picks up light from the page.
//
// Shadow: the leaf is laid flat onto the pages along every one of the window's many small lights, and the results are
// added up: a soft shadow, sharp where the leaf is close, without any of the usual shadow-map trouble.

import * as THREE from 'three';
import { NARC, NLAY, STATIONS } from './block.js';
import { ROWS, rowCoord } from './lightfield.js';
import { clamp, smoothstep } from './anim.js';
import { CHARTS, CU, CV, GC, GR, LeafMaths, MAXL, N1, NN, NU, NV, TILES } from './leaflight.js';

export { MAXL, NN };
// the grid the light and the shadow see a leaf by: cells across it, small near the gutter, and up the page (leaflight.js)
/** Where the columns lie across the leaf (fraction of its width). */
const UCOL = (() => {
  const h = [];
  for (let i = 0; i < NU; i++) h.push(0.5 + 0.5 * smoothstep(0, 7, i));
  const sum = h.reduce((a, b) => a + b, 0);
  const u = new Float64Array(N1);
  for (let i = 0; i < NU; i++) u[i + 1] = u[i] + h[i] / sum;
  u[NU] = 1;
  return u;
})();
export const NC = NARC + 1;
/** Rows a leaf is drawn with: the light map's own, and more between them. */
export const LV = (() => {
  const cut = [1, 1, 2, 3, 4, 5, 5, 4, 3, 2, 1, 1];
  const out = [0];
  cut.forEach((n, k) => {
    for (let i = 1; i <= n; i++) out.push(ROWS[k] + ((ROWS[k + 1] - ROWS[k]) * i) / n);
  });
  return out;
})();
export const NR = LV.length;

// ------------------------------------------------------------------ drawing the leaf
const VK = Array.from({ length: NV + 1 }, (_, j) => j / NV);
// that grid's columns and rows among the drawn ones
const AT_U = Array.from(UCOL, (u) => {
  let i = 0;
  while (i < NC - 2 && STATIONS[i + 1] < u) i++;
  return [i, clamp((u - STATIONS[i]) / (STATIONS[i + 1] - STATIONS[i]), 0, 1)];
});
const AT_V = VK.map((v) => {
  let j = 0;
  while (j < NR - 2 && LV[j + 1] < v) j++;
  return [j, clamp((v - LV[j]) / (LV[j + 1] - LV[j]), 0, 1)];
});

const LIFT = 0.006; // a page lies this far over the stack's own surface (cm) …
const OUT = STATIONS.map((t) => Math.min(1, t / 0.02)); // … but all of them start at the very bottom of the gutter

const coarse = (list, k) => {
  let i = 0;
  while (i < list.length - 2 && list[i + 1] < k) i++;
  return i + clamp((k - list[i]) / (list[i + 1] - list[i]), 0, 1);
};

/** Where the top page of either side lies: at the leaf's stations, and at the coarse grid's columns. */
export class Rest {
  constructor() {
    this.key = '';
    this.at = [0, 1].map(() => new Float32Array(NC * 4)); // x, z, normal
    this.col = [0, 1].map(() => new Float32Array(N1 * 2)); // x, z
  }

  read(shape) {
    if (shape.key === this.key) return this;
    this.key = shape.key;
    const o = NLAY * NC;
    for (let sd = 0; sd < 2; sd++) {
      const S = shape.side[sd];
      const R = this.at[sd];
      for (let i = 0; i < NC; i++) {
        const a = S.A[o + i];
        R[i * 4] = S.X[o + i];
        R[i * 4 + 1] = S.Z[o + i];
        R[i * 4 + 2] = sd ? Math.sin(a) : -Math.sin(a);
        R[i * 4 + 3] = sd ? -Math.cos(a) : Math.cos(a);
      }
      for (let k = 0, i = 0; k < N1; k++) {
        while (i < NC - 2 && STATIONS[i + 1] < UCOL[k]) i++;
        const f = clamp((UCOL[k] - STATIONS[i]) / (STATIONS[i + 1] - STATIONS[i]), 0, 1);
        this.col[sd][k * 2] = R[i * 4] + (R[i * 4 + 4] - R[i * 4]) * f;
        this.col[sd][k * 2 + 1] = R[i * 4 + 1] + (R[i * 4 + 5] - R[i * 4 + 1]) * f;
      }
    }
    return this;
  }
}
const INNER = STATIONS.findIndex((t) => t > 0.1); // inside this station a leaf lies as the part just outside it does

export class LeafMesh {
  /** The leaf's materials (bookmats.makePageMaterials): lying on the right and on the left; in the air, its front and its back. */
  constructor(rest, air) {
    const n = NC * NR;
    const g = new THREE.BufferGeometry();
    this.P = new Float32Array(n * 3);
    this.N = new Float32Array(n * 3);
    this.R = new Float32Array(n); // how far it lies on a stack: 1 on the right one … −1 on the left one
    const uv = new Float32Array(n * 2);
    const lc = new Float32Array(n * 2);
    const lm = new Float32Array(n * 2);
    const idx = [];
    for (let j = 0; j < NR; j++)
      for (let i = 0; i < NC; i++) {
        const q = j * NC + i;
        uv[q * 2] = STATIONS[i];
        uv[q * 2 + 1] = LV[j];
        lm[q * 2] = i / NARC;
        lm[q * 2 + 1] = rowCoord(LV[j]);
        let k = 0;
        while (k < NU - 1 && UCOL[k + 1] < STATIONS[i]) k++;
        lc[q * 2] = coarse(GC, k + clamp((STATIONS[i] - UCOL[k]) / (UCOL[k + 1] - UCOL[k]), 0, 1));
        lc[q * 2 + 1] = coarse(GR, LV[j] * NV);
        if (i < NC - 1 && j < NR - 1) idx.push(q, q + 1, q + NC + 1, q, q + NC + 1, q + NC);
      }
    const dyn = (a, k) => new THREE.BufferAttribute(a, k).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', dyn(this.P, 3));
    g.setAttribute('normal', dyn(this.N, 3));
    g.setAttribute('aRest', dyn(this.R, 1));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setAttribute('aLm', new THREE.BufferAttribute(lm, 2));
    g.setAttribute('aLc', new THREE.BufferAttribute(lc, 2));
    g.setIndex(idx);
    for (const face of [0, 1]) g.addGroup(0, idx.length, face); // (in the air each of its faces is drawn by itself)
    this.geometry = g;
    this.restMat = rest;
    this.airMat = air;
    // (it goes anywhere over the book: one sphere for all of that, or a finger's ray would miss it)
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 60);
    this.mesh = new THREE.Mesh(g, rest[0]);
    this.mesh.frustumCulled = false;
    this.mesh.userData.leaf = this;
  }

  moved() {
    const a = this.geometry.attributes;
    a.position.needsUpdate = a.normal.needsUpdate = a.aRest.needsUpdate = true;
  }

  /** Lie down on side sd (0 right, 1 left). */
  lie(rest, sd, H, lift = LIFT) {
    const { P, N } = this;
    const R = rest.at[sd];
    for (let j = 0; j < NR; j++)
      for (let i = 0; i < NC; i++) {
        const q = (j * NC + i) * 3;
        P[q] = R[i * 4] + R[i * 4 + 2] * lift * OUT[i];
        P[q + 1] = (LV[j] - 0.5) * H;
        P[q + 2] = R[i * 4 + 1] + R[i * 4 + 3] * lift * OUT[i];
        // (normals are the front's, whichever way up the leaf lies)
        N[q] = sd ? -R[i * 4 + 2] : R[i * 4 + 2];
        N[q + 1] = 0;
        N[q + 2] = sd ? -R[i * 4 + 3] : R[i * 4 + 3];
      }
    this.R.fill(sd ? -1 : 1);
    this.mesh.material = this.restMat[sd];
    this.moved();
  }

  /**
   * An endpaper: the leaf at a stack's foot, pasted down on the board. It bridges the joint like any leaf, and reaches
   * `over` further out than one (cm), and as far as H up and down.
   */
  paste(rest, sd, H, over) {
    this.lie(rest, sd, H, 0.008);
    const { P } = this;
    const R = rest.at[sd];
    for (let i = 1; i < NC; i++) {
      const w = over * STATIONS[i] * STATIONS[i];
      const dx = (sd ? -1 : 1) * R[i * 4 + 3] * w; // (on along its own surface)
      const dz = (sd ? 1 : -1) * R[i * 4 + 2] * w;
      for (let j = 0; j < NR; j++) {
        P[(j * NC + i) * 3] += dx;
        P[(j * NC + i) * 3 + 2] += dz;
      }
    }
  }

  /**
   * It has been bent (bend.js); where it has all but touched down it lies exactly as a page at rest does. overR, overL:
   * how many leaves lie between it and the stack on either side (so leaves on top of each other keep their order).
   * tops: the stacks' surfaces, which it never dips into.
   */
  bent(rest, H, overR = 0, overL = 0, tops = null) {
    this.mesh.material = this.airMat;
    this.normals();
    this.settle(rest, H, overR, overL, tops);
    this.moved();
  }

  /** Normals from the points themselves. */
  normals() {
    const { P, N } = this;
    for (let j = 0; j < NR; j++)
      for (let i = 0; i < NC; i++) {
        const o = (j * NC + i) * 3;
        const l = i ? o - 3 : o;
        const r = i < NC - 1 ? o + 3 : o;
        const d = j ? o - NC * 3 : o;
        const t = j < NR - 1 ? o + NC * 3 : o;
        const ux = P[r] - P[l];
        const uy = P[r + 1] - P[l + 1];
        const uz = P[r + 2] - P[l + 2];
        const vx = P[t] - P[d];
        const vy = P[t + 1] - P[d + 1];
        const vz = P[t + 2] - P[d + 2];
        const x = uy * vz - uz * vy;
        const y = uz * vx - ux * vz;
        const z = ux * vy - uy * vx;
        const m = 1 / (Math.sqrt(x * x + y * y + z * z) || 1);
        N[o] = x * m;
        N[o + 1] = y * m;
        N[o + 2] = z * m;
      }
  }

  /** It has been given a shape of its own (a jump's block, jump.js); `R` is set there too. */
  shaped() {
    this.mesh.material = this.airMat;
    this.normals();
    this.moved();
  }

  /** Its shape on the coarse grid, for the light and the shadow. */
  sample(out) {
    const { P, N } = this;
    for (let j = 0; j <= NV; j++) {
      const [r, fr] = AT_V[j];
      for (let i = 0; i <= NU; i++) {
        const [c, fc] = AT_U[i];
        const a = (r * NC + c) * 3;
        const o = (j * N1 + i) * 3;
        for (let k = 0; k < 3; k++) {
          const q = a + k;
          const w = NC * 3;
          out.p[o + k] = (P[q] * (1 - fc) + P[q + 3] * fc) * (1 - fr) + (P[q + w] * (1 - fc) + P[q + w + 3] * fc) * fr;
          out.n[o + k] = N[a + k];
        }
      }
    }
    return out;
  }

  /** Ease what lies within a hair of the stack into the resting page's own place. */
  settle(rest, H, overR, overL, tops) {
    const { P, N, R } = this;
    for (let j = 0; j < NR; j++) {
      const y = (LV[j] - 0.5) * H;
      const o = j * NC;
      for (let i = NC - 1; i >= 0; i--) {
        const q = (o + i) * 3;
        const sd = i < INNER ? (R[o + INNER] < 0 ? 1 : 0) : P[q] < 0 ? 1 : 0;
        const C = rest.at[sd];
        const nx = C[i * 4 + 2];
        const nz = C[i * 4 + 3];
        const up = (LIFT + 0.004 * (1 + (sd ? overL : overR))) * OUT[i];
        const x = C[i * 4] + nx * up;
        const z = C[i * 4 + 1] + nz * up;
        let w;
        if (i >= INNER) {
          const dx = P[q] - x, dy = P[q + 1] - y, dz = P[q + 2] - z;
          const d2 = dx * dx + dy * dy + dz * dz;
          w = d2 >= 0.0256 ? 0 : d2 <= 0.002025 ? 1 : 1 - smoothstep(0.045, 0.16, Math.sqrt(d2));
        } else w = Math.abs(R[o + INNER]);
        R[o + i] = sd ? -w : w;
        if (w < 1 && tops) {
          // a stack's round shoulder can stand proud of a leaf passing low over it
          const T = tops[sd];
          const ax = sd ? -P[q] : P[q];
          if (ax > 0 && ax < T.x1) {
            const f = (ax / T.x1) * T.M;
            const m = f | 0;
            const rise = T.tab[m + 1] - T.tab[m];
            const sl = (rise * T.M) / T.x1;
            const c = 1 / Math.sqrt(1 + sl * sl);
            const d = (P[q + 2] - T.tab[m] - rise * (f - m)) * c - up - 0.016 * (1 - w) * OUT[i]; // (clear of the page there)
            if (d < 0) {
              P[q] += (sd ? -1 : 1) * sl * c * d;
              P[q + 2] -= c * d;
            }
          }
        }
        if (w <= 0) continue;
        P[q] += (x - P[q]) * w;
        P[q + 1] += (y - P[q + 1]) * w;
        P[q + 2] += (z - P[q + 2]) * w;
        const s = sd ? -1 : 1;
        N[q] += (nx * s - N[q]) * w;
        N[q + 1] -= N[q + 1] * w;
        N[q + 2] += (nz * s - N[q + 2]) * w;
      }
    }
  }

  dispose() {
    this.geometry.dispose();
  }
}

// ------------------------------------------------------------------ light in the pockets
/**
 * The pockets' light as the pages' shaders take it. The sums are leaflight.js's; while the same leaves stay in the air
 * they are done by a worker (leaflight-worker.js), and shown a frame behind.
 */
export class LeafLight extends LeafMaths {
  constructor() {
    super();
    this.tex = new THREE.DataTexture(this.d, CHARTS * CU, CV * TILES, THREE.RGBAFormat, THREE.HalfFloatType);
    this.tex.minFilter = this.tex.magFilter = THREE.LinearFilter;
    this.tex.needsUpdate = true;
    this.onLit = null; // a later result is there: draw again. Without it everything is worked out on the spot
    this.worker = null; // null: none yet; false: there is none to be had
    this.busy = false;
    this.gen = 0; // results asked for before this changed are of no use any more
    this.who = ''; // the leaves whose light the map holds
    this.sum = 0; // … and where they were, as last asked for
    this.rigs = 0;
  }

  rest() {
    super.rest();
    if (this.tex) this.tex.needsUpdate = true;
  }

  setRig(rig) {
    super.setRig(rig);
    this.rigs++;
  }

  hire() {
    if (this.worker !== null) return this.worker;
    try {
      this.worker = new Worker(new URL('./leaflight-worker.js', import.meta.url), { type: 'module' });
    } catch {
      return (this.worker = false);
    }
    this.worker.onmessage = ({ data: { gen, d } }) => {
      this.busy = false;
      if (gen === this.gen) {
        this.d.set(d);
        this.tex.needsUpdate = true;
      }
      if (this.onLit) this.onLit();
    };
    this.worker.onerror = (e) => {
      e.preventDefault();
      this.worker = false;
      this.busy = false;
    };
    return this.worker;
  }

  /** See LeafMaths.update. now: here and at once. */
  update(sheets, shape, tops, glow, now = false) {
    const n = Math.min(MAXL, sheets.length);
    if (!n) {
      this.gen++;
      this.who = '';
      if (!this.quiet) this.rest();
      return;
    }
    // a leaf taking off or landing puts other leaves on the map's charts, and that frame can't wait: nor can new lights
    const who = `${sheets.map((s) => s.id).join()}|${this.rigs}`;
    let sum = tops[0].h * 3 + tops[1].h * 5 + this.keyK * 7 + this.domeK[0] * 11 + this.domeK[1] * 13 + this.domeK[2] * 17;
    for (let k = 0; k < n; k++) {
      const { p } = sheets[k];
      for (let i = 0; i < p.length; i += 5) sum += p[i] * (i + 1 + k * p.length);
    }
    const worker = !now && this.onLit && this.hire();
    if (!worker || who !== this.who) {
      this.gen++;
      this.who = who;
      this.sum = sum;
      super.update(sheets, shape, tops, glow);
      this.tex.needsUpdate = true;
      return;
    }
    this.quiet = false;
    if (sum === this.sum || this.busy) return; // (busy: its answer asks for another frame, and that one asks again)
    this.sum = sum;
    this.busy = true;
    worker.postMessage(this.job(sheets.slice(0, n), shape, tops, glow));
  }

  /** What the worker needs to do the same sums. */
  job(sheets, shape, tops, glow) {
    const { Wp, Hp } = shape.d;
    return { gen: this.gen, sheets, shape: { d: { Wp, Hp } }, tops, glow, rig: this.rig, domeK: this.domeK, keyK: this.keyK };
  }

  /** Run the sums once for nobody, here and there: the first leaf turned isn't to find them cold. */
  rehearse(shape, tops, glow) {
    const { Wp, Hp } = shape.d;
    const p = new Float64Array(NN * 3);
    const nrm = new Float64Array(NN * 3);
    for (let j = 0; j <= NV; j++)
      for (let i = 0; i <= NU; i++) {
        const o = (j * N1 + i) * 3;
        p[o] = (i / NU) * Wp * 0.7;
        p[o + 1] = (j / NV - 0.5) * Hp;
        p[o + 2] = Math.max(tops[0].h, tops[1].h) + (i / NU) * Wp * 0.7;
        nrm[o] = -Math.SQRT1_2;
        nrm[o + 2] = Math.SQRT1_2;
      }
    const sheet = { p, n: nrm, id: 'none' };
    this.update([sheet], shape, tops, glow, true);
    const worker = this.onLit && this.hire();
    if (worker && !this.busy) {
      this.busy = true;
      worker.postMessage(this.job([sheet], shape, tops, glow));
    }
    this.update([], shape, tops, glow);
  }
}

/** GLSL: a surface's coarse light. chart: 0 right page, 1 left page, 2 + 2·leaf front, 3 + 2·leaf back. */
export const LEAF_GLSL = /* glsl */ `
uniform sampler2D tD;
vec4 pocketTile(float chart, vec2 lc, float tile) {
  return texture2D(tD, vec2((chart * ${CU.toFixed(1)} + clamp(lc.x, 0.0, ${(CU - 1).toFixed(1)}) + 0.5) / ${(CHARTS * CU).toFixed(1)}, (tile * ${CV.toFixed(1)} + clamp(lc.y, 0.0, ${(CV - 1).toFixed(1)}) + 0.5) / ${(CV * TILES).toFixed(1)}));
}
// light from the room and the paper opposite (rgb), and how open the pocket is there (a); off: what of the two flames
// comes back off the paper opposite
vec4 pocketLight(float chart, vec2 lc, out vec2 off) {
  off = pocketTile(chart, lc, 2.0).xy;
  return pocketTile(chart, lc, 0.0);
}
// … for the part of a leaf that lies on its stack: what the leaf over it gives (rgb) and leaves of the room (a)
vec4 pocketRest(float chart, vec2 lc) {
  vec4 f = pocketTile(chart, lc, 2.0);
  return vec4(vec3(1.0, 0.985, 0.94) * f.a, f.b);
}
// how much of the window and of the two flames is seen
vec3 pocketSees(float chart, vec2 lc) {
  return pocketTile(chart, lc, 1.0).xyz;
}
// a page's place on that grid: st along the leaf (0…1, by stations), v up it
vec2 pageCoarse(float st, float v) {
  float k = v * ${NV.toFixed(1)};
  float r = k < 1.0 ? k : k > ${(NV - 1).toFixed(1)} ? ${(CV - 2).toFixed(1)} + (k - ${(NV - 1).toFixed(1)}) : 1.0 + (k - 1.0) * 0.25;
  return vec2(st * ${(CU - 1).toFixed(1)}, r);
}
`;

// ------------------------------------------------------------------ shadow on the pages
const KEYS = 51; // lights over the window; each takes 5/255 of its light away where the leaf stands in it
const FLAMES = 17; // over each flame; 15/255 each
const PASSES = KEYS + 2 * FLAMES;

export class LeafShade {
  /** halfW, halfH: how far from the gutter's middle the shadow is kept (cm), on the pages' level. */
  constructor(halfW = 24, halfH = 17) {
    this.half = new THREE.Vector2(halfW, halfH);
    this.at = new THREE.Vector4(halfW, halfH, 0, 0); // … and how far shadows slide per cm further down
    this.target = new THREE.WebGLRenderTarget(384, 272, { samples: 4, depthBuffer: true, generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter });
    const g = new THREE.InstancedBufferGeometry();
    this.pos = new Float32Array(MAXL * NN * 3);
    this.off = new Float32Array(MAXL * NN); // how much a point counts: what lies on its stack shades no more than the stack does
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('off', new THREE.BufferAttribute(this.off, 1).setUsage(THREE.DynamicDrawUsage));
    const idx = [];
    for (let l = 0; l < MAXL; l++)
      for (let j = 0; j < NV; j++)
        for (let i = 0; i < NU; i++) {
          const a = l * NN + j * N1 + i;
          idx.push(a, a + 1, a + N1 + 1, a, a + N1 + 1, a + N1);
        }
    g.setIndex(idx);
    g.setAttribute('pass', new THREE.InstancedBufferAttribute(new Float32Array(PASSES).map((_, i) => i), 1));
    this.lights = Array.from({ length: PASSES }, () => new THREE.Vector4());
    this.geometry = g;
    this.material = new THREE.ShaderMaterial({
      uniforms: { half2: { value: this.half }, level: { value: 1 }, light: { value: this.lights } },
      vertexShader: /* glsl */ `
attribute float pass;
attribute float off;
uniform vec2 half2;
uniform float level;
uniform vec4 light[${PASSES}]; // direction (w 0) or place (w 1)
varying vec3 vC;
varying float vO;
varying float vT;
void main() {
  int k = int(pass + 0.5);
  vec4 L = light[k];
  float h = position.z - level;
  vec4 c;
  if (L.w < 0.5) c = vec4(position.xy - L.xy / L.z * h, 0.0, 1.0);
  else {
    float H = L.z - level;
    c = vec4(position.xy * H - L.xy * h, 0.0, max(0.05 * H, H - h));
  }
  // each light nearer than the one before: overlapping parts of the leaf count once for each
  gl_Position = vec4(c.xy / half2, (1.0 - 2.0 * (pass + 1.0) / ${(PASSES + 2).toFixed(1)}) * c.w, c.w);
  // what is down in the gutter shades the slope across it, but only with the light behind it: nothing up on the pages
  float behind = step(0.0, position.x * (L.x - L.w * position.x));
  vO = off * mix(behind, 1.0, smoothstep(-0.25, 0.05, h));
  vT = fract(pass * 0.618034 + 0.31);
  vC = (k < ${KEYS} ? vec3(5.0 / 255.0, 0.0, 0.0) : k < ${KEYS + FLAMES} ? vec3(0.0, 15.0 / 255.0, 0.0) : vec3(0.0, 0.0, 15.0 / 255.0));
}`,
      fragmentShader: `varying vec3 vC;
varying float vO;
varying float vT;
void main() {
  if (vO <= vT) discard; // (what counts in part counts for some of the lights: so it never keeps out what stands above it)
  gl_FragColor = vec4(vC, 0.0);
}`,
      side: THREE.DoubleSide,
      transparent: true,
      blending: THREE.CustomBlending,
      blendEquation: THREE.AddEquation,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneFactor,
      depthFunc: THREE.LessDepth,
    });
    this.mesh = new THREE.Mesh(g, this.material);
    this.mesh.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.mesh);
    this.camera = new THREE.Camera();
    this.on = true; // (drawn once, empty, before it is first used)
    this.used = PASSES;
  }

  /** Spread the shadow's lights over the rig's window and flames. */
  setRig(rig) {
    const put = (o, n, list, place) => {
      for (let i = 0; i < n; i++) {
        const v = this.lights[o + i];
        if (!list.length) {
          v.set(0, 0, 1e4, 0);
          continue;
        }
        const l = list[i % list.length];
        const p = place ? l.pos : l.dir;
        // (more lights than the rig lists: scattered round each of its own)
        const t = i * 2.399963;
        const r = Math.sqrt((((i / list.length) | 0) + 0.5) / Math.ceil(n / list.length)) * (place ? l.size || 0.5 : (l.soft || 0.1) * 0.8);
        v.set(p[0] + Math.cos(t) * r, p[1] + Math.sin(t) * r, p[2] + (place ? Math.sin(t * 1.7) * r : 0), place ? 1 : 0);
      }
    };
    put(0, KEYS, rig.key, false);
    put(KEYS, FLAMES, rig.points.filter((l) => !l.group), true);
    put(KEYS + FLAMES, FLAMES, rig.points.filter((l) => l.group), true);
    // (the lamps that aren't there needn't be gone through)
    this.used = !rig.points.length ? KEYS : rig.points.some((l) => l.group) ? PASSES : KEYS + FLAMES;
    let x = 0;
    let y = 0;
    let z = 0;
    for (const l of rig.key.length ? rig.key : rig.points.map((q) => ({ dir: q.pos }))) {
      x += l.dir[0];
      y += l.dir[1];
      z += l.dir[2];
    }
    this.at.z = z ? x / z : 0;
    this.at.w = z ? y / z : 0;
  }

  /** Redraw the shadow of these sheets, as it falls on the pages' level. */
  render(renderer, sheets, rest, level) {
    if (!sheets.length && !this.on) return;
    this.on = sheets.length > 0;
    const n = Math.min(MAXL, sheets.length);
    for (let l = 0; l < n; l++) {
      const p = sheets[l].p;
      this.pos.set(p, l * NN * 3);
      for (let j = 0; j <= NV; j++)
        for (let i = 0; i <= NU; i++) {
          const a = j * N1 + i;
          const C = rest.col[p[a * 3] < 0 ? 1 : 0];
          this.off[l * NN + a] = (sheets[l].shade ?? 1) * smoothstep(0.16, 0.5, Math.hypot(p[a * 3] - C[i * 2], p[a * 3 + 2] - C[i * 2 + 1], p[a * 3 + 1] - (j / NV - 0.5) * sheets[l].H));
        }
    }
    this.geometry.attributes.position.needsUpdate = true;
    this.geometry.attributes.off.needsUpdate = true;
    this.geometry.setDrawRange(0, n * NU * NV * 6);
    this.geometry.instanceCount = this.used;
    this.level = level;
    this.material.uniforms.level.value = level;
    const old = renderer.getRenderTarget();
    const c = renderer.getClearColor(new THREE.Color());
    const a = renderer.getClearAlpha();
    renderer.setRenderTarget(this.target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, false);
    this.mesh.visible = n > 0;
    renderer.render(this.scene, this.camera); // (with nothing in the air too: a bare clear never reaches the texture)
    renderer.setRenderTarget(old);
    renderer.setClearColor(c, a);
  }

  dispose() {
    this.target.dispose();
    this.geometry.dispose();
    this.material.dispose();
  }
}

/** GLSL: what the leaves in the air leave of the window (x) and of the two flames (y, z) at a place. */
export const SHADE_GLSL = /* glsl */ `
uniform sampler2D tShade;
uniform vec4 shadeAt; // half size of the map, how far shadows slide per cm further down
uniform float shadeLevel;
uniform vec4 shadeP0; // where the two flames stand (w 0: it's out)
uniform vec4 shadeP1;
uniform vec3 shadeK; // how much of each light a leaf keeps out (some always finds its way round it)
uniform float alone; // 1: there is only one leaf in the air
vec3 shadowAt(vec2 q) {
  vec2 c = abs(q / shadeAt.xy);
  float in1 = (1.0 - smoothstep(0.72, 1.0, c.x)) * (1.0 - smoothstep(0.72, 1.0, c.y)); // (it thins out towards the map's edge)
  return texture2D(tShade, q / shadeAt.xy * 0.5 + 0.5).rgb * in1;
}
vec3 leafShade(vec3 p) {
  // (the picture is of the pages' level: a place further down, in the gutter, finds its shadow along each light's own way)
  float down = shadeLevel - p.z;
  vec3 s = shadowAt(p.xy + shadeAt.zw * down);
  if (shadeP0.w > 0.0) s.y = shadowAt(p.xy + (shadeP0.xy - p.xy) * down / max(shadeP0.z - p.z, 2.0)).y;
  if (shadeP1.w > 0.0) s.z = shadowAt(p.xy + (shadeP1.xy - p.xy) * down / max(shadeP1.z - p.z, 2.0)).z;
  return 1.0 - s * shadeK;
}
`;
