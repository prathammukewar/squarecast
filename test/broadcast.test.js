// The Lichess broadcast, against a pretend Lichess: nothing here touches
// the network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Broadcaster, broadcastPgn } from '../app/broadcast.js';
import { signInUrl, finishSignIn, myRounds, parseTags, pushGame, named, LichessError } from '../app/lichess.js';

const settle = () => new Promise((r) => setImmediate(r));

// Timers that only run when told to.
function clock() {
  let list = [];
  let id = 0;
  return {
    later: (fn, ms) => (list.push({ id: ++id, fn, ms }), id),
    cancel: (t) => (list = list.filter((x) => x.id !== t)),
    get waits() {
      return list.map((x) => x.ms);
    },
    async run() {
      const now = list;
      list = [];
      now.forEach((x) => x.fn());
      await settle();
    },
  };
}

function setup(answer = () => ({ moves: 99 })) {
  const time = clock();
  const pushed = [];
  const seen = [];
  const b = new Broadcaster({
    push: async (round, pgn) => {
      pushed.push([round, pgn]);
      return answer(pushed.length, pgn);
    },
    onChange: (id, s) => seen.push([id, s.state]),
    later: time.later,
    cancel: time.cancel,
  });
  return { b, time, pushed, seen };
}

const game = (sans, more = {}) => ({
  id: 7, live: true, result: '*', headers: { White: 'Ann Lee', Black: 'Bo Diaz', Round: '2' }, sans, broadcast: { round: 'r1', delay: 0 }, ...more,
});

test('only the newest state is sent, one request at a time', async () => {
  let release;
  const { b, time, pushed } = setup((n) => (n === 1 ? new Promise((r) => (release = () => r({ moves: 1 }))) : { moves: 9 }));
  b.set(1, { round: 'r', pgn: 'one', moves: 1 });
  await settle();
  b.set(1, { round: 'r', pgn: 'two', moves: 2 });
  b.set(1, { round: 'r', pgn: 'three', moves: 3 });
  await settle();
  assert.equal(pushed.length, 1, 'the second waits for the first');
  release();
  await settle();
  await time.run();
  assert.deepEqual(pushed.map((p) => p[1]), ['one', 'three']);
  assert.equal(b.waiting, false);
});

test('without a connection the moves wait and go out when it is back', async () => {
  let online = false;
  const { b, time, pushed, seen } = setup(() => {
    if (!online) throw new LichessError('offline', 'No answer');
    return { moves: 4 };
  });
  b.set(1, { round: 'r', pgn: 'a', moves: 1 });
  await settle();
  await time.run();
  b.set(1, { round: 'r', pgn: 'ab', moves: 2 });
  await settle();
  assert.equal(pushed.length, 2, 'a new move does not hammer a dead connection');
  assert.deepEqual(time.waits, [6000]);
  online = true;
  b.wake();
  await settle();
  assert.equal(pushed.at(-1)[1], 'ab');
  assert.equal(seen.at(-1)[1], 'sent');
});

test('told to slow down, it waits a full minute whatever happens', async () => {
  const { b, time, pushed } = setup((n) => {
    if (n === 1) throw new LichessError('slow', 'Too many');
    return { moves: 9 };
  });
  b.set(1, { round: 'r', pgn: 'a', moves: 1 });
  await settle();
  b.set(1, { round: 'r', pgn: 'ab', moves: 2 });
  b.wake();
  await settle();
  assert.equal(pushed.length, 1);
  assert.ok(time.waits[0] >= 60000);
  await time.run();
  assert.equal(pushed.length, 2);
});

test('a refused game does not block the others, and is tried again once changed', async () => {
  const { b, time, pushed, seen } = setup((n, pgn) => {
    if (pgn === 'bad') throw new LichessError('refused', 'No');
    return { moves: 9 };
  });
  b.set(1, { round: 'r', pgn: 'bad', moves: 1 });
  b.set(2, { round: 'r', pgn: 'good', moves: 1 });
  await settle();
  await time.run();
  await time.run();
  assert.deepEqual(pushed.map((p) => p[1]), ['bad', 'good']);
  b.set(1, { round: 'r2', pgn: 'fixed', moves: 1 });
  await settle();
  await time.run();
  assert.deepEqual(pushed.at(-1), ['r2', 'fixed']);
  assert.deepEqual(seen.at(-1), [1, 'sent']);
});

test('signed out: it stops, and goes on after signing in again', async () => {
  let ok = false;
  const { b, time, pushed } = setup(() => {
    if (!ok) throw new LichessError('signin', 'Signed out');
    return { moves: 1 };
  });
  b.set(1, { round: 'r', pgn: 'a', moves: 1 });
  await settle();
  await time.run();
  await time.run();
  assert.equal(pushed.length, 1);
  ok = true;
  b.wake();
  await settle();
  assert.equal(pushed.length, 2);
});

test('it says so when Lichess kept fewer moves than were sent', async () => {
  const { b, seen } = setup(() => ({ moves: 3 }));
  b.set(1, { round: 'r', pgn: 'a', moves: 5 });
  await settle();
  assert.equal(seen.at(-1)[1], 'short');
});

