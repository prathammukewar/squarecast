// Lining pictures up. Two uses:
//   after a bump, find how the camera moved by matching the new top-down
//   view to the last one we understood, and move the corners to fit;
//   at setup, pull roughly tapped corners onto the board's own squares.
//
// Both look for the small change of perspective that makes one picture
// fall on the other, by least squares on the brightness (Gauss-Newton).
// Whatever doesn't fit, such as pieces that moved or an arm, is ignored.

import { BoardWarp, boxBlur } from './warp.js';
import { applyHomography } from './homography.js';
import { median } from './features.js';

const STEP = 3; // every third pixel is plenty
const CLOSE = 0.12; // contrast difference that still counts as a match

// Local contrast: brightness over the brightness around it. Shadows and
// exposure drop out, the pattern of the board stays.
function contrast(warp, snap) {
  const { N, src } = warp;
  const L = new Float32Array(N * N);
  for (let k = 0; k < L.length; k++) L[k] = 0.3 * snap.Rb[k] + 0.59 * snap.Gb[k] + 0.11 * snap.Bb[k];
  const known = boxBlur(Float32Array.from(src, (s) => (s < 0 ? 0 : 1)), N, 14);
  const around = boxBlur(L, N, 14);
  const out = new Float32Array(N * N);
  for (let k = 0; k < L.length; k++) out[k] = known[k] > 0 ? L[k] / (around[k] / known[k] + 6) : 0;
  return out;
}

// A change of perspective in the view, in units of four squares from the
// middle: x' = (x + p0 x + p1 y + p2) / (1 + p6 x + p7 y), and so on.
const place = (p, x, y) => {
  const w = 1 + p[6] * x + p[7] * y;
  return [(x + p[0] * x + p[1] * y + p[2]) / w, (y + p[3] * x + p[4] * y + p[5]) / w];
};

class Matcher {
  // want: what the picture should look like; use: which pixels say so.
  constructor(warp, want, use, cur) {
    const { N, S, src } = warp;
    Object.assign(this, { N, src, cur, mid: (N - 1) / 2, unit: 4 * S });
    const list = [];
    for (let j = 2; j < N - 2; j += STEP) {
      for (let i = 2; i < N - 2; i += STEP) {
        const k = j * N + i;
        if (use(k, i, j)) list.push([(i - this.mid) / this.unit, (j - this.mid) / this.unit, want[k]]);
      }
    }
    this.points = list;
  }

  sample(x, y) {
    const { N, src, cur, mid, unit } = this;
    const i = x * unit + mid;
    const j = y * unit + mid;
    if (i < 1 || j < 1 || i >= N - 2 || j >= N - 2) return null;
    const i0 = i | 0;
    const j0 = j | 0;
    const k = j0 * N + i0;
    if (src[k] < 0 || src[k + N + 1] < 0) return null;
    const fx = i - i0;
    const fy = j - j0;
    const top = cur[k] * (1 - fx) + cur[k + 1] * fx;
    const low = cur[k + N] * (1 - fx) + cur[k + N + 1] * fx;
    const v = top * (1 - fy) + low * fy;
    const gx = ((cur[k + 1] - cur[k]) * (1 - fy) + (cur[k + N + 1] - cur[k + N]) * fy) * unit;
    const gy = (low - top) * unit;
    return [v, gx, gy];
  }

  // Share of the points that match, and how brightness maps across.
  score(p, a = 1, b = 0, every = 1) {
    let n = 0;
    let ok = 0;
    for (let q = 0; q < this.points.length; q += every) {
      const [x, y, want] = this.points[q];
      const s = this.sample(...place(p, x, y));
      n++;
      if (s && Math.abs(a * want + b - s[0]) < CLOSE) ok++;
    }
    return n ? ok / n : 0;
  }

