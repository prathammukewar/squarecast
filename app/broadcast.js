// Keeps games on a Lichess broadcast up to date.
//
// Every push carries the whole game so far, so there is no list of moves to
// get out of step: only the newest state of each game matters, and sending
// it again does no harm. Without a connection the state waits and is sent
// when Lichess can be reached. One request at a time, as Lichess asks.

import { formatPgn } from '../src/core/pgn.js';

const WAITS = [3000, 6000, 12000, 30000, 60000]; // after failures in a row
const SLOW = 65000; // Lichess: wait a full minute when told to slow down
const GAP = 1000; // between two pushes

export const gameId = (game) => `squarecast-${game.id}`;

// What to send for a game right now.
// game.broadcast: { round, name, url, delay, tags }. delay is how many full
// moves viewers are behind while the game is being played.
export function broadcastPgn(game) {
  const { delay = 0, tags = {} } = game.broadcast;
  const over = !game.live;
  const sans = over || !delay ? game.sans : game.sans.slice(0, Math.max(0, game.sans.length - 2 * delay));
  // GameId ties the pushes together even if a name is corrected later, and
  // keeps a rematch from overwriting the first game.
  const headers = { ...game.headers };
  // A board picked from the round is matched by these, missing ones too.
  if (tags.White) for (const k of ['Event', 'Site', 'Round', 'Board']) delete headers[k];
  Object.assign(headers, tags, { GameId: tags.GameId || gameId(game) });
  return {
    pgn: formatPgn({ headers, moves: sans, result: over ? game.result || '*' : '*', roster: false }),
    moves: sans.length,
  };
}

export class Broadcaster {
  // push(round, pgn) sends and resolves to { moves }, or throws an error
  // with a kind (see LichessError). onChange(id, status) reports progress.
  constructor({ push, onChange = () => {}, later = (fn, ms) => setTimeout(fn, ms), cancel = (t) => clearTimeout(t) }) {
    Object.assign(this, { push, onChange, later, cancel });
    this.games = new Map(); // id -> { round, pgn, moves, sent, stuck }
    this.sending = false;
    this.timer = null;
    this.failures = 0;
  }

  // sent: the text Lichess already has, when known from an earlier visit.
  set(id, { round, pgn, moves, sent }) {
    const g = this.games.get(id) || { sent };
    if (g.round === round && g.pgn === pgn) return;
    if (g.round && g.round !== round) g.sent = null;
    // A round that refused may accept the game after a change to it.
    Object.assign(g, { round, pgn, moves, stuck: null });
    this.games.set(id, g);
    if (g.sent === pgn) this.onChange(id, { state: 'sent' });
    else if (!this.timer) this.#next();
  }

  drop(id) {
    this.games.delete(id);
  }

  // The connection is back, or someone signed in again: try right away.
  wake() {
    this.failures = 0;
    for (const g of this.games.values()) if (g.stuck === 'signin') g.stuck = null;
    if (this.resting) return; // told to slow down; that still holds
    this.cancel(this.timer);
    this.timer = null;
    this.#next();
  }

  get waiting() {
    return [...this.games.values()].some((g) => g.pgn !== g.sent);
  }

  #wait(ms, resting = false) {
    this.resting = resting;
    this.timer = this.later(() => {
      this.timer = null;
      this.resting = false;
      this.#next();
    }, ms);
  }

  async #next() {
    if (this.sending || this.timer) return;
    const found = [...this.games].find(([, g]) => g.pgn !== g.sent && !g.stuck);
    if (!found) return;
    const [id, g] = found;
    const { round, pgn, moves } = g;
    this.sending = true;
    this.onChange(id, { state: 'sending' });
    try {
      const got = await this.push(round, pgn);
      this.failures = 0;
      g.sent = pgn;
      // The next game in line goes first, so one busy board can't hold up
      // the rest.
      if (this.games.get(id) === g) {
        this.games.delete(id);
        this.games.set(id, g);
      }
      const short = Number.isFinite(got?.moves) && got.moves < moves;
      this.onChange(id, short ? { state: 'short', pgn, kept: got.moves, moves } : { state: 'sent', pgn });
      this.#wait(GAP);
    } catch (err) {
      const kind = err.kind || 'offline';
      if (kind === 'signin' || kind === 'refused') {
        g.stuck = kind;
        this.#wait(GAP);
      } else if (kind === 'slow') this.#wait(SLOW, true);
      else this.#wait(WAITS[Math.min(this.failures++, WAITS.length - 1)]);
      this.onChange(id, { state: kind, message: err.message });
    } finally {
      this.sending = false;
    }
  }
}
