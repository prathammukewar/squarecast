// What the camera should see.
//
// We know which piece stands on every square, roughly how tall each kind
// is, and (from the four corners) exactly where the camera is. That is
// enough to work out which patches of the picture each piece covers, and
// so which patches a move would change and what would show there instead.
// A bishop leaving c1 uncovers the pawn behind it on c2; that is part of
// the prediction, not a surprise.
//
// The picture is compared patch by patch (5 x 5 per square) with four
// looks learned from the last picture we understood: light square, dark
// square, light piece, dark piece.

export const PER_SQUARE = 5;
const G = 8 * PER_SQUARE;
export const CELLS = G * G;

// Heights in squares (a 95 mm king on 57 mm squares) and how the outline
// narrows from the base up.
const HEIGHT = { P: 0.88, R: 0.97, N: 1.05, B: 1.3, Q: 1.5, K: 1.67 };
const BASE = { P: 0.27, R: 0.3, N: 0.3, B: 0.29, Q: 0.32, K: 0.33 };
const OUTLINE = [[0, 1], [0.1, 0.95], [0.18, 0.66], [0.5, 0.5], [0.75, 0.6], [0.9, 0.5], [1, 0.25]];
// Sets differ and pieces aren't put down dead center.
const HEIGHTS = [0.86, 1, 1.12];
const OFFSETS = [[0, 0], [0.09, 0], [-0.09, 0], [0, 0.09], [0, -0.09]];

