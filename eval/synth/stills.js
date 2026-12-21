// Many random games, cheaply. Instead of rendering video, each move is
// one still picture of the board handed straight to the tracker, on a
// random board, camera, light and piece set. A thousand moves take about
// half a minute, so this is where changes to the move logic get measured.
//
//   node eval/synth/stills.js                      12 games, someone answers questions
//   node eval/synth/stills.js --games 40 --alone   nobody ever touches the phone
//   node eval/synth/stills.js --hard               low cameras, bad light, careless placing
//   node eval/synth/stills.js --slop 0.15          corners marked that many squares off
//   node eval/synth/stills.js --seed 7 --games 1 -v

import { Chess } from '../../src/vendor/chess.js';
import { BoardWarp } from '../../src/core/warp.js';
import { snapshot } from '../../src/core/features.js';
import { straighten } from '../../src/core/align.js';
import { Tracker } from '../../src/core/tracker.js';
import { Scene, mulberry32 } from '../../src/demo/scene.js';
import { piecesFromFen } from '../../src/demo/script.js';
import { createOperator, summarize } from '../evaluate.js';

const pick = (rand, list) => list[Math.floor(rand() * list.length)];

// Random legal moves, leaning toward captures, castling and pawn play so
// the interesting cases come up often.
export function randomGame(rand, plies) {
  const c = new Chess();
  const out = [];
  while (out.length < plies && !c.isGameOver()) {
    const moves = c.moves({ verbose: true });
    const weight = (m) => (/[kq]/.test(m.flags) ? 30 : m.flags.includes('e') ? 40 : m.promotion ? 6 : m.captured ? 3 : 1);
    let r = rand() * moves.reduce((a, m) => a + weight(m), 0);
    const m = moves.find((x) => (r -= weight(x)) <= 0) || moves[0];
    c.move(m);
    out.push({ san: m.san, fen: c.fen() });
  }
  return out;
}

// hard: low cameras, poor light, and pieces put down carelessly.
export function randomSetup(rand, seed, { tilt, hard } = {}) {
  if (hard) {
    return {
      ...randomSetup(rand, seed, { tilt: tilt ?? pick(rand, [30, 45, 52, 58]) }),
      board: pick(rand, ['wood', 'wood', 'vinyl-brown']),
      pieces: 'wood',
      light: { gain: 0.35 + rand() * 0.25, gradient: 0.3 + rand() * 0.3, warmth: rand() * 0.1 },
      noise: 3 + rand() * 2,
      shape: randomShape(seed, 0.2),
    };
  }
  return {
    width: 640,
    height: 480,
    tilt: tilt ?? pick(rand, [0, 10, 20, 30, 45]),
    azimuth: pick(rand, [0, 0, 0, 90, 180, 25]),
    distance: 11.5 + rand() * 2.5,
    board: pick(rand, ['vinyl-green', 'vinyl-brown', 'wood']),
    pieces: pick(rand, ['plastic', 'wood']),
    light: { gain: 0.6 + rand() * 0.5, gradient: rand() * 0.4, warmth: (rand() - 0.5) * 0.16 },
    noise: 1.5 + rand() * 1.5, // about what is left after averaging five frames
    shape: randomShape(seed, 0.12),
    seed,
  };
}

// No two sets have the same proportions, and the tracker only knows
// typical ones. Factors for the height and width of each kind of piece.
function randomShape(seed, spread) {
  const rand = mulberry32(seed * 7919 + 13);
  const f = () => 1 + (rand() - 0.5) * 2 * spread;
  const [tall, wide] = [f(), f()];
  return Object.fromEntries([...'PRNBQK'].map((t) => [t, [tall * (1 + (rand() - 0.5) * spread), wide * (1 + (rand() - 0.5) * spread)]]));
}

// Where each piece stands: carried pieces land a little off center, the
// others stay exactly where they were.
export class Placement {
  constructor(rand, spread = 0.09) {
    this.rand = rand;
    this.spread = spread;
    this.at = new Map();
  }

  place(fen, touched = null) {
    const pieces = piecesFromFen(fen);
    const next = new Map();
    for (const p of pieces) {
      const key = `${Math.floor(p.x)},${Math.floor(p.y)}`;
      const old = this.at.get(key);
      const same = old && old.code === p.code && !(touched && touched.has(key));
      const o = same ? old : { code: p.code, dx: (this.rand() - 0.5) * 2 * this.spread, dy: (this.rand() - 0.5) * 2 * this.spread };
      next.set(key, o);
      p.x += o.dx;
      p.y += o.dy;
    }
    this.at = next;
    return pieces;
  }
}

