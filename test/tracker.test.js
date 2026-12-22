// The tracker on single rendered pictures: what it records, what it
// asks, and what it leaves alone. Much faster than playing video.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Chess } from '../src/vendor/chess.js';
import { BoardWarp } from '../src/core/warp.js';
import { snapshot } from '../src/core/features.js';
import { Tracker } from '../src/core/tracker.js';
import { Scene } from '../src/demo/scene.js';
import { piecesFromFen } from '../src/demo/script.js';
import { playGame } from '../eval/synth/stills.js';

function table({ corners, moves, scene: options } = {}) {
  const scene = new Scene({ seed: 21, tilt: 30, samples: 1, noise: 2, ...options });
  const warp = new BoardWarp({ corners: corners ? corners(scene.corners()) : scene.corners(), width: scene.W, height: scene.H });
  const tracker = new Tracker(warp, { moves });
  let t = 0;
  return {
    tracker,
    // The board is still in this position for `seconds`, seen once a second.
    show(fen, seconds = 1, nudge = {}) {
      const events = tracker.calibrated ? tracker.onMotion(t) : [];
      for (let k = 0; k < seconds; k++) {
        const pieces = piecesFromFen(fen).map((p) => {
          const by = nudge[`${Math.floor(p.x)},${Math.floor(p.y)}`];
          return by ? { ...p, x: p.x + by[0], y: p.y + by[1] } : p;
        });
        events.push(...tracker.onStill(snapshot(warp, warp.apply(scene.render({ pieces, hands: [] }))), t, t - 600));
        t += 1000;
      }
      return events;
    },
  };
}

const at = (sans) => {
  const c = new Chess();
  for (const s of sans) c.move(s);
  return c.fen();
};
const START = at([]);
const types = (events) => events.map((e) => e.type).filter((x) => x !== 'status');

test('castling done rook first is recorded as castling, not as a rook move', () => {
  const line = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5'];
  const b = table({ moves: line });
  b.show(at(line));
  assert.deepEqual(types(b.show(at([...line, 'Rf1']), 2)), []);
  const done = b.show(at([...line, 'O-O']), 2).find((e) => e.type === 'commit');
  assert.deepEqual(done.san, ['O-O']);
});

test('a rook that really stops beside its king is recorded after a moment', () => {
  const line = ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5'];
  const b = table({ moves: line });
  b.show(at(line));
  const done = b.show(at([...line, 'Rf1']), 6).find((e) => e.type === 'commit');
  assert.deepEqual(done.san, ['Rf1']);
});

test('putting the pieces back on their squares starts the next game', () => {
  const line = ['e4', 'e5', 'Nf3', 'Nc6'];
  const b = table();
  b.show(START);
  for (let i = 1; i <= line.length; i++) b.show(at(line.slice(0, i)));
  assert.deepEqual(b.tracker.chess.history(), line);
  assert.deepEqual(types(b.show(START, 2)), ['newgame']);
  assert.deepEqual(b.tracker.chess.history(), []);
  assert.deepEqual(b.show(at(['d4'])).find((e) => e.type === 'commit').san, ['d4']);
});

test('nothing is recorded once the game is over', () => {
  const mate = ['f3', 'e5', 'g4', 'Qh4#'];
  const b = table({ moves: mate.slice(0, 3) });
  b.show(at(mate.slice(0, 3)));
  assert.ok(types(b.show(at(mate))).includes('gameover'));
  const c = new Chess(at(mate));
  c.remove('e1');
  c.put({ type: 'k', color: 'w' }, 'e4');
  assert.deepEqual(types(b.show(c.fen(), 15)), []);
});

test('a move undone by hand comes back only as a question', () => {
  const b = table();
  b.show(START);
  b.show(at(['e4']));
  b.tracker.undo(5000);
  const single = b.show(at(['e4']), 2);
  assert.deepEqual(types(single), ['ask']);
  // Also when it is seen together with the reply.
  const d = table();
  d.show(START);
  d.show(at(['e4']));
  d.tracker.undo(5000);
  assert.deepEqual(types(d.show(at(['e4', 'e5']), 2)), ['ask']);
});

test('two moves are not recorded in an order the camera saw to be wrong', () => {
  // White's first move went unseen (here: it is simply not on the board),
  // Black's reply was seen, then White's next move.
  const b = table();
  b.show(START);
  const replyOnly = new Chess(at(['e3', 'a6']));
  replyOnly.remove('e3');
  replyOnly.put({ type: 'p', color: 'w' }, 'e2');
  assert.deepEqual(types(b.show(replyOnly.fen(), 3)), []);
  const after = new Chess(at(['Nc3', 'a6']));
  const events = b.show(after.fen(), 14);
  assert.ok(!types(events).includes('commit'));
  assert.ok(types(events).includes('mismatch'));
  // Entering the move that was missed is enough; the rest is on the board.
  b.tracker.play('e3', 30000);
  assert.ok(!b.tracker.chess.history().includes('Nc3'));
});

test('a piece straightened on its square changes nothing', () => {
  const b = table();
  b.show(START);
  const nudge = { '6,0': [0.14, 0.1], '3,1': [-0.12, 0.08] };
  assert.deepEqual(types(b.show(START, 4, nudge)), []);
  assert.deepEqual(b.show(at(['Nf3']), 1, nudge).find((e) => e.type === 'commit').san, ['Nf3']);
});

test('a game picked up again goes on from where it was', () => {
  const line = ['d4', 'd5', 'c4', 'dxc4', 'e3', 'b5'];
  const b = table({ moves: line });
  const [cal] = b.show(at(line));
  assert.equal(cal.type, 'calibrated');
  assert.deepEqual(cal.mismatched, []);
  assert.deepEqual(b.show(at([...line, 'a4'])).find((e) => e.type === 'commit').san, ['a4']);
  assert.equal(b.tracker.chess.history().length, 7);
});

test('the setup check notices a missing piece and a board marked the wrong way around', () => {
  const gone = new Chess();
  gone.remove('g8');
  const [cal] = table().show(gone.fen());
  assert.ok(cal.mismatched.includes(62), `g8 not in ${cal.mismatched}`);
  assert.equal(cal.swapped, false);
  const [turned] = table({ corners: ([a, b, c, d]) => [c, d, a, b] }).show(START);
  assert.equal(turned.swapped, true);
});

// Low camera, poor light, careless placing, and nobody near the phone.
for (const seed of [312, 328]) {
  test(`a question nobody answers is settled by later moves (game ${seed})`, () => {
    const { m } = playGame({ seed, plies: 14, tilt: 50, hard: true, slop: 0, alone: true });
    assert.equal(m.prompts, 1);
    assert.equal(m.wrong, 0);
    assert.equal(m.missed, 0);
    assert.equal(m.auto, 14);
  });
}

// From a low camera a queen hides the pawn behind it, so now and then a
// move can't be seen in full. With nobody there to ask, the game used to
// stop at that point.
test('a move that is only half seen is asked about later, not lost', () => {
  const { m } = playGame({ seed: 521, plies: 16, tilt: 58, hard: true, alone: true });
  assert.equal(m.wrong, 0);
  assert.equal(m.missed, 0);
  assert.ok(m.tapped > 4 && m.prompts === 2);
});