// Where the camera is, in board coordinates (files, ranks, height, all in
// squares), from the map between board and picture. Assumes square pixels
// and a lens centered on the picture, which holds for phone video.
export function cameraPosition(H, width, height) {
  const cx = width / 2;
  const cy = height / 2;
  const col = (i) => [H[i] - cx * H[6 + i], H[3 + i] - cy * H[6 + i], H[6 + i]];
  const h1 = col(0);
  const h2 = col(1);
  const h3 = col(2);
  // The two board directions are perpendicular and equally long, which
  // pins down the focal length unless the view is nearly straight down.
  const a1 = h1[0] * h2[0] + h1[1] * h2[1];
  const b1 = h1[2] * h2[2];
  const a2 = (h1[0] ** 2 + h1[1] ** 2 - h2[0] ** 2 - h2[1] ** 2) / 2;
  const b2 = (h1[2] ** 2 - h2[2] ** 2) / 2;
  const size = h1[0] ** 2 + h1[1] ** 2 + h2[0] ** 2 + h2[1] ** 2;
  const long = Math.max(width, height);
  let f = 0.85 * long;
  if (Math.hypot(a1, a2) > 0.02 * size) {
    const g = -(a1 * b1 + a2 * b2) / (a1 * a1 + a2 * a2);
    if (g > 0) f = Math.min(2 * long, Math.max(0.5 * long, 1 / Math.sqrt(g)));
  }
  const un = (h) => [h[0] / f, h[1] / f, h[2]];
  const r1 = un(h1);
  const r2 = un(h2);
  const t = un(h3);
  const k = 2 / (Math.hypot(...r1) + Math.hypot(...r2));
  const s = t[2] < 0 ? -k : k;
  const R1 = r1.map((x) => x * s);
  const R2 = r2.map((x) => x * s);
  const T = t.map((x) => x * s);
  const R3 = [R1[1] * R2[2] - R1[2] * R2[1], R1[2] * R2[0] - R1[0] * R2[2], R1[0] * R2[1] - R1[1] * R2[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return [-dot(R1, T), -dot(R2, T), Math.abs(dot(R3, T))];
}

// For each square, the cells of the whole view (margin included) that lie
// outside the board and that a tall piece standing there can cover. Cells
// are `cell` pixels wide, C to a side.
export function leaningOut(warp, cell, C) {
  const { S, margin } = warp;
  const [cx, cy, cz] = cameraPosition(warp.H, warp.width, warp.height);
  const h = Math.min(HEIGHT.K * 1.2, cz * 0.8);
  return Array.from({ length: 64 }, (_, sq) => {
    const x0 = (sq & 7) + 0.5;
    const y0 = (sq >> 3) + 0.5;
    const out = [];
    for (let c = 0; c < C * C; c++) {
      const x = (((c % C) + 0.5) * cell) / S - margin;
      const y = 8 - ((((c / C) | 0) + 0.5) * cell) / S + margin;
      if (x > 0 && x < 8 && y > 0 && y < 8) continue;
      for (let i = 0; i <= 12; i++) {
        const k = cz / (cz - (i / 12) * h);
        const r = 0.45 * k;
        if ((x - cx - (x0 - cx) * k) ** 2 + (y - cy - (y0 - cy) * k) ** 2 < r * r) {
          out.push(c);
          break;
        }
      }
    }
    return out;
  });
}

// How far the camera is from straight overhead, in degrees, as seen from
// the middle of the board.
export function cameraTilt(H, width, height) {
  const [x, y, z] = cameraPosition(H, width, height);
  return (Math.atan2(Math.hypot(x - 4, y - 4), z) * 180) / Math.PI;
}

export class Sight {
  constructor(warp) {
    this.warp = warp;
    this.camera = cameraPosition(warp.H, warp.width, warp.height);
    this.shapes = new Map();
    // Distance from the camera decides which of two pieces is in front.
    this.away = new Float32Array(64);
    for (let sq = 0; sq < 64; sq++) this.away[sq] = Math.hypot((sq & 7) + 0.5 - this.camera[0], (sq >> 3) + 0.5 - this.camera[1]);
    this.squareOfCell = new Uint8Array(CELLS);
    for (let c = 0; c < CELLS; c++) {
      const col = c % G;
      const row = (c / G) | 0;
      this.squareOfCell[c] = (7 - ((row / PER_SQUARE) | 0)) * 8 + ((col / PER_SQUARE) | 0);
    }
  }

  // The patches a piece of this type on this square covers, each with how
  // likely it is to be covered.
  covers(sq, type) {
    const key = sq * 8 + 'PRNBQK'.indexOf(type);
    let shape = this.shapes.get(key);
    if (shape) return shape;
    const [cx, cy, cz] = this.camera;
    const x0 = (sq & 7) + 0.5;
    const y0 = (sq >> 3) + 0.5;
    const count = new Map();
    for (const tall of HEIGHTS) {
      const h = Math.min(HEIGHT[type] * tall, cz * 0.8);
      const reach = (Math.hypot(x0 - cx, y0 - cy) * h) / (cz - h);
      const steps = Math.max(6, Math.ceil(reach / 0.1));
      for (const [dx, dy] of OFFSETS) {
        const hit = new Set();
        for (let i = 0; i <= steps; i++) {
          const z = (i / steps) * h;
          const k = cz / (cz - z);
          const x = cx + (x0 + dx - cx) * k;
          const y = cy + (y0 + dy - cy) * k;
          const r = BASE[type] * width(i / steps) * k;
          const c0 = Math.max(0, Math.ceil((x - r) * PER_SQUARE - 0.5));
          const c1 = Math.min(G - 1, Math.floor((x + r) * PER_SQUARE - 0.5));
          const r0 = Math.max(0, Math.ceil((8 - y - r) * PER_SQUARE - 0.5));
          const r1 = Math.min(G - 1, Math.floor((8 - y + r) * PER_SQUARE - 0.5));
          for (let row = r0; row <= r1; row++) {
            for (let c = c0; c <= c1; c++) {
              const ex = (c + 0.5) / PER_SQUARE - x;
              const ey = 8 - (row + 0.5) / PER_SQUARE - y;
              if (ex * ex + ey * ey <= r * r) hit.add(row * G + c);
            }
          }
        }
        for (const c of hit) count.set(c, (count.get(c) || 0) + 1);
      }
    }
    const total = HEIGHTS.length * OFFSETS.length;
    shape = { cells: Uint16Array.from(count.keys()), p: Float32Array.from(count.values(), (n) => n / total) };
    this.shapes.set(key, shape);
    return shape;
  }

  // Mean color of every patch: [R, G, B] x CELLS, and the edge strength.
  patches(snap) {
    const { N, S, margin } = this.warp;
    const q = S / PER_SQUARE;
    const o = Math.round(margin * S);
    const rgb = new Float32Array(CELLS * 3);
    const edge = new Float32Array(CELLS);
    const channels = [snap.Rb, snap.Gb, snap.Bb];
    for (let c = 0; c < CELLS; c++) {
      const i0 = o + (c % G) * q;
      const j0 = o + ((c / G) | 0) * q;
      let e = 0;
      for (let j = j0; j < j0 + q; j++) {
        for (let i = i0; i < i0 + q; i++) {
          const k = j * N + i;
          for (let ch = 0; ch < 3; ch++) rgb[c * 3 + ch] += channels[ch][k];
          e += snap.E[k];
        }
      }
      for (let ch = 0; ch < 3; ch++) rgb[c * 3 + ch] /= q * q;
      edge[c] = e / (q * q);
    }
    return { rgb, edge };
  }

  // For a layout: which pieces cover each patch, nearest the camera first.
  stack(pieces) {
    const cells = Array.from({ length: CELLS }, () => []);
    const order = [];
    for (let sq = 0; sq < 64; sq++) if (pieces[sq]) order.push(sq);
    order.sort((a, b) => this.away[a] - this.away[b]);
    for (const sq of order) {
      const { cells: list, p } = this.covers(sq, pieces[sq][1]);
      for (let i = 0; i < list.length; i++) cells[list[i]].push({ sq, white: pieces[sq][0] === 'w', p: p[i] });
    }
    return cells;
  }
}

// Evidence gathered from one new picture, ready to judge any number of
// explanations of it. All values are log-likelihoods relative to "this
// patch looks the way it did", so an explanation that says nothing about
// a patch is judged by zero there.
export class Evidence {
  // ref: the last picture we understood, showing layout `seen`; snap: the
  // new one; gains: lighting change per square and channel (see compare);
  // covered: squares hidden right now.
  constructor(sight, ref, seen, snap, gains, covered) {
    this.sight = sight;
    this.covered = covered;
    this.before = sight.stack(seen.pieces);
    const a = sight.patches(ref);
    const b = sight.patches(snap);
    const stale = seen.stale;
    // Bring the new picture into the old one's light.
    for (let c = 0; c < CELLS; c++) {
      const sq = sight.squareOfCell[c];
      for (let ch = 0; ch < 3; ch++) b.rgb[c * 3 + ch] /= gains[ch][sq] || 1;
    }
    this.#learnLooks(a, stale);

    // How far two still pictures of the same thing differ here.
    const diffs = [];
    for (let c = 0; c < CELLS; c += 3) diffs.push(patchDistance(a.rgb, b.rgb, c));
    diffs.sort((x, y) => x - y);
    const jitter = 2.5 + 1.5 * diffs[diffs.length >> 1];

    // Per patch: how much better each of the four looks explains the new
    // picture than "same as before".
    this.gain = Array.from({ length: 4 }, () => new Float32Array(CELLS));
    this.changed = new Uint8Array(CELLS);
    for (let c = 0; c < CELLS; c++) {
      const sq = sight.squareOfCell[c];
      if (covered[sq] || (stale && stale[sq])) {
        // Hidden now, or not seen last time: this patch says nothing.
        continue;
      }
      const loose = jitter + 0.2 * Math.max(a.edge[c], b.edge[c]);
      const same = fit(b.rgb, c, (ch) => a.rgb[c * 3 + ch], () => loose);
      const light = this.light[sq];
      let best = -Infinity;
      for (let look = 0; look < 4; look++) {
        const L = this.looks[look];
        if (!L) {
          this.gain[look][c] = 0;
          continue;
        }
        const g = fit(b.rgb, c, (ch) => L.mean[ch] * light, (ch) => L.spread[ch] * light) - same;
        this.gain[look][c] = g;
        best = Math.max(best, g);
      }
      this.changed[c] = best > 4 ? 1 : 0;
    }
  }

  // The four looks (light square, dark square, light piece, dark piece)
  // and the light on each square, from the picture whose layout we know.
  #learnLooks(a, stale) {
    const { sight, before } = this;
    const sees = new Int8Array(CELLS).fill(-1);
    for (let c = 0; c < CELLS; c++) {
      const sq = sight.squareOfCell[c];
      if ((stale && stale[sq]) || this.covered[sq]) continue;
      let open = 1;
      let white = 0;
      let black = 0;
      for (const it of before[c]) {
        if (it.white) white += open * it.p;
        else black += open * it.p;
        open *= 1 - it.p;
      }
      const lightSquare = ((sq & 7) + (sq >> 3)) % 2 === 1;
      if (open > 0.97) sees[c] = lightSquare ? 0 : 1;
      else if (white > 0.8) sees[c] = 2;
      else if (black > 0.8) sees[c] = 3;
    }
    const lum = (c) => 0.3 * a.rgb[c * 3] + 0.59 * a.rgb[c * 3 + 1] + 0.11 * a.rgb[c * 3 + 2];
    // Light per square: how bright its bare patches are next to the
    // typical bare patch of that color.
    const typical = [0, 1].map((k) => middle(pickCells(sees, k).map(lum)));
    const own = new Float32Array(64);
    for (let sq = 0; sq < 64; sq++) {
      const v = [];
      for (let c = 0; c < CELLS; c++) if (sight.squareOfCell[c] === sq && (sees[c] === 0 || sees[c] === 1)) v.push(lum(c) / (typical[sees[c]] || 1));
      own[sq] = v.length >= 3 ? middle(v) : NaN;
    }
    this.light = new Float32Array(64);
    for (let sq = 0; sq < 64; sq++) {
      let sum = 0;
      let n = 0;
      for (let o = 0; o < 64; o++) {
        if (Number.isNaN(own[o])) continue;
        const d2 = ((o & 7) - (sq & 7)) ** 2 + ((o >> 3) - (sq >> 3)) ** 2;
        const w = Math.exp(-d2 / 2);
        sum += w * own[o];
        n += w;
      }
      this.light[sq] = n > 0 ? sum / n : 1;
    }
    this.looks = [0, 1, 2, 3].map((k) => {
      const cells = pickCells(sees, k);
      if (cells.length < 4) return null;
      const mean = [0, 0, 0];
      const spread = [0, 0, 0];
      for (let ch = 0; ch < 3; ch++) {
        const v = cells.map((c) => a.rgb[c * 3 + ch] / this.light[sight.squareOfCell[c]]);
        mean[ch] = v.reduce((x, y) => x + y, 0) / v.length;
        spread[ch] = Math.max(k < 2 ? 7 : 13, 1.2 * Math.sqrt(v.reduce((x, y) => x + (y - mean[ch]) ** 2, 0) / v.length));
      }
      return { mean, spread };
    });
  }

  // Judge one explanation: pieces on `from` (the old layout) become
  // `to`. Returns the total evidence, the share of it that speaks for each
  // square that changes hands (support), the squares any of it falls on
  // (touches), and the changed patches it doesn't account for (leftOver).
  judge(from, to) {
    const { sight } = this;
    const swaps = [];
    for (let sq = 0; sq < 64; sq++) if (from[sq] !== to[sq]) swaps.push(sq);
    const touched = new Map(); // patch -> squares responsible
    for (const sq of swaps) {
      for (const code of [from[sq], to[sq]]) {
        if (!code) continue;
        const { cells } = sight.covers(sq, code[1]);
        for (let i = 0; i < cells.length; i++) {
          const list = touched.get(cells[i]);
          if (!list) touched.set(cells[i], [sq]);
          else if (!list.includes(sq)) list.push(sq);
        }
      }
    }
    const support = new Float32Array(64);
    const touches = new Uint8Array(64);
    const explained = new Uint8Array(CELLS);
    let total = 0;
    for (const [c, squares] of touched) {
      const { left, now } = this.#outlook(c, from, to, swaps);
      const change = left + now.reduce((a, x) => a + (x.fresh ? x.p : 0), 0);
      if (change > 0.02) {
        explained[c] = 1;
        touches[sight.squareOfCell[c]] = 1;
      }
      // What shows here now: something new, or whatever was behind.
      let like = 1 - Math.min(1, change);
      for (const x of now) like += (x.fresh ? x.p : left * x.p) * Math.exp(Math.min(30, this.gain[x.look][c]));
      const value = Math.max(-6, Math.min(6, Math.log(Math.max(1e-9, like)))) * WEIGHT;
      total += value;
      for (const sq of squares) support[sq] += value;
    }
    // Changed patches nothing here accounts for, by square. Sets differ
    // in girth and height, so a strip one patch wide along the edge of
    // what we predicted is no surprise.
    const near = (c) => explained[c] || (c % G > 0 && explained[c - 1]) || (c % G < G - 1 && explained[c + 1]) ||
      (c >= G && explained[c - G]) || (c < CELLS - G && explained[c + G]);
    const leftOver = new Uint8Array(64);
    for (let c = 0; c < CELLS; c++) if (this.changed[c] && !near(c)) leftOver[sight.squareOfCell[c]]++;
    return { total, support, touches, leftOver };
  }

  // For one patch: the chance that a piece that left was what we saw, and
  // what would be visible now, nearest first.
  #outlook(c, from, to, swaps) {
    const { sight, before } = this;
    let open = 1;
    let left = 0;
    for (const it of before[c]) {
      if (swaps.includes(it.sq)) left += open * it.p;
      open *= 1 - it.p;
    }
    const items = before[c].filter((it) => !swaps.includes(it.sq)).map((it) => ({ d: sight.away[it.sq], look: it.white ? 2 : 3, p: it.p, fresh: false }));
    for (const sq of swaps) {
      if (!to[sq]) continue;
      const { cells, p } = sight.covers(sq, to[sq][1]);
      const i = cells.indexOf(c);
      if (i >= 0) items.push({ d: sight.away[sq], look: to[sq][0] === 'w' ? 2 : 3, p: p[i], fresh: true });
    }
    items.sort((x, y) => x.d - y.d);
    const now = [];
    let clear = 1;
    for (const it of items) {
      now.push({ look: it.look, p: clear * it.p, fresh: it.fresh });
      clear *= 1 - it.p;
    }
    const own = sight.squareOfCell[c];
    now.push({ look: ((own & 7) + (own >> 3)) % 2 === 1 ? 0 : 1, p: clear, fresh: false });
    return { left, now };
  }
}