// slop: how far off the corners are marked, in squares.
export function playGame({ seed, plies = 60, alone = false, tilt, hard = false, slop = hard ? 0.1 : 0.06, verbose = false }) {
  const rand = mulberry32(seed);
  const game = randomGame(rand, plies);
  const setup = randomSetup(rand, seed, { tilt, hard });
  let scene = new Scene(setup);
  // Setup makes sure the whole board is in the picture, so do the same.
  const inside = ([x, y]) => x > 8 && y > 8 && x < scene.W - 8 && y < scene.H - 8;
  while (!scene.corners().every(inside)) scene = new Scene({ ...setup, distance: (setup.distance += 1) });
  const tap = mulberry32(seed * 104729 + 7);
  const square = Math.hypot(...[0, 1].map((i) => scene.corners()[1][i] - scene.corners()[0][i])) / 8;
  const corners = scene.corners().map((c) => c.map((v) => v + (tap() - 0.5) * 2 * slop * square));
  let warp = new BoardWarp({ corners, width: scene.W, height: scene.H });
  const placement = new Placement(rand, hard ? 0.17 : 0.09);
  const start = new Chess().fen();
  if (slop) {
    // The app straightens the corners on its first look.
    const first = scene.render({ pieces: placement.place(start), hands: [], light: setup.light });
    const fit = straighten(corners, { width: scene.W, height: scene.H }, (w) => snapshot(w, w.apply(first)));
    if (fit && fit.far > 0.06 && fit.far < 0.9) warp = new BoardWarp({ corners: fit.corners, width: scene.W, height: scene.H });
  }
  const tracker = new Tracker(warp);
  const truth = game.map((m, i) => ({ san: m.san, done: (i + 1) * 10 }));
  const op = createOperator({ tracker, truth, alone, verbose });
  const still = (fen, t, checks) => {
    const light = { gain: setup.light.gain * (1 + 0.1 * Math.sin(t / 90000)) };
    const frame = scene.render({ pieces: placement.place(fen), hands: [], light });
    const snap = snapshot(warp, warp.apply(frame));
    // The app looks about once a second for as long as the board is still.
    // Nothing new can happen once it is back to watching.
    for (let k = 0; k < checks; k++) {
      op.handle(tracker.onStill(snap, t + k * 1000, t - 600), t + k * 1000);
      if (tracker.state === 'watching') break;
    }
  };
  still(start, 0, 1);
  game.forEach((m, i) => {
    const t = (i + 1) * 10000;
    op.handle(tracker.onMotion(t - 1000), t - 1000);
    still(m.fen, t, 8);
  });
  if (tracker.finish) op.handle(tracker.finish(game.length * 10000 + 9000), game.length * 10000 + 9000);
  return { setup, m: op.finish() };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const num = (name, d) => (args.includes(name) ? Number(args[args.indexOf(name) + 1]) : d);
  const games = num('--games', 12);
  const seed0 = num('--seed', 1);
  const plies = num('--plies', 60);
  const alone = args.includes('--alone');
  const hard = args.includes('--hard');
  const verbose = args.includes('-v');
  const byTilt = new Map();
  const total = { moves: 0, auto: 0, tapped: 0, manual: 0, missed: 0, wrong: 0, prompts: 0, badPrompts: 0, mismatches: 0 };
  const started = Date.now();
  for (let i = 0; i < games; i++) {
    const seed = seed0 + i;
    const { setup, m } = playGame({ seed, plies, alone, tilt: args.includes('--tilt') ? num('--tilt') : undefined, hard, slop: args.includes('--slop') ? num('--slop') : undefined, verbose });
    const s = summarize(m);
    const row = byTilt.get(setup.tilt) || Object.fromEntries(Object.keys(total).map((k) => [k, 0]));
    for (const k of Object.keys(total)) {
      total[k] += s[k];
      row[k] += s[k];
    }
    byTilt.set(setup.tilt, row);
    const flag = m.wrong ? ' WRONG' : s.auto < s.moves ? ' *' : '';
    console.log(`seed ${seed}: tilt ${setup.tilt} az ${setup.azimuth} ${setup.board}/${setup.pieces} light ${setup.light.gain.toFixed(2)}: ${s.auto}/${s.moves} auto, ${s.tapped} tapped, ${s.manual} by hand, ${s.missed} missed, ${s.wrong} wrong, ${s.prompts} asked${flag}`);
    for (const w of m.wrongDetails) console.log(`   wrong: recorded ${w.got.join(' ')}, played ${w.want.join(' ')}`);
  }
  const pct = (r) => `${((100 * r.auto) / (r.moves || 1)).toFixed(1)}% auto, ${r.tapped} tapped, ${r.manual} by hand, ${r.missed} missed, ${r.wrong} wrong, ${r.prompts} asked (${r.badPrompts} without the right move), ${r.mismatches} alerts`;
  for (const [t, r] of [...byTilt].sort((a, b) => a[0] - b[0])) console.log(`tilt ${String(t).padStart(2)}: ${r.moves} moves, ${pct(r)}`);
  console.log(`all: ${total.moves} moves, ${pct(total)}  (${((Date.now() - started) / 1000).toFixed(0)} s)`);
}
