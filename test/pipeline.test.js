// The whole pipeline on rendered frames: calibration, commits, and the
// questions it should ask instead of guessing.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../src/vendor/chess.js';
import { Pipeline } from '../src/core/pipeline.js';
import { Scene } from '../src/demo/scene.js';
import { piecesFromFen } from '../src/demo/script.js';
import { runScenario } from '../eval/synth/run.js';
import { SCENARIOS } from '../eval/synth/scenarios.js';

const START = new Chess().fen();
const after = (...sans) => {
  const c = new Chess();
  for (const s of sans) c.move(s);
  return c.fen();
};

// Plays a list of [what, seconds] steps at 10 fps. `what` is a FEN (the
// board sits still in that position) or a hand ({ x, y, z, side }).
function play(scene, steps, pipe) {
  const events = [];
  let t = pipe.clock || 0;
  let pieces = pipe.lastPieces || piecesFromFen(START);
  for (const [what, seconds] of steps) {
    const hands = [];
    if (typeof what === 'string') pieces = piecesFromFen(what);
    else if (what) hands.push({ z: 0.9, side: 'w', ...what });
    for (let i = 0; i < seconds * 10; i++) {
      const frame = scene.render({ pieces, hands });
      events.push(...pipe.processFrame(frame, t));
      t += 100;
    }
  }
  pipe.clock = t;
  pipe.lastPieces = pieces;
  return events;
}

const hand = { x: 4.5, y: 3.5 };

function setup(sceneOptions = {}) {
  const scene = new Scene({ seed: 11, ...sceneOptions });
  const pipe = new Pipeline({ corners: scene.corners(), width: scene.W, height: scene.H });
  return { scene, pipe };
}

test('calibrates on the starting position and records a move', () => {
  const { scene, pipe } = setup();
  const ev = play(scene, [[START, 1.5], [hand, 0.5], [after('e4'), 1.5]], pipe);
  const cal = ev.find((e) => e.type === 'calibrated');
  assert.deepEqual(cal.mismatched, []);
  const commits = ev.filter((e) => e.type === 'commit');
  assert.deepEqual(commits.map((e) => e.san.join(' ')), ['e4']);
});

test('a hand that comes and goes without moving anything records nothing', () => {
  const { scene, pipe } = setup();
  const ev = play(scene, [[START, 1.5], [hand, 1], [START, 3]], pipe);
  assert.equal(ev.filter((e) => e.type === 'commit' || e.type === 'ask').length, 0);
});

test('the board going back to the previous position offers a takeback', () => {
  const { scene, pipe } = setup();
  const ev = play(scene, [[START, 1.5], [hand, 0.5], [after('e4'), 1.5], [hand, 0.5], [START, 2]], pipe);
  const ask = ev.find((e) => e.type === 'ask');
  assert.equal(ask.reason, 'takeback');
  assert.equal(ask.options[0].kind, 'takeback');
  pipe.tracker.answer(ask.id, 0, 99999);
  assert.equal(pipe.chess.history().length, 0);
});

test('the same side moving again offers to replace the last move', () => {
  const { scene, pipe } = setup();
  const ev = play(scene, [[START, 1.5], [hand, 0.5], [after('e4'), 1.5], [hand, 0.5], [after('d4'), 2]], pipe);
  const ask = ev.find((e) => e.type === 'ask');
  assert.equal(ask.reason, 'replace');
  assert.deepEqual(ask.options[0].san, ['d4']);
  pipe.tracker.answer(ask.id, 0, 99999);
  assert.equal(pipe.chess.history().join(' '), 'd4');
});

test('two moves made before the board is still are recorded as a pair', () => {
  const { scene, pipe } = setup();
  const ev = play(scene, [[START, 1.5], [hand, 0.5], [after('Nf3', 'd5'), 2]], pipe);
  const commit = ev.find((e) => e.type === 'commit');
  assert.deepEqual(commit.san, ['Nf3', 'd5']);
});

test('a board that matches no legal continuation is never recorded', () => {
  const { scene, pipe } = setup();
  // White's knight jumps to a square it can't reach.
  const bad = 'rnbqkbnr/pppppppp/8/8/4N3/8/PPPPPPPP/R1BQKBNR b KQkq - 0 1';
  const ev = play(scene, [[START, 1.5], [hand, 0.5], [bad, 8]], pipe);
  assert.equal(ev.filter((e) => e.type === 'commit').length, 0);
  // It asks (none of the offered moves is right), then, once the question
  // is waved off, says the board doesn't match the record.
  const ask = ev.find((e) => e.type === 'ask');
  assert.ok(ask);
  pipe.tracker.answer(ask.id, null, ask.t);
  const more = play(scene, [[bad, 12]], pipe);
  assert.equal(more.filter((e) => e.type === 'commit').length, 0);
  assert.ok(more.some((e) => e.type === 'mismatch'));
});