// Neighboring patches tell much the same story, so each counts for a part.
const WEIGHT = 0.35;

function fit(rgb, c, mean, spread) {
  let d = 0;
  let norm = 0;
  for (let ch = 0; ch < 3; ch++) {
    const s = spread(ch);
    const z = (rgb[c * 3 + ch] - mean(ch)) / s;
    d += z * z;
    norm += Math.log(s);
  }
  // The three channels move together; count them as about one and a half.
  return -0.25 * Math.min(d, 60) - 0.5 * norm;
}

function patchDistance(a, b, c) {
  return (Math.abs(a[c * 3] - b[c * 3]) + Math.abs(a[c * 3 + 1] - b[c * 3 + 1]) + Math.abs(a[c * 3 + 2] - b[c * 3 + 2])) / 3;
}

function pickCells(sees, look) {
  const out = [];
  for (let c = 0; c < CELLS; c++) if (sees[c] === look) out.push(c);
  return out;
}

function middle(v) {
  if (!v.length) return 0;
  const a = Float64Array.from(v).sort();
  return a[a.length >> 1];
}

function width(z) {
  for (let i = 1; i < OUTLINE.length; i++) {
    if (z <= OUTLINE[i][0]) {
      const [z0, w0] = OUTLINE[i - 1];
      const [z1, w1] = OUTLINE[i];
      return w0 + ((w1 - w0) * (z - z0)) / (z1 - z0);
    }
  }
  return OUTLINE[OUTLINE.length - 1][1];
}
