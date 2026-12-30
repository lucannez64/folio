// The sums for the light in the pockets between the leaves in the air (airleaf.js has the why of them): nothing here
// touches the page, so a worker can do them as well (leaflight-worker.js).

import * as THREE from '../vendor/three/three.module.min.js'; // (by its path: a worker has no import map)
import { STATIONS } from './block.js';
import { clamp, smoothstep } from './anim.js';

export const MAXL = 5; // leaves in the air at once that light and shade each other
// the grid the light and the shadow see a leaf by: cells across it, small near the gutter, and up the page
export const NU = 19;
export const NV = 14;
export const N1 = NU + 1;
export const NN = N1 * (NV + 1);
// the light is worked out at some of its columns and rows only
export const GC = [0, 2, 5, 9, 13, 16, 19];
export const GR = [0, 1, 5, 9, 13, 14];
export const CU = GC.length;
export const CV = GR.length;

export const CHARTS = 2 + 2 * MAXL; // the right page, the left page, then each leaf's front and back
export const TILES = 3; // light and opening; what of the window and the flames is seen; the flames' light off the paper
const NQ = CU * CV;
const EDGE_C = [0, 6, 13, 19]; // points along a leaf's head and tail …
const EDGE_R = [0, 5, 9, 14]; // … and up its outer edge
const OUTLINE = (() => {
  const out = EDGE_C.slice();
  for (const j of EDGE_R) if (j && j < NV) out.push(j * N1 + NU);
  for (let k = EDGE_C.length - 1; k >= 0; k--) out.push(NV * N1 + EDGE_C[k]);
  return out;
})();
const MARCH = [0.12, 0.3, 0.65, 1.2, 2.1, 3.4]; // looking along a light for the stacks' humps (cm)

export class LeafMaths {
  constructor() {
    this.d = new Uint16Array(CHARTS * CU * CV * TILES * 4);
    this.loop = new Float32Array(3 * 96);
    this.f = new Float32Array(NQ); // what each point of a pocket's two sides sees of the outside
    this.g = new Float32Array(NQ);
    this.sa = new Float32Array(NQ * 3); // … and of the window and the flames
    this.sb = new Float32Array(NQ * 3);
    this.o = new Float32Array(6);
    this.key = { dir: [0, 0, 1], e: 0 };
    this.fl = [null, null];
    this.domeK = [1, 1, 1]; // how much of the day the lamps leave in the room, and of the window's
    this.keyK = 1;
    this.rest();
  }

  /** No leaf in the air: the pages see the whole room. */
  rest() {
    const one = THREE.DataUtils.toHalfFloat(1);
    this.d.fill(0);
    for (let i = 3; i < NQ * CHARTS * 4; i += 4) this.d[i] = one;
    this.quiet = true;
  }

  /** The rig as leaves in the air take it: one window, and up to two flames, each as one light. */
  setRig(rig) {
    this.rig = rig;
    let x = 0;
    let y = 0;
    let z = 0;
    for (const l of rig.key) {
      x += l.dir[0] * l.color[1];
      y += l.dir[1] * l.color[1];
      z += l.dir[2] * l.color[1];
    }
    const e = Math.hypot(x, y, z);
    this.key = { dir: e ? [x / e, y / e, z / e] : [0, 0, 1], e, soft: rig.key.length ? 0.33 : 0 };
    this.fl = [0, 1].map((g) => {
      const l = rig.points.filter((p) => (p.group || 0) === g);
      if (!l.length) return null;
      const p = l.reduce((t, q) => t + q.power, 0);
      return { pos: [0, 1, 2].map((k) => l.reduce((t, q) => t + q.pos[k] * q.power, 0) / p), power: p, soft: l[0].soft || 0.05 };
    });
  }