test('an arm resting on the edge of the board is not a move', () => {
  // Seen from above the board nearly fills the picture, so only a sliver
  // of the arm shows outside it.
  const { scene, pipe } = setup({ tilt: 0, board: 'vinyl-green', seed: 7 });
  const ev = play(scene, [[START, 1.5], [{ x: 0.5, y: 2.5, z: 0.25 }, 6], [START, 1.5], [hand, 0.5], [after('e4'), 1.5]], pipe);
  assert.equal(ev.filter((e) => e.type === 'ask').length, 0);
  assert.deepEqual(pipe.chess.history(), ['e4']);
});

test('a hand caught in the last picture does not hide the next move', async () => {
  const m = await runScenario('ruy-wood-dim', { plies: 4 });
  assert.equal(m.auto, 4);
});

test('a question that was waved off does not come back', () => {
  // e4, with the knight on g8 nudged on the way.
  const { scene, pipe } = setup();
  const nudged = piecesFromFen(after('e4')).map((p) => (Math.abs(p.x - 6.5) < 0.1 && p.y > 7 ? { ...p, x: p.x + 0.3, y: p.y - 0.1 } : p));
  play(scene, [[START, 1.2], [hand, 0.4]], pipe);
  pipe.lastPieces = nudged;
  let asks = 0;
  for (let i = 0; i < 10; i++) {
    for (const e of play(scene, [[null, 1]], pipe)) {
      if (e.type !== 'ask') continue;
      asks++;
      pipe.tracker.answer(e.id, null, e.t);
    }
  }
  assert.equal(asks, 1);
});

test('a move made while the phone was knocked is still recorded', () => {
  // Found again to under a pixel, which is enough to change the look of
  // the busy squares around the knight.
  const { scene, pipe } = setup({ tilt: 20, board: 'wood', seed: 22 });
  play(scene, [
    [START, 1.5], [hand, 0.5], [after('e4'), 1.5], [hand, 0.5], [after('e4', 'e5'), 1.5], [hand, 0.5], [after('e4', 'e5', 'Nf3'), 1.5],
  ], pipe);
  const events = [];
  let t = pipe.clock;
  for (const [fen, hands, seconds] of [[after('e4', 'e5', 'Nf3'), [{ z: 0.9, side: 'b', ...hand }], 0.5], [after('e4', 'e5', 'Nf3', 'Nc6'), [], 3]]) {
    for (let i = 0; i < seconds * 10; i++, t += 100) {
      events.push(...pipe.processFrame(scene.render({ pieces: piecesFromFen(fen), hands, shift: [30, 18] }), t));
    }
  }
  assert.equal(pipe.chess.history().at(-1), 'Nc6');
  assert.equal(events.filter((e) => e.type === 'ask' || e.type === 'mismatch').length, 0);
});

test('a phone moved too far to follow is reported, not ignored', () => {
  const { scene, pipe } = setup();
  play(scene, [[START, 1.5], [hand, 0.5], [after('e4'), 1.5]], pipe);
  const events = [];
  let t = pipe.clock;
  const show = (fen, hands, seconds) => {
    for (let i = 0; i < seconds * 10; i++, t += 100) {
      events.push(...pipe.processFrame(scene.render({ pieces: piecesFromFen(fen), hands, shift: [105, 70] }), t));
    }
  };
  show(after('e4'), [{ z: 0.9, side: 'w', ...hand }], 0.5);
  show(after('e4', 'e5'), [], 16);
  assert.ok(events.some((e) => e.type === 'mismatch' || e.type === 'ask'));
  assert.deepEqual(pipe.chess.history(), ['e4']);
});

test('promotion defaults to a queen and the piece can be changed', () => {
  const fen = '4k3/P7/8/8/8/8/8/4K3 w - - 0 1';
  const scene = new Scene({ seed: 12 });
  const pipe = new Pipeline({ corners: scene.corners(), width: scene.W, height: scene.H, fen });
  const ev = [];
  let t = 0;
  for (const [f, secs] of [[fen, 1.5], [null, 0.5], ['N3k3/8/8/8/8/8/8/4K3 b - - 0 1', 1.5]]) {
    for (let i = 0; i < secs * 10; i++) {
      const state = f ? { pieces: piecesFromFen(f), hands: [] } : { pieces: piecesFromFen(fen), hands: [{ x: 0.5, y: 7.5, z: 0.9, side: 'w' }] };
      ev.push(...pipe.processFrame(scene.render(state), t));
      t += 100;
    }
  }
  assert.ok(ev.some((e) => e.type === 'promotion'));
  assert.equal(pipe.chess.history()[0], 'a8=Q+');
  pipe.tracker.setPromotion('n', t);
  assert.equal(pipe.chess.history()[0], 'a8=N');
});

for (const name of ['ruy-overhead', 'ruy-side-45']) {
  test(`synthetic game "${name}": every move recorded, none wrong`, async () => {
    const sc = SCENARIOS[name];
    const m = await runScenario(name, { fps: 8 });
    assert.equal(m.wrong, 0);
    assert.equal(m.missed, 0);
    assert.equal(m.auto, sc.moves.length);
  });
}