test('moves are held back while the game is on, and released at the end', () => {
  const sans = ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5'];
  const g = game(sans, { broadcast: { round: 'r1', delay: 2 } });
  assert.equal(broadcastPgn(g).moves, 1);
  assert.match(broadcastPgn(g).pgn, /\n1\. e4 \*\n$/);
  const over = broadcastPgn({ ...g, live: false, result: '1-0' });
  assert.equal(over.moves, 5);
  assert.match(over.pgn, /3\. Bb5 1-0\n$/);
});

test('a checkmate on the board is not given away by the result', () => {
  const g = game(['f3', 'e5', 'g4', 'Qh4#'], { result: '0-1', broadcast: { round: 'r1', delay: 1 } });
  assert.match(broadcastPgn(g).pgn, /\[Result "\*"\]/);
});

test('a board picked from the round is sent with exactly its own tags', () => {
  const text = `[Event "Club Night: Ann Lee - Bo Diaz"]
[Round "2"]
[White "Ann Lee"]
[Black "Bo Diaz"]
[Result "*"]

*

[Event "Open"]
[Site "Boston"]
[Board "4"]
[White "Cy \\"Ace\\" Fox"]
[Black "Dee Hu"]
[Result "*"]

1. e4 { [%clk 1:30:00] } e5 *

[White "Eve Ito"]
[Black "Flo Jay"]
[Result "1-0"]

1. d4 1-0

[White "?"]
[Black "Gus Kim"]
[Result "*"]

*
`;
  const [one, two, ...rest] = parseTags(text);
  assert.equal(rest.length, 0, 'finished games and missing names are left out');
  assert.deepEqual(one, { tags: { Round: '2', White: 'Ann Lee', Black: 'Bo Diaz' }, started: false });
  assert.equal(two.tags.White, 'Cy "Ace" Fox');
  assert.equal(two.started, true);
  const { pgn } = broadcastPgn(game([], { headers: { ...one.tags, Event: 'Typed in', Date: '2026.12.21' }, broadcast: { round: 'r', tags: one.tags } }));
  assert.doesNotMatch(pgn, /Event|Site/);
  assert.match(pgn, /\[GameId "squarecast-7"\]/);
});

test('names Lichess would drop are caught', () => {
  assert.deepEqual(['', ' ', '?', 'X', 'Unknown', 'Bo', undefined].map(named), [false, false, false, false, false, true, false]);
});

// Requests -----------------------------------------------------------------

const reply = (status, body) => ({ ok: status < 300, status, json: async () => JSON.parse(body), text: async () => body });

test('signing in: the answer must belong to the question', async () => {
  const kept = new Map();
  const keep = { setItem: (k, v) => kept.set(k, v), getItem: (k) => kept.get(k) ?? null, removeItem: (k) => kept.delete(k) };
  const url = new URL(await signInUrl('https://example.org/app/', keep));
  assert.equal(url.origin + url.pathname, 'https://lichess.org/oauth');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const { verifier, state } = JSON.parse([...kept.values()][0]);
  assert.ok(verifier.length >= 43 && !url.href.includes(verifier));

  const calls = [];
  globalThis.fetch = async (u, init) => {
    calls.push([u, init]);
    return u.endsWith('/api/token') ? reply(200, '{"access_token":"tok"}') : reply(200, '{"username":"Ann"}');
  };
  assert.equal(await finishSignIn('?x=1', keep), null);
  assert.deepEqual(await finishSignIn(`?code=abc&state=${state}`, keep), { token: 'tok', user: 'Ann' });
  assert.equal(calls[0][1].body.get('code_verifier'), verifier);
  assert.equal(calls[1][1].headers.Authorization, 'Bearer tok');
  await assert.rejects(finishSignIn(`?code=abc&state=${state}`, keep), /not started here/);
});

test('only rounds that can be written to and are not over are listed', async () => {
  const row = (id, more = {}, writeable = true) => JSON.stringify({ tour: { name: 'Club' }, round: { id, name: `Round ${id}`, url: `u/${id}`, ...more }, study: { writeable } });
  globalThis.fetch = async () => reply(200, [row('1'), row('2', { finishedAt: 5 }), row('3', {}, false), ''].join('\n'));
  assert.deepEqual(await myRounds('t'), [{ id: '1', name: 'Club, Round 1', url: 'u/1' }]);
});

test('answers from Lichess are sorted into what to do about them', async () => {
  const kindOf = async (res) => {
    globalThis.fetch = async () => {
      if (res instanceof Error) throw res;
      return res;
    };
    return pushGame('t', 'r', 'pgn').then((r) => r, (e) => e.kind);
  };
  assert.deepEqual(await kindOf(reply(200, '{"games":[{"tags":{},"moves":12}]}')), { moves: 12 });
  assert.equal(await kindOf(new TypeError('Failed to fetch')), 'offline');
  assert.equal(await kindOf(reply(502, 'x')), 'offline');
  assert.equal(await kindOf(reply(429, '{}')), 'slow');
  assert.equal(await kindOf(reply(401, '{}')), 'signin');
  assert.equal(await kindOf(reply(404, '{}')), 'refused');
  assert.equal(await kindOf(reply(200, '{"games":[]}')), 'refused');
  assert.equal(await kindOf(reply(200, '{"games":[{"tags":{},"error":"The relay has an upstream URL"}]}')), 'refused');
});