  /**
   * Light everything for the leaves in the air (`sheets`, from the right-hand side to the left).
   * shape: the block they fly over; tops: its two stacks (shape.makeTop). glow: what table, boards and leaves give back.
   * rho, tau: how much light paper gives back and lets through.
   */
  update(sheets, shape, tops, glow, rho = 0.76, tau = 0.2) {
    const n = Math.min(MAXL, sheets.length);
    if (!n) {
      if (!this.quiet) this.rest();
      return;
    }
    this.quiet = false;
    const { rig, key, fl } = this;
    this.W = shape.d.Wp;
    this.H = shape.d.Hp;
    this.z = [tops[0].h, tops[1].h];
    this.tops = tops;
    const side = (k) => (k === 0 ? 'R' : k === n + 1 ? 'L' : sheets[k - 1]);
    const dome = rig.dome.color.map((c, i) => c * this.domeK[i]);
    this.dome = dome;
    const kk = this.keyK;
    for (let b = 0; b <= n; b++) {
      const A = side(b); // its left-hand side is the pocket's right wall
      const B = side(b + 1);
      const m = this.outline(A, B);
      const fa = this.see(A, 1, m, this.f);
      const fb = this.see(B, -1, m, this.g);
      this.lights(A, 1, b, sheets, n, this.f, this.sa);
      this.lights(B, -1, b + 1, sheets, n, this.g, this.sb);
      // how brightly the two walls shine back: what reaches them through the opening, light let through from behind,
      // and each other's
      const wa = this.wall(A, 1, this.f, this.sa);
      const wb = this.wall(B, -1, this.g, this.sb);
      const settle = (a, b1) => {
        let pa = rho * a;
        let pb = rho * b1;
        for (let k = 0; k < 3; k++) {
          const t = rho * (a + (1 - fa) * pb);
          pb = rho * (b1 + (1 - fb) * pa);
          pa = t;
        }
        return [pa, pb];
      };
      const thru = (S) => (typeof S === 'string' ? 0 : tau * 0.75 * (key.e * kk * 0.6 + dome[1] * 0.5));
      const day = settle(wa.day * kk + wa.sky * dome[1] + thru(A), wb.day * kk + wb.sky * dome[1] + thru(B));
      const f0 = fl[0] ? settle(wa.f0, wb.f0) : [0, 0];
      const f1 = fl[1] ? settle(wa.f1, wb.f1) : [0, 0];
      this.put(A, 1, b, this.f, this.sa, day[1], f0[1], f1[1], glow, typeof B === 'string');
      this.put(B, -1, b + 1, this.g, this.sb, day[0], f0[0], f1[0], glow, typeof A === 'string');
    }
  }

  /** Point q of a surface's coarse grid with its normal on side s (+1 the leaf's front, −1 its back), into this.o. */
  point(S, s, q) {
    const { o, W, H, z } = this;
    const c = q % CU;
    const r = (q / CU) | 0;
    if (typeof S === 'string') {
      const x = STATIONS[c * 4] * W;
      o[0] = S === 'R' ? x : -x;
      o[1] = (GR[r] / NV - 0.5) * H;
      o[2] = z[S === 'R' ? 0 : 1];
      o[3] = 0;
      o[4] = 0;
      o[5] = 1;
    } else {
      const a = (GR[r] * N1 + GC[c]) * 3;
      for (let k = 0; k < 3; k++) {
        o[k] = S.p[a + k];
        o[3 + k] = S.n[a + k] * s;
      }
    }
    return o;
  }

  /** The outline of the opening between two surfaces, as a closed line of points. Returns how many. */
  outline(A, B) {
    const { loop: L, W, H, z } = this;
    let m = 0;
    const add = (x, y, zz) => {
      L[m * 3] = x;
      L[m * 3 + 1] = y;
      L[m * 3 + 2] = zz;
      m++;
    };
    const free = (S, back) => {
      if (typeof S === 'string') {
        const sx = S === 'R' ? 1 : -1;
        const zz = z[S === 'R' ? 0 : 1];
        // (from the gutter out along the tail, up the fore-edge, back in along the head)
        for (let k = 0; k < 7; k++) {
          const i = back ? 6 - k : k;
          add([0.02, W * 0.5, W, W, W, W * 0.5, 0.02][i] * sx, [-H / 2, -H / 2, -H / 2, 0, H / 2, H / 2, H / 2][i], zz);
        }
        return;
      }
      for (let k = 0; k < OUTLINE.length; k++) {
        const a = OUTLINE[back ? OUTLINE.length - 1 - k : k] * 3;
        add(S.p[a], S.p[a + 1], S.p[a + 2]);
      }
    };
    free(A, false);
    free(B, true);
    return m;
  }

