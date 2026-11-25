import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Tracker } from '../src/core/tracker.js';

test('changing the promoted piece rechecks whether the game is over', () => {
  // a8=Q is mate on the back rank; a8=N is not.
  const t = new Tracker(null, { fen: '6k1/P4ppp/8/8/8/8/8/6K1 w - - 0 1' });
  const played = t.play('a8=Q', 0);
  assert.ok(played.some((e) => e.type === 'gameover' && e.reason === 'checkmate'));
  const toKnight = t.setPromotion('n', 1);
  assert.deepEqual(toKnight.map((e) => e.type), ['promotion-changed']);
  const toRook = t.setPromotion('r', 2);
  assert.ok(toRook.some((e) => e.type === 'gameover' && e.result === '1-0'));
});