  // open: how big a difference to follow at first. When the camera moved
  // a little, most of the picture still agrees and only the edges of the
  // squares show it; they must not be thrown out as things that don't fit.
  refine(start, passes = 14, open = 0) {
    let p = Float64Array.from(start);
    let a = 1;
    let b = 0;
    for (let pass = 0; pass < passes; pass++) {
      const rows = [];
      for (const [x, y, want] of this.points) {
        const [u, v] = place(p, x, y);
        const s = this.sample(u, v);
        if (s) rows.push([x, y, u, v, want, s[0], s[1], s[2]]);
      }
      if (rows.length < 200) return null;
      // Brightness first: seen = a * want + b, from the points that agree.
      const off = rows.map((r) => Math.abs(a * r[4] + b - r[5]));
      const limit = Math.max(0.06, 2.5 * median(off), open * 0.7 ** pass);
      let n = 0, sw = 0, ss = 0, sww = 0, sws = 0;
      rows.forEach((r, i) => {
        if (off[i] > limit) return;
        n++;
        sw += r[4];
        ss += r[5];
        sww += r[4] * r[4];
        sws += r[4] * r[5];
      });
      const spread = n * sww - sw * sw;
      if (spread > 1e-6 * n * n) {
        a = Math.max(0.3, Math.min(3, (n * sws - sw * ss) / spread));
        b = (ss - a * sw) / n;
      }
      // Then the perspective.
      const A = Array.from({ length: 8 }, () => new Float64Array(9));
      for (const [x, y, u, v, want, seen, gx, gy] of rows) {
        const e = a * want + b - seen;
        const t = e / limit;
        if (Math.abs(t) > 1) continue;
        const w = (1 - t * t) ** 2;
        const d = 1 + p[6] * x + p[7] * y;
        const h = -(gx * u + gy * v) / d;
        const J = [(gx * x) / d, (gx * y) / d, gx / d, (gy * x) / d, (gy * y) / d, gy / d, h * x, h * y];
        for (let i = 0; i < 8; i++) {
          for (let j = i; j < 8; j++) A[i][j] += w * J[i] * J[j];
          A[i][8] += w * J[i] * e;
        }
      }
      for (let i = 0; i < 8; i++) {
        for (let j = 0; j < i; j++) A[i][j] = A[j][i];
        A[i][i] *= 1.0001;
        A[i][i] += 1e-6;
      }
      const step = solve(A);
      if (!step) return null;
      let size = 0;
      for (let i = 0; i < 8; i++) {
        p[i] += step[i];
        size = Math.max(size, Math.abs(step[i]));
      }
      if (Math.max(...p.map(Math.abs)) > 0.8) return null;
      if (size < 1e-4 && open * 0.7 ** pass < 0.06) break;
    }
    return { p, a, b, match: this.score(p, a, b) };
  }
}

function solve(A) {
  const n = A.length;
  for (let c = 0; c < n; c++) {
    let best = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[best][c])) best = r;
    if (Math.abs(A[best][c]) < 1e-9) return null;
    [A[c], A[best]] = [A[best], A[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = A[r][c] / A[c][c];
      for (let k = c; k <= n; k++) A[r][k] -= f * A[c][k];
    }
  }
  return A.map((row, i) => row[n] / row[i]);
}

// Where the marked corners end up, and the farthest any of them moved, in
// squares.
function moved(warp, p) {
  const mid = (warp.N - 1) / 2;
  const unit = 4 * warp.S;
  let far = 0;
  const corners = [[0, 0], [8, 0], [8, 8], [0, 8]].map(([u, v]) => {
    const [i, j] = warp.boardToView(u, v);
    const [x, y] = place(p, (i - mid) / unit, (j - mid) / unit);
    const [i2, j2] = [x * unit + mid, y * unit + mid];
    far = Math.max(far, Math.hypot(i2 - i, j2 - j) / warp.S);
    return applyHomography(warp.H, ...warp.viewToBoard(i2, j2));
  });
  return { corners, far };
}

const NONE = new Float64Array(8);