  /** For every coarse point of a surface: the share of what it faces that lies in the opening. Returns the mean. */
  see(S, s, m, out) {
    const L = this.loop;
    let sum = 0;
    for (let q = 0; q < NQ; q++) {
      const o = this.point(S, s, q);
      const nx = o[3];
      const ny = o[4];
      const nz = o[5];
      let x = o[0] + nx * 0.06;
      let y = o[1] + ny * 0.06;
      let zz = o[2] + nz * 0.06;
      // (a point on the very edge lies on the opening's outline: look from a little further in)
      const c = q % CU;
      const r = (q / CU) | 0;
      const ci = c === CU - 1 ? CU - 2 : c;
      const ri = r === 0 ? 1 : r === CV - 1 ? CV - 2 : r;
      if (ci !== c || ri !== r) {
        this.point(S, s, ri * CU + ci);
        x += (o[0] + nx * 0.06 - x) * 0.5;
        y += (o[1] + ny * 0.06 - y) * 0.5;
        zz += (o[2] + nz * 0.06 - zz) * 0.5;
      }
      let ax = 0;
      let ay = 0;
      let az = 0;
      let t = 0;
      for (let k = 0; k <= m; k++) {
        const w = (k === m ? 0 : k) * 3;
        let bx = L[w] - x;
        let by = L[w + 1] - y;
        let bz = L[w + 2] - zz;
        const h = bx * nx + by * ny + bz * nz;
        if (h < 0) {
          // behind the surface: it can only be seen at the horizon
          bx -= nx * h;
          by -= ny * h;
          bz -= nz * h;
        }
        const l = 1 / Math.sqrt(bx * bx + by * by + bz * bz + 1e-9);
        bx *= l;
        by *= l;
        bz *= l;
        if (k) {
          const cx = ay * bz - az * by;
          const cy = az * bx - ax * bz;
          const cz = ax * by - ay * bx;
          const dot = ax * bx + ay * by + az * bz;
          if (dot > 0.85) {
            const u = 1 - dot;
            t += (1 + u * (0.3333333 + u * 0.1333333)) * (cx * nx + cy * ny + cz * nz);
          } else {
            const sn = Math.sqrt(cx * cx + cy * cy + cz * cz);
            if (sn > 1e-6) t += (Math.atan2(sn, dot) / sn) * (cx * nx + cy * ny + cz * nz);
          }
        }
        ax = bx;
        ay = by;
        az = bz;
      }
      const f = Math.min(1, Math.abs(t) / (2 * Math.PI));
      out[q] = f;
      sum += f;
    }
    return sum / NQ;
  }

  /** What every coarse point of a surface sees of the window and the two flames, into `out` (3 per point). */
  lights(S, s, k, sheets, n, f, out) {
    const { key, fl } = this;
    const page = typeof S === 'string';
    for (let q = 0; q < NQ; q++) {
      const o = this.point(S, s, q);
      const [px, py, pz, nx, ny, nz] = o;
      for (let c = 0; c < 3; c++) {
        const l = c ? fl[c - 1] : key;
        let v = 0;
        if (l && (c || key.e)) {
          let dx;
          let dy;
          let dz;
          let soft = l.soft;
          if (c) {
            dx = l.pos[0] - px;
            dy = l.pos[1] - py;
            dz = l.pos[2] - pz;
            const d = 1 / Math.sqrt(dx * dx + dy * dy + dz * dz);
            dx *= d;
            dy *= d;
            dz *= d;
          } else [dx, dy, dz] = key.dir;
          v = 1;
          if (dx * nx + dy * ny + dz * nz > -0.3) {
            if (page) v = smoothstep(0.2, 0.8, f[q]); // (only for its shine: the shadow on it is drawn, LeafShade)
            else {
              v = this.past(px, py, pz, dx, dy, dz, soft);
              // a leaf standing on the light's side of this one
              if (dx < 0) for (let j = k; j < n && v > 0; j++) v *= pastSheet(px, py, pz, dx, dy, dz, soft, sheets[j]);
              else for (let j = k - 2; j >= 0 && v > 0; j--) v *= pastSheet(px, py, pz, dx, dy, dz, soft, sheets[j]);
            }
          }
        }
        out[q * 3 + c] = v;
      }
    }
  }

  /** How much of a light gets past the stacks to a point (matters down in the fold). */
  past(x, y, z, dx, dy, dz, soft) {
    let v = 1;
    if (dz <= 0) return 0;
    for (const t of MARCH) {
      const ax = x + dx * t;
      if (Math.abs(y + dy * t) > this.H / 2) break;
      const T = this.tops[ax < 0 ? 1 : 0];
      const a = ax < 0 ? -ax : ax;
      if (a >= T.x1) break;
      const f = (a / T.x1) * T.M;
      const m = f | 0;
      const h = z + dz * t - (T.tab[m] + (T.tab[m + 1] - T.tab[m]) * (f - m));
      const r = soft * t + 0.05;
      if (h < r) v = Math.min(v, smoothstep(-r, r, h));
      if (v <= 0) return 0;
    }
    return v;
  }

  /** The light a surface takes in through the opening, on average: window, room, and either flame. */
  wall(S, s, f, sees) {
    const { key, fl } = this;
    const w = { day: 0, sky: 0, f0: 0, f1: 0 };
    let c = 0;
    for (let q = 0; q < NQ; q += 2, c++) {
      const o = this.point(S, s, q);
      const nl = o[3] * key.dir[0] + o[4] * key.dir[1] + o[5] * key.dir[2];
      if (nl > 0) w.day += nl * key.e * sees[q * 3];
      w.sky += Math.min(f[q], (1 + o[5]) / 2);
      for (let g = 0; g < 2; g++) {
        const l = fl[g];
        if (!l) continue;
        const dx = l.pos[0] - o[0];
        const dy = l.pos[1] - o[1];
        const dz = l.pos[2] - o[2];
        const d2 = dx * dx + dy * dy + dz * dz;
        const nd = (dx * o[3] + dy * o[4] + dz * o[5]) / Math.sqrt(d2);
        if (nd > 0) w[g ? 'f1' : 'f0'] += ((nd * l.power) / d2) * sees[q * 3 + 1 + g];
      }
    }
    w.day /= c;
    w.sky /= c;
    w.f0 /= c;
    w.f1 /= c;
    return w;
  }

