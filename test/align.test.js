// Finding the board again after the camera moved, and straightening
// corners that were tapped by hand.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../src/vendor/chess.js';
import { BoardWarp } from '../src/core/warp.js';
import { snapshot } from '../src/core/features.js';
import { findShift, straighten } from '../src/core/align.js';
import { Pipeline } from '../src/core/pipeline.js';
import { Scene } from '../src/demo/scene.js';
import { piecesFromFen } from '../src/demo/script.js';

const at = (sans) => {
  const c = new Chess();
  for (const s of sans) c.move(s);
  return c.fen();
};
const base = { tilt: 30, azimuth: 0, distance: 14, board: 'vinyl-brown', samples: 1, noise: 2, seed: 8 };
const knocked = { ...base, tilt: 32, azimuth: 4, distance: 14.3 };
const see = (scene, warp, fen) => snapshot(warp, warp.apply(scene.render({ pieces: piecesFromFen(fen), hands: [] })));
const warpOf = (scene, corners = scene.corners()) => new BoardWarp({ corners, width: scene.W, height: scene.H });
const square = (scene) => {
  const [a, h] = scene.corners();
  return Math.hypot(h[0] - a[0], h[1] - a[1]) / 8;
};
const worst = (a, b, side) => Math.max(...a.map((c, i) => Math.hypot(c[0] - b[i][0], c[1] - b[i][1]))) / side;

test('a knocked camera is found again, even though a piece moved meanwhile', () => {
  const [a, b] = [new Scene(base), new Scene(knocked)];
  const warp = warpOf(a);
  const fit = findShift(warp, see(a, warp, at(['e4', 'e5'])), see(b, warp, at(['e4', 'e5', 'Nf3'])));
  assert.ok(worst(a.corners(), b.corners(), square(b)) > 0.2, 'the test needs a real knock');
  assert.ok(worst(fit.corners, b.corners(), square(b)) < 0.05);
});

test('small knocks are found in every direction', () => {
  // Most of the picture still agrees after these; only the edges of the
  // squares show them.
  const scene = new Scene({ tilt: 0, board: 'vinyl-green', seed: 11 });
  const warp = warpOf(scene);
  const pieces = piecesFromFen(at(['e4', 'e5']));
  const shot = (shift) => snapshot(warp, warp.apply(scene.render({ pieces, hands: [], shift })));
  const before = shot([0, 0]);
  for (const [dx, dy] of [[5, 0], [0, 5], [0, -5], [7, 5], [-7, 5], [7, -5], [12, 9]]) {
    const fit = findShift(warp, before, shot([dx, dy]));
    assert.ok(fit.match >= 0.85, `${dx},${dy} matches ${fit.match.toFixed(2)}`);
    assert.ok(worst(fit.corners, scene.corners().map(([x, y]) => [x + dx, y + dy]), square(scene)) < 0.05, `${dx},${dy}`);
  }
});

test('a camera that did not move is left alone', () => {
  const a = new Scene(base);
  const warp = warpOf(a);
  assert.ok(findShift(warp, see(a, warp, at(['e4'])), see(a, warp, at(['e4', 'e5', 'Nf3', 'Nc6']))).far < 0.02);
});

test('corners tapped a little off are pulled onto the squares', () => {
  const a = new Scene(base);
  const side = square(a);
  const tapped = a.corners().map(([x, y], i) => [x + [0.2, -0.15, 0.1, -0.2][i] * side, y + [-0.1, 0.2, 0.15, 0.1][i] * side]);
  const fit = straighten(tapped, { width: a.W, height: a.H }, (warp) => see(a, warp, at([])));
  assert.ok(worst(fit.corners, a.corners(), side) < 0.06);
});

test('corners are left alone when there is no starting position to go by', () => {
  const a = new Scene(base);
  const late = '4k3/8/3r4/2p1P3/1pP2P2/1P1K4/8/3R4 w - - 0 40';
  const side = square(a);
  // Marked a whole square off: nothing to be sure of.
  const wrong = a.corners().map(([x, y]) => [x + 1.1 * side, y]);
  const fit = straighten(wrong, { width: a.W, height: a.H }, (warp) => see(a, warp, late));
  assert.ok(!fit || worst(fit.corners, a.corners(), side) < 0.1);
});

test('the game goes on after the phone is knocked', () => {
  const [a, b] = [new Scene(base), new Scene(knocked)];
  const pipe = new Pipeline({ corners: a.corners(), width: a.W, height: a.H });
  const events = [];
  let t = 0;
  const show = (scene, fen, hands, frames) => {
    for (let i = 0; i < frames; i++, t += 100) events.push(...pipe.processFrame(scene.render({ pieces: piecesFromFen(fen), hands }), t));
  };
  const hand = [{ x: 4.5, y: 3.5, z: 0.9, side: 'w' }];
  show(a, at([]), [], 9);
  show(a, at([]), hand, 3);
  show(a, at(['e4']), [], 9);
  show(b, at(['e4']), hand, 3);
  show(b, at(['e4', 'c5']), [], 18);
  show(b, at(['e4', 'c5']), hand, 3);
  show(b, at(['e4', 'c5', 'Nf3']), [], 9);
  assert.deepEqual(pipe.chess.history(), ['e4', 'c5', 'Nf3']);
  assert.equal(events.filter((e) => e.type === 'moved').length, 1);
  assert.equal(events.filter((e) => e.type === 'ask').length, 0);
});
