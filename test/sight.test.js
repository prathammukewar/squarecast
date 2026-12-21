// What the camera should see, checked against the renderer's own camera.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../src/vendor/chess.js';
import { BoardWarp } from '../src/core/warp.js';
import { snapshot, compare } from '../src/core/features.js';
import { Sight, Evidence, cameraPosition, cameraTilt } from '../src/core/sight.js';
import { singleMoves, layoutOf } from '../src/core/moves.js';
import { squareIndex } from '../src/core/squares.js';
import { Scene } from '../src/demo/scene.js';
import { piecesFromFen } from '../src/demo/script.js';

const make = (options) => {
  const scene = new Scene({ seed: 5, samples: 1, noise: 2, ...options });
  const warp = new BoardWarp({ corners: scene.corners(), width: scene.W, height: scene.H });
  const look = (fen, light) => snapshot(warp, warp.apply(scene.render({ pieces: piecesFromFen(fen), hands: [], light })));
  return { scene, warp, look };
};

test('the four corners give the position of the camera', () => {
  for (const [tilt, azimuth, distance] of [[30, 25, 13], [45, 0, 12], [45, 90, 14], [58, 180, 14]]) {
    const { scene, warp } = make({ tilt, azimuth, distance });
    const found = cameraPosition(warp.H, warp.width, warp.height);
    assert.ok(Math.abs(cameraTilt(warp.H, warp.width, warp.height) - tilt) < 1);
    found.forEach((v, i) => assert.ok(Math.abs(v - scene.cam.C[i]) < 0.05, `tilt ${tilt}: ${found} is not ${scene.cam.C}`));
  }
});

test('from a low camera a tall piece covers the square behind it, a pawn does not', () => {
  const { warp } = make({ tilt: 50, distance: 13 });
  const sight = new Sight(warp);
  const behind = (type) => [...sight.covers(squareIndex('e4'), type).cells].filter((c) => sight.squareOfCell[c] === squareIndex('e6')).length;
  assert.ok(behind('K') > 0);
  assert.equal(behind('P'), 0);
});

test('the move that was played explains the picture best, also when it uncovers a piece', () => {
  const c = new Chess('4k3/8/8/2p5/8/2P5/8/2Q1K3 w - - 0 1');
  const { warp, look } = make({ tilt: 50, distance: 13 });
  const ref = look(c.fen());
  const seen = layoutOf(c);
  const played = new Chess(c.fen());
  played.move('Qf4');
  const snap = look(played.fen());
  const { gains } = compare(warp, snap, ref);
  const ev = new Evidence(new Sight(warp), ref, seen, snap, gains, new Uint8Array(64));
  const scores = singleMoves(c, seen).map((x) => [ev.judge(seen.pieces, x.after).total, x.san[0]]).sort((a, b) => b[0] - a[0]);
  assert.equal(scores[0][1], 'Qf4');
  assert.ok(scores[0][0] - scores[1][0] > 5);
});

test('a square that takes on its own tint has changed; the whole board getting darker has not', () => {
  const { warp, look } = make({ tilt: 0 });
  const ref = look(new Chess().fen());
  const copy = () => ({ ...ref, Rb: ref.Rb.slice(), Gb: ref.Gb.slice(), Bb: ref.Bb.slice(), E: ref.E.slice() });
  // A light king standing square in the middle of d4 can cover it this evenly.
  const covered = copy();
  const d4 = squareIndex('d4');
  for (let k = 0; k < warp.squareOf.length; k++) {
    if (warp.squareOf[k] !== d4) continue;
    covered.Rb[k] *= 0.92;
    covered.Gb[k] *= 1.13;
    covered.Bb[k] *= 1.39;
  }
  assert.ok(compare(warp, covered, ref).d[d4] > 8);
  const dusk = copy();
  for (const key of ['Rb', 'Gb', 'Bb', 'E']) dusk[key] = dusk[key].map((x) => x * 0.7);
  assert.ok(Math.max(...compare(warp, dusk, ref).d) < 6);
});