  /** Write a surface's side into the light map. clear: no other leaf in the air stands over it. */
  put(S, s, b, f, sees, shine, s0, s1, glow, clear) {
    const HF = THREE.DataUtils.toHalfFloat;
    const { d, rig, dome, domeK } = this;
    const lean = rig.dome.lean || [0, 0];
    const page = typeof S === 'string';
    const chart = page ? (S === 'R' ? 0 : 1) : 2 + 2 * (b - 1) + (s > 0 ? 0 : 1);
    const row = CHARTS * CU;
    for (let q = 0; q < NQ; q++) {
      const at = (((q / CU) | 0) * row + chart * CU + (q % CU)) * 4;
      const cover = 1 - f[q];
      let sky = 0;
      let down = 0;
      let k = 1;
      if (!page) {
        const o = this.point(S, s, q);
        const up = (1 + o[5]) / 2;
        down = Math.max(0, 1 - up - cover); // the table and boards beyond the pages
        sky = Math.max(0, f[q] - down);
        k = 1 + lean[0] * o[3] + lean[1] * o[4];
      } // (a page keeps its own light, lightfield.js, where the leaf lets it: here only the share, and the leaf's shine)
      d[at] = HF(sky * dome[0] * k + down * glow[0][0] * domeK[0] + cover * shine);
      d[at + 1] = HF(sky * dome[1] * k + down * glow[0][1] * domeK[1] + cover * shine * 0.985);
      d[at + 2] = HF(sky * dome[2] * k + down * glow[0][2] * domeK[2] + cover * shine * 0.94);
      d[at + 3] = HF(f[q]);
      const a2 = at + CV * row * 4;
      for (let c = 0; c < 3; c++) d[a2 + c] = HF(sees[q * 3 + c]);
      const a3 = a2 + CV * row * 4;
      d[a3] = HF(cover * s0);
      d[a3 + 1] = HF(cover * s1);
      // where a leaf still lies on its stack it has the light of a page lying there (lightfield.js), but for what
      // another leaf standing over it takes and gives
      d[a3 + 2] = HF(clear ? 1 : f[q]);
      d[a3 + 3] = HF(clear ? 0 : cover * shine);
    }
  }
}

/** How much of a light in direction d (half as wide as `soft`, radians) a point sees past a leaf. */
const _pu = new Float32Array(OUTLINE.length + 1);
const _pv = new Float32Array(OUTLINE.length + 1);
function pastSheet(x, y, z, dx, dy, dz, soft, S) {
  // looking along the light: the leaf's outline on the plane across it
  const h = Math.hypot(dx, dz) || 1;
  const ux = dz / h;
  const uz = -dx / h;
  const vx = dy * uz;
  const vy = dz * ux - dx * uz;
  const vz = -dy * ux;
  const n = OUTLINE.length;
  let far = 0;
  for (let k = 0; k <= n; k++) {
    const a = OUTLINE[k % n] * 3;
    const ax = S.p[a] - x;
    const ay = S.p[a + 1] - y;
    const az = S.p[a + 2] - z;
    _pu[k] = ax * ux + az * uz;
    _pv[k] = ax * vx + ay * vy + az * vz;
    if (k < n) far += Math.max(0, ax * dx + ay * dy + az * dz);
  }
  const r = Math.max(0.12, (far / n) * soft);
  let best = 1e9;
  let wind = 0;
  for (let k = 0; k < n; k++) {
    const au = _pu[k];
    const av = _pv[k];
    const bu = _pu[k + 1];
    const bv = _pv[k + 1];
    const eu = bu - au;
    const ev = bv - av;
    const t = clamp(-(au * eu + av * ev) / (eu * eu + ev * ev + 1e-9), 0, 1);
    const du = au + eu * t;
    const dv = av + ev * t;
    const dd = du * du + dv * dv;
    if (dd < best) best = dd;
    const cr = au * bv - av * bu;
    if (av <= 0) {
      if (bv > 0 && cr > 0) wind++;
    } else if (bv <= 0 && cr < 0) wind--;
  }
  const dist = Math.sqrt(best) * (wind ? -1 : 1);
  return smoothstep(-r, r, dist);
}