// Has the camera moved between two snapshots taken through the same warp?
// Returns { corners, far, match } or null if the two can't be matched.
// match and before are the shares of the picture that agree with and
// without the move.
export function findShift(warp, ref, cur) {
  const want = contrast(warp, ref);
  const now = contrast(warp, cur);
  const known = (k) => warp.src[k] >= 0;
  const m = new Matcher(warp, want, known, now);
  let best = m.refine(NONE);
  const better = (r) => {
    if (r && (!best || r.match > best.match)) best = r;
  };
  if (!best || best.match < 0.95) {
    // A blurred picture shows which way to go from farther off.
    better(m.refine(NONE, 24, 0.6));
    const soft = new Matcher(warp, boxBlur(want, warp.N, 5), known, boxBlur(now, warp.N, 5));
    const rough = soft.refine(NONE, 20, 0.4);
    if (rough) better(m.refine(rough.p, 20, 0.3));
  }
  if (!best || best.match < 0.9) {
    // Too far for small steps. Try the neighborhood coarsely first.
    const tries = [];
    for (const turn of [-0.14, -0.07, 0, 0.07, 0.14]) {
      for (let dy = -1.4; dy <= 1.41; dy += 0.35) {
        for (let dx = -1.4; dx <= 1.41; dx += 0.35) {
          const p = [Math.cos(turn) - 1, -Math.sin(turn), dx / 4, Math.sin(turn), Math.cos(turn) - 1, dy / 4, 0, 0];
          tries.push([m.score(p, 1, 0, 5), p]);
        }
      }
    }
    tries.sort((x, y) => y[0] - x[0]);
    for (const [, p] of tries.slice(0, 4)) better(m.refine(p, 20));
  }
  if (!best) return null;
  return { ...moved(warp, best.p), match: best.match, before: m.score(NONE) };
}

// Straighten corners tapped by hand. Aim with them, fit, aim again with
// the better ones, until they stop moving. A fit that settles is right;
// one that keeps wandering is not used. look(warp) gives a snapshot of
// the starting position through a warp. Returns { corners, far } or null.
export function straighten(corners, size, look) {
  let at = corners;
  for (let i = 0; i < 5; i++) {
    const warp = new BoardWarp({ corners: at, ...size });
    const fit = snapToSquares(warp, look(warp));
    if (!fit || fit.far > 1) return null;
    at = fit.corners;
    if (i > 0 && fit.far < 0.06) {
      if (fit.match < 0.9) return null;
      // How far the taps were off, seen from the right corners.
      const right = new BoardWarp({ corners: at, ...size });
      const off = corners.map(([x, y], k) => {
        const [u, v] = applyHomography(right.Hinv, x, y);
        return Math.hypot(u - [0, 8, 8, 0][k], v - [0, 0, 8, 8][k]);
      });
      return { corners: at, far: Math.max(...off), match: fit.match };
    }
  }
  return null;
}

// One step of that: tapped corners pulled onto the squares. In the
// starting position ranks 3 to 6 are bare, and their pattern is known:
// all that is unknown is how light and how dark. warp: from the tapped
// corners, a1 first; snap: the board with the pieces set up.
export function snapToSquares(warp, snap) {
  const { N } = warp;
  const want = new Float32Array(N * N);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const [u, v] = warp.viewToBoard(i, j);
      want[j * N + i] = (Math.floor(u) + Math.floor(v)) & 1 ? 1.2 : 0.8;
    }
  }
  const soft = boxBlur(want, N, 2);
  const m = new Matcher(warp, soft, (k, i, j) => {
    const [u, v] = warp.viewToBoard(i, j);
    return u > 0.3 && u < 7.7 && v > 2.3 && v < 5.7;
  }, contrast(warp, snap));
  let r = m.refine(NONE, 25);
  if (!r || r.match < 0.95) {
    const tries = [];
    for (const sx of [-0.05, 0, 0.05]) {
      for (const sy of [-0.05, 0, 0.05]) {
        for (const dx of [-0.25, 0, 0.25]) {
          for (const dy of [-0.25, 0, 0.25]) {
            const p = [sx, 0, dx / 4, 0, sy, dy / 4, 0, 0];
            tries.push([m.score(p, 1, 0, 3), p]);
          }
        }
      }
    }
    tries.sort((x, y) => y[0] - x[0]);
    for (const [, p] of tries.slice(0, 5)) {
      const next = m.refine(p, 25);
      if (next && (!r || next.match > r.match)) r = next;
      if (r && r.match > 0.97) break;
    }
  }
  if (!r || r.match < 0.8) return null;
  return { ...moved(warp, r.p), match: r.match };
}
