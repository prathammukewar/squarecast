// Keeps the game record in step with the board.
//
// Each time the board goes still we compare it with the last picture we
// understood, and score every candidate explanation. Then one of three
// things happens:
//   commit: one candidate clearly beats the rest, so record it;
//   ask: a few candidates are close, so show them and let a person tap;
//   wait: the board is part way through something (a captured piece
//         lifted before the capturing piece lands, a king moved before
//         its rook), so do nothing yet.
// Recording a wrong move is the one thing we must never do. Asking is
// always better than guessing.
//
// An open question doesn't stop the recording. Nobody may be near the
// phone, so each possible answer is followed as a line of its own, later
// moves rule lines out, and whatever is left waits for a tap.

import { Chess } from '../vendor/chess.js';
import {
  newGame, layoutOf, layoutKeeping, noMove, singleMoves, movePairs, takeback, replacements, startAgain, maybeCastling, SAME, CHANGED,
} from './moves.js';
import { compare, brighten, median, PIXEL_KEYS } from './features.js';
import { OccupancyModel, bestClass } from './classifier.js';
import { changeEvidence, rank, scoreCandidate, DEFAULTS } from './score.js';
import { Sight, Evidence } from './sight.js';
import { occupancyOf, squareIndex, isLight, EMPTY } from './squares.js';

export const TRACKER_DEFAULTS = {
  commitMargin: 6, // log-likelihood lead needed to record a move unasked
  pairMargin: 10, // stricter lead for two moves at once
  askWindow: 6, // candidates this close to the best are offered
  maxOptions: 3,
  lineWindow: 12, // lines this far behind the best are dropped
  maxLines: 10,
  absorbAfterMs: 1000, // changes that keep every square's occupancy are accepted as adjustments
  nudgeAskAfterMs: 1000, // a move that fits apart from nudged pieces becomes a question
  castlingHoldMs: 3000, // a rook beside its king may be castling half done
  // Corners found again after a knock are right to a fraction of a pixel,
  // which still shows at the edges of the pieces. Unmoved squares then
  // change by up to about 20, moved ones by 40 and more.
  otherAimNoise: 5,
  wildNoise: 8, // usual is under 3; a knocked camera gives 4 to 5
  askAfterMs: 6000, // a board that stays part way through something becomes a question
  mismatchAfterMs: 12000, // total time the board has disagreed with the record
  unsureChange: -2, // a square this close to "changed" keeps its old picture
  ordinary: 180, // how bright a bare light square should be
  brightest: 3,
  keepPictures: 6, // earlier pictures kept, so an undo has one to go back to
  pairs: true,
};

const START = new Chess().fen();

export class Tracker {
  constructor(warp, { fen, moves, params } = {}) {
    this.warp = warp;
    this.chess = newGame(fen);
    for (const m of moves || []) this.chess.move(m);
    this.standard = !fen || fen === START;
    this.params = { ...DEFAULTS, ...TRACKER_DEFAULTS, ...params };
    this.model = new OccupancyModel();
    this.ref = null; // the last picture we understood
    this.seen = null; // what stands on the board in that picture
    this.past = []; // { ply, ref, seen } after recent moves
    this.otherAim = new WeakSet(); // pictures from before the corners last moved
    this.exposure = 1;
    this.lastSnap = null;
    this.looked = null; // the last look, while waiting for the board to make sense
    this.between = null; // the last look that made no sense
    this.state = 'calibrating';
    this.question = null;
    this.dismissed = null;
    this.waitingSince = null;
    this.unexplainedSince = null;
    this.mismatchShown = false;
    this.undone = null; // a move just undone by hand: don't record it again unasked
    this.byHand = false; // the record was changed by hand since the last picture
    this.over = false;
    this.nextAskId = 1;
  }

  get calibrated() {
    return this.ref !== null;
  }

  get pending() {
    return this.question;
  }

  // Moves seen since the question was asked, waiting on its answer.
  get movesWaiting() {
    return this.question ? this.question.steps : 0;
  }

  // The camera was knocked and the corners were found again. Pictures are
  // kept as seen from straight above, so the old ones still hold.
  moveTo(warp) {
    for (const ref of [this.ref, this.question?.ref, ...this.past.map((p) => p.ref)]) if (ref) this.otherAim.add(ref);
    this.warp = warp;
    this.sight = null;
    this.looked = null;
    this.between = null;
  }

  onMotion(t) {
    const events = [];
    this.waitingSince = null;
    this.dismissed = null;
    if (this.calibrated && !this.question) this.#setState('busy', t, events);
    return events;
  }

  onStill(snap, t, lastMotion) {
    const events = [];
    if (!this.calibrated) this.exposure = this.#exposureFor(snap);
    if (this.exposure > 1) snap = brighten(snap, this.exposure);
    this.lastSnap = snap;
    if (!this.calibrated) this.#calibrate(snap, t, events);
    else if (this.question) this.#follow(snap, t, lastMotion, events);
    else this.#decide(snap, t, lastMotion, events);
    return events;
  }

  // In a dim room every difference shrinks with the light, and so does a
  // move. Bring the picture up to ordinary brightness, so that "a big
  // change" means the same thing everywhere.
  #exposureFor(snap) {
    const { ordinary, brightest } = this.params;
    const bare = [];
    const occ = occupancyOf(this.chess);
    for (let sq = 0; sq < 64; sq++) if (occ[sq] === EMPTY && isLight(sq)) bare.push(snap.stats.Y[sq]);
    return bare.length ? Math.min(brightest, Math.max(1, ordinary / Math.max(1, median(bare)))) : 1;
  }

  #calibrate(snap, t, events) {
    this.seen = layoutOf(this.chess);
    const check = this.model.calibrate(snap, this.seen.occ);
    this.#accept(snap, null);
    events.push({ type: 'calibrated', t, mismatched: check.mismatched, swapped: check.swapped });
    this.#setState('watching', t, events);
  }

  // Evidence for what changed since picture `ref`, which showed `seen`.
  #observe(snap, ref = this.ref, seen = this.seen, moves = 1, leaners = null) {
    const older = this.past.map((p) => p.ref).filter((r) => r !== ref);
    const cmp = compare(this.warp, snap, ref, { leaners, older });
    const { llr, noise } = changeEvidence(cmp.d, cmp.occluded, this.params, moves, this.otherAim.has(ref) ? this.params.otherAimNoise : undefined);
    const trusted = new Uint8Array(64);
    for (let sq = 0; sq < 64; sq++) trusted[sq] = !cmp.occluded[sq] && llr[sq] < 0 ? 1 : 0;
    const occ = this.model.classify(snap, seen.occ, trusted);
    const obs = { llr, noise, occluded: cmp.occluded, reach: cmp.reach, occ, d: cmp.d };
    return this.#judgedFrom(obs, { ref, seen, snap, gains: cmp.gains });
  }

  // What the camera should see takes a few milliseconds to set up, and
  // most looks at the board find nothing changed, so only do it if asked.
  // The top of a tall piece can reach past the board edge like an arm does.
  // Once there are moves to choose from, only the pieces they move can have
  // done that. Returns a new observation if that leaves an arm, or null.
  #armOver(scored, obs, moves = 1) {
    const leaners = new Set();
    for (const { cand } of scored) cand.states.forEach((s, sq) => s !== SAME && leaners.add(sq));
    const { snap, ref, seen } = obs.picture;
    const again = this.#observe(snap, ref, seen, moves, leaners);
    return again.occluded.some((x, sq) => x && !obs.occluded[sq]) ? again : null;
  }

  #judgedFrom(obs, picture) {
    const { ref, seen, snap, gains } = picture;
    this.sight ??= new Sight(this.warp);
    const { sight } = this;
    let evidence = null;
    return {
      ...obs,
      picture,
      beforeOcc: seen.occ,
      before: seen.pieces,
      get sight() {
        evidence ??= new Evidence(sight, ref, seen, snap, gains, obs.occluded);
        return evidence;
      },
    };
  }

  // This picture shows the record: compare against it from now on. Squares
  // that are covered keep their old pixels, and so do squares that nearly
  // count as changed, so a faint move isn't quietly absorbed.
  #accept(snap, obs) {
    this.looked = null;
    const old = this.seen;
    let keep = null;
    if (obs) {
      keep = new Uint8Array(64);
      for (let sq = 0; sq < 64; sq++) keep[sq] = obs.occluded[sq] || (obs.unsure && obs.unsure[sq]) ? 1 : 0;
    }
    this.ref = mergeSnapshot(this.warp, snap, this.ref, keep, obs?.reach);
    this.seen = layoutKeeping(this.chess, keep, old);
    this.#remember();
    this.waitingSince = null;
    this.unexplainedSince = null;
    this.mismatchShown = false;
    this.byHand = false;
  }

  #remember() {
    const ply = this.chess.history().length;
    this.past = this.past.filter((p) => p.ply < ply);
    this.past.push({ ply, ref: this.ref, seen: this.seen });
    if (this.past.length > this.params.keepPictures) this.past.shift();
  }

  // Candidate lists depend only on the position and on what the picture
  // showed, so keep them while we wait.
  #candidates(kind) {
    const key = this.chess.fen() + ' ' + this.chess.history().length;
    if (!this.cache || this.cache.key !== key || this.cache.seen !== this.seen) this.cache = { key, seen: this.seen };
    const c = this.cache;
    const { chess, seen } = this;
    if (kind === 'none') c.none ??= noMove(chess, seen);
    if (kind === 'singles') c.singles ??= singleMoves(chess, seen);
    if (kind === 'extras') c.extras ??= [takeback(chess, seen), ...replacements(chess, seen)].filter(Boolean);
    if (kind === 'pairs') c.pairs ??= movePairs(chess, seen);
    return c[kind];
  }

  // The best explanation of a picture from the record, if there is one:
  // { commit } when it is clear, { ask, reason } when it is close.
  #explain(obs, nothing) {
    const p = this.params;
    const singles = rank(this.#candidates('singles'), obs, p);
    const extras = rank(this.#candidates('extras'), obs, p);
    const best = singles[0];
    const lead = (winner, pools) => {
      let top = Math.max(nothing.score, nothing.optimistic);
      for (const pool of pools) for (const r of pool) if (r !== winner) top = Math.max(top, r.score, r.optimistic);
      return winner.score - top;
    };
    const found = { singles, extras };
    // Other explanations nothing speaks against. While one exists, a clear
    // lead isn't enough. Faint squares can also hide a whole extra move,
    // so then the pairs are looked at too.
    const others = (winner, pools) => pools.flat().filter((r) => r !== winner && r.possible && r.score > winner.score - p.clearLead && !sameEnd(r.cand, winner.cand));
    const faint = (winner) => {
      for (let sq = 0; sq < 64; sq++) {
        if (obs.llr[sq] > p.doubt && obs.llr[sq] <= p.strayChange && !obs.occluded[sq] && winner.cand.states[sq] === SAME) return true;
      }
      return false;
    };
    if (best && best.fits) {
      if (uci(best.cand.moves[0]) === this.undone) return { ...found, ask: singles.slice(0, p.maxOptions), reason: 'close' };
      const pools = [singles, extras];
      if (p.pairs && faint(best)) pools.push(rank(this.#candidates('pairs'), obs, p));
      const doubts = others(best, pools);
      if (!doubts.length && witnessed(best) && lead(best, pools) >= p.commitMargin) return { ...found, commit: best };
      if (doubts.length) return { ...found, ask: [best, ...doubts.sort((a, b) => b.score - a.score)], reason: 'close' };
      return { ...found, ask: pickOptions(pools.flat(), best, p), reason: 'close' };
    }
    if (extras[0] && extras[0].fits) {
      const options = [extras[0], ...singles.filter((s) => s.fits)].slice(0, p.maxOptions);
      return { ...found, ask: options, reason: extras[0].cand.kind };
    }
    if (p.pairs) {
      const pairs = rank(this.#candidates('pairs'), obs, p);
      const bp = pairs[0];
      if (bp && bp.fits && !this.#outOfOrder(bp)) {
        const doubts = others(bp, [pairs, singles, extras]);
        if (!doubts.length && uci(bp.cand.moves[0]) !== this.undone && witnessed(bp) && lead(bp, [pairs, singles, extras]) >= p.pairMargin) return { ...found, commit: bp };
        if (doubts.length) return { ...found, ask: [bp, ...doubts.sort((a, b) => b.score - a.score)], reason: 'close' };
        return { ...found, ask: pickOptions([...pairs, ...singles], bp, p), reason: 'close' };
      }
    }
    return found;
  }

  // No square plainly changed, but some nearly did. Before calling that
  // nothing, see if a legal move predicts just those faint changes: a
  // light piece on a light square in a dim room is easy to miss.
  #faintMove(obs) {
    const p = this.params;
    if (!obs.llr.some((x, sq) => x > p.unsureChange && !obs.occluded[sq])) return false;
    const best = rank(this.#candidates('singles'), obs, p)[0];
    return Boolean(best && best.fits && witnessed(best) && best.score >= p.commitMargin);
  }

  // While we wait for a board to make sense we look about once a second,
  // and mostly see the same thing again. Then the last answer still holds.
  #sameView(snap, last) {
    if (!last || last.ref !== this.ref || last.seen !== this.seen || last.fen !== this.chess.fen()) return false;
    const { llr, occluded } = this.#observe(snap, last.snap, this.seen);
    for (let sq = 0; sq < 64; sq++) {
      if (llr[sq] > this.params.unsureChange || (occluded[sq] && !this.warp.cutOff[sq])) return false;
    }
    return true;
  }

  // Two moves explain the board, but an earlier look already showed the
  // second one while the first had not been played. Then something we
  // couldn't see came before (a pawn step behind a king, say), and the
  // pair is wrong however well it fits.
  #outOfOrder(pair) {
    const b = this.between;
    if (!b || b.ref !== this.ref || b.seen !== this.seen) return false;
    const [first, second] = pair.cand.moves.map((m) => [squareIndex(m.from), squareIndex(m.to)]);
    const p = this.params;
    return first.every((sq) => !b.obs.occluded[sq] && b.obs.llr[sq] < p.doubt) &&
      second.some((sq) => !first.includes(sq) && b.obs.llr[sq] > p.strayChange);
  }

  #decide(snap, t, lastMotion, events) {
    const p = this.params;
    if (!this.#sameView(snap, this.looked)) {
      this.looked = { snap, ref: this.ref, seen: this.seen, fen: this.chess.fen(), obs: this.#observe(snap), found: null };
    }
    const look = this.looked;
    const { obs } = look;
    snap = look.snap;
    if (this.#mostlyCovered(obs)) {
      this.#covered(snap, obs, t, events);
      return;
    }
    const nothing = scoreCandidate(this.#candidates('none'), obs, p);
    // When the whole picture is different, small changes drown in it. Then
    // "nothing moved" takes more: every square has to look the part.
    const drowned = obs.noise > p.wildNoise && this.#disagreements(snap, occupancyOf(this.chess)).length > 0;
    if (nothing.fits && !drowned && !this.#faintMove(obs)) {
      // Nothing moved. Follow slow lighting changes on the squares that
      // are plainly the same.
      obs.unsure = obs.llr.map((x, sq) => (nothing.cand.states[sq] === SAME && x > p.unsureChange ? 1 : 0));
      this.#accept(snap, obs);
      this.undone = null;
      this.#setState('watching', t, events);
      return;
    }
    if (this.waitingSince === null) this.waitingSince = t;
    if (this.unexplainedSince === null) this.unexplainedSince = t;
    const waited = t - this.waitingSince;

    if (this.#newGame(snap, obs, t, events)) return;
    if (this.over) {
      // The game has ended; hands clearing the board mean nothing now.
      const back = rank([takeback(this.chess, this.seen)].filter(Boolean), obs, p)[0];
      if (back && back.fits) this.#ask('takeback', [back], snap, obs, t, events);
      return;
    }

    // Look again, now that we know which pieces may have moved.
    const arm = (scored) => {
      if (look.checked) return false;
      look.checked = true;
      const again = this.#armOver(scored, obs);
      if (!again) return false;
      look.obs = again;
      look.found = null;
      this.#decide(snap, t, lastMotion, events);
      return true;
    };

    const found = (look.found ??= this.#explain(obs, nothing));
    if ((found.commit || found.ask) && arm(found.commit ? [found.commit] : found.ask)) return;
    if (found.commit) {
      const { moves } = found.commit.cand;
      if (waited < p.castlingHoldMs && moves.length === 1 && maybeCastling(this.chess, moves[0])) {
        this.#setState('waiting', t, events);
        return;
      }
      this.#commit(found.commit, snap, obs, t, lastMotion, events);
      return;
    }
    if (found.ask && this.#ask(found.reason, found.ask, snap, obs, t, events)) return;

    // Part way through something. Wait, but not forever.
    this.between = look;
    const { singles, extras } = found;
    const best = singles[0];
    this.#setState('waiting', t, events);

    // A piece nudged or straightened in place: every changed square still
    // looks like what the record says is there, and no legal move is a
    // better account of it.
    const plausible = best && best.score >= p.commitMargin;
    const looksLike = (squares, occ) => squares.every((sq) => bestClass(obs.occ, sq) === occ[sq]);
    if (!plausible && !nothing.missing.length && looksLike(nothing.stray, nothing.cand.afterOcc) && waited >= p.absorbAfterMs) {
      this.#accept(snap, obs);
      this.#setState('watching', t, events);
      return;
    }
    // After a correction by hand the old picture may be no use (the camera
    // was bumped, say). Then it is enough that all 64 squares look right.
    if (this.byHand) {
      const off = this.#disagreements(snap, occupancyOf(this.chess));
      if (!off.length) {
        this.#accept(snap, null);
        this.#setState('watching', t, events);
        return;
      }
      if (waited >= p.absorbAfterMs) this.#mismatch(off, t, events);
      return;
    }
    // A move that explains everything except squares whose pieces only
    // look nudged. Probably right, but ask rather than assume.
    const nudged = best && !best.missing.length && !best.hidden.length && best.stray.length > 0 &&
      looksLike(best.stray, best.cand.afterOcc);
    if (nudged && waited >= p.nudgeAskAfterMs) {
      if (arm([best])) return;
      best.nudged = true;
      if (this.#ask('close', pickOptions([...singles, ...extras], best, p), snap, obs, t, events)) return;
    }
    if (waited >= p.askAfterMs) {
      const near = singles.filter((s) => s.missing.length <= 2 && s.stray.length <= 1 && s.score > 0);
      if (near.length && arm(near)) return;
      if (near.length && this.#ask('partial', near, snap, obs, t, events)) return;
    }
    if (t - this.unexplainedSince >= p.mismatchAfterMs) this.#mismatch(nothing.stray, t, events);
  }

  #mismatch(squares, t, events, covered = false) {
    if (this.mismatchShown) return;
    this.mismatchShown = true;
    events.push({ type: 'mismatch', t, squares, covered });
  }

  #mostlyCovered({ occluded }) {
    let open = 0;
    let hidden = 0;
    for (let sq = 0; sq < 64; sq++) {
      if (this.warp.cutOff[sq]) continue;
      if (occluded[sq]) hidden++;
      else open++;
    }
    return hidden > open;
  }

  // Something seems to lie over most of the board. Nothing can be read
  // then, not even that nothing moved. Someone may be leaning over it, or
  // the camera was moved and the corners weren't found again. If every
  // square shows what the record says after all, start afresh from this
  // picture; if it goes on, say so.
  #covered(snap, obs, t, events) {
    if (this.over) return; // hands clearing the board
    const occ = occupancyOf(this.chess);
    const ll = this.model.classify(snap, occ);
    if (this.byHand ? !this.#disagreements(snap, occ).length : occ.every((c, sq) => bestClass(ll, sq) === c)) {
      this.#accept(snap, null);
      this.#setState('watching', t, events);
      return;
    }
    if (this.waitingSince === null) this.waitingSince = t;
    if (this.unexplainedSince === null) this.unexplainedSince = t;
    this.#setState('waiting', t, events);
    if (t - this.unexplainedSince >= this.params.mismatchAfterMs) {
      const squares = [];
      for (let sq = 0; sq < 64; sq++) if (obs.occluded[sq] && !this.warp.cutOff[sq]) squares.push(sq);
      this.#mismatch(squares, t, events, true);
    }
  }

  // Squares that clearly don't show what `occ` says.
  #disagreements(snap, occ) {
    const ll = this.model.classify(snap, occ);
    const off = [];
    for (let sq = 0; sq < 64; sq++) if (bestClass(ll, sq) !== occ[sq] && ll[sq * 3 + occ[sq]] < -2) off.push(sq);
    return off;
  }

  // The pieces are back on their starting squares: the next game begins.
  #newGame(snap, obs, t, events) {
    if (!this.standard || this.chess.history().length < 4) return false;
    const again = scoreCandidate(startAgain(this.seen), obs, this.params);
    if (!again.fits) return false;
    const next = newGame();
    if (this.#disagreements(snap, occupancyOf(next)).length) return false;
    this.question = null;
    this.chess = next;
    this.over = false;
    this.undone = null;
    this.past = [];
    this.#accept(snap, null);
    events.push({ type: 'newgame', t });
    this.#setState('watching', t, events);
    return true;
  }

  #commit(scored, snap, obs, t, lastMotion, events, how = 'auto') {
    for (const m of scored.cand.moves) this.chess.move(plain(m));
    this.#recorded(snap, obs, scored.cand.states);
    events.push({
      type: 'commit',
      t,
      how,
      kind: scored.cand.kind,
      san: scored.cand.san,
      uci: scored.cand.moves.map(uci),
      latency: lastMotion == null ? null : t - lastMotion,
    });
    this.#afterMoves(scored.cand.moves, t, events);
  }

  #afterMoves(moves, t, events) {
    const last = moves[moves.length - 1];
    if (last && last.promotion) events.push({ type: 'promotion', t, san: last.san });
    this.#checkGameOver(t, events);
    this.#setState('watching', t, events);
  }

  #recorded(snap, obs, states) {
    const trusted = new Uint8Array(64);
    for (let sq = 0; sq < 64; sq++) {
      if (obs.occluded[sq]) continue;
      const s = states ? states[sq] : SAME;
      trusted[sq] = (s === SAME && obs.llr[sq] < 0) || s === CHANGED ? 1 : 0;
    }
    this.undone = null;
    this.#accept(snap, { occluded: obs.occluded, reach: obs.reach });
    this.model.refresh(snap, this.seen.occ, trusted);
  }

  // Open a question. Returns false when there was nothing new to ask.
  #ask(reason, scored, snap, obs, t, events) {
    const p = this.params;
    if (!scored.length) return false;
    const top = scored[0].score;
    const worth = scored.filter((s) => s.score >= top - p.lineWindow || s.fits || s.possible);
    const kept = worth.slice(0, p.maxLines);
    const shown = kept.slice(0, p.maxOptions);
    // Same question regardless of the order the options came out in, or
    // of what made us ask.
    const sig = shown.map((o) => o.cand.kind + ' ' + o.cand.san.join(' ')).sort().join('|');
    if (this.dismissed === sig) return false;
    const picture = { ref: mergeSnapshot(this.warp, snap, this.ref, obs.occluded, obs.reach), keep: obs.occluded };
    this.question = {
      id: this.nextAskId++,
      reason,
      sig,
      lines: kept.map((s, i) => this.#lineFrom(s, i, obs.occluded)),
      first: picture.ref, // the board when the question came up
      ref: picture.ref, // the board after the last move we followed
      steps: 0,
      // Only settle without a tap if the lines are every explanation there
      // is. If evidence was missing, the truth may not be among them.
      firm: reason !== 'partial' && worth.length <= p.maxLines && kept.every((s) => s.fits || s.nudged || s.possible),
      stuckSince: null,
      near: [], // moves that nearly explain what we are stuck on
      before: null, // lines and picture before the last doubtful step
    };
    this.question.starts = this.question.lines;
    events.push({
      type: 'ask',
      t,
      id: this.question.id,
      reason,
      options: shown.map((o) => ({ kind: o.cand.kind, san: o.cand.san, uci: o.cand.moves.map(uci) })),
    });
    this.#setState('asking', t, events);
    return true;
  }

  // Part of the way into a line there was a doubt: a move that could not
  // be seen in full, or two that fit. The moves before it are recorded;
  // this asks about it, and keeps what was seen after it.
  #askNext(q, lines, at, t, events) {
    const forks = lines.map((l) => l.forks.find((f) => f.at === at));
    const moves = [...new Map(lines.map((l) => [uci(l.moves[at]), l.moves[at]])).values()].slice(0, this.params.maxOptions);
    const choiceOf = (l) => moves.findIndex((m) => uci(m) === uci(l.moves[at]));
    const kept = lines.filter((l) => choiceOf(l) >= 0);
    const doubt = forks.some((f) => f.doubt);
    this.question = {
      id: this.nextAskId++,
      reason: doubt ? 'partial' : 'close',
      sig: `next:${moves.map(uci).sort().join('|')}`,
      lines: kept.map((l) => ({
        ...l,
        choice: choiceOf(l),
        back: 0,
        moves: l.moves.slice(at),
        forks: l.forks.filter((f) => f.at > at).map((f) => ({ ...f, at: f.at - at })),
      })),
      starts: moves.map((m, choice) => {
        const { then } = forks[lines.findIndex((l) => uci(l.moves[at]) === uci(m))];
        return { choice, back: 0, moves: [m], fen: then.fen, seen: then.seen, score: 0, forks: [] };
      }),
      first: forks[0].pictures.after,
      ref: q.ref,
      steps: lines[0].moves.length - at - 1,
      firm: false,
      stuckSince: null,
      near: [],
      before: null,
    };
    const { id, reason, steps } = this.question;
    events.push({ type: 'ask', t, id, reason, later: true, options: moves.map((m) => ({ kind: 'move', san: [m.san], uci: [uci(m)] })) });
    if (steps) events.push({ type: 'followed', t, id, steps });
    this.#setState('asking', t, events);
  }

  // One possible continuation of the record: take back `back` plies, then
  // play `moves`. `choice` is the answer it came from.
  #lineFrom(scored, choice, covered) {
    const c = new Chess(this.chess.fen());
    const { kind, moves } = scored.cand;
    const back = kind === 'takeback' || kind === 'replace' ? 1 : 0;
    if (back) {
      const last = this.chess.undo();
      c.load(this.chess.fen());
      this.chess.move(plain(last));
    }
    const played = kind === 'takeback' ? [] : moves;
    for (const m of played) c.move(plain(m));
    return { choice, back, moves: played, fen: c.fen(), seen: layoutKeeping(c, covered, this.seen), score: scored.score, forks: [] };
  }

  // A question is open and the board went still again.
  #follow(snap, t, lastMotion, events) {
    const p = this.params;
    const q = this.question;
    if (q.stuckSince !== null && this.#sameView(snap, q.looked)) {
      const stuck = t - q.stuckSince;
      if (stuck >= p.askAfterMs && q.near.length) this.#extend(q.near, true, t, events);
      else if (stuck >= p.mismatchAfterMs) this.#mismatch(q.stray, t, events);
      return;
    }
    q.looked = { snap, ref: this.ref, seen: this.seen, fen: this.chess.fen() };

    // First look again from the last picture we were sure of. An arm may
    // have left, or a second move made the first one plain.
    const base = this.#observe(snap, this.ref, this.seen, 1 + q.steps);
    const nothing = scoreCandidate(this.#candidates('none'), base, p);
    // Once moves were seen, "nothing happened" means they were all taken
    // back, and then every square has to look the part.
    const undone = !q.steps || !this.#disagreements(snap, occupancyOf(this.chess)).length;
    if (nothing.fits && undone && !this.#faintMove(base)) {
      this.#close(t, events);
      this.#accept(snap, base);
      this.#setState('watching', t, events);
      return;
    }
    if (this.#newGame(snap, base, t, events)) return;

    let obs = this.#observe(snap, q.ref, q.lines[0].seen);
    let still = scoreCandidate(noMove(new Chess(q.lines[0].fen), q.lines[0].seen), obs, p);

    // An explanation from the old picture has to be long enough to cover
    // every change we watched since. Only a question about something half
    // finished may turn out to be the start of a single move.
    const watched = q.steps || q.reason !== 'partial' ? 1 + q.steps + (still.fits ? 0 : 1) : 1;
    if (watched <= 2) {
      const again = this.#explain(base, nothing).commit;
      if (again && again.cand.moves.length >= watched && !(again.cand.moves.length === 1 && maybeCastling(this.chess, again.cand.moves[0])) && !this.#armOver([again], base, 1 + q.steps)) {
        this.#close(t, events);
        this.#commit(again, snap, base, t, lastMotion, events);
        return;
      }
    }

    // Then follow every line one move further. After a doubtful step, first
    // see whether one plain move explains it all without the doubt.
    if (still.fits) {
      q.stuckSince = null;
      return;
    }
    if (q.before) {
      const { lines, ref, steps } = q.before;
      const old = this.#observe(snap, ref, lines[0].seen);
      const { next } = this.#continue(lines, old, t);
      if (next.some((l) => l.fits)) {
        Object.assign(q, { lines, ref, steps });
        q.view = { snap, occluded: old.occluded, reach: old.reach };
        this.#extend(next, false, t, events);
        return;
      }
    }
    let step = this.#continue(q.lines, obs, t);
    const arm = step.good.length ? this.#armOver(step.good, obs) : null;
    if (arm) {
      obs = arm;
      still = scoreCandidate(noMove(new Chess(q.lines[0].fen), q.lines[0].seen), obs, p);
      if (still.fits) {
        q.stuckSince = null;
        return;
      }
      step = this.#continue(q.lines, obs, t);
    }
    const { next, near, wait } = step;
    if (wait) return;
    q.view = { snap, occluded: obs.occluded, reach: obs.reach };
    if (!next.some((l) => l.fits)) {
      q.stuckSince ??= t;
      q.stray = still.stray;
      q.near = near;
      if (t - q.stuckSince >= p.mismatchAfterMs && !near.length) this.#mismatch(still.stray, t, events);
      return;
    }
    this.#extend(next, false, t, events);
  }

  // Every way to play one more move on these lines. next: moves that agree
  // with the picture; near: moves with something about them we can't see.
  #continue(lines, obs, t) {
    const p = this.params;
    const next = [];
    const near = [];
    const all = [];
    for (const line of lines) {
      const c = new Chess(line.fen);
      const found = rank(singleMoves(c, line.seen), this.#judgedFrom(obs, { ...obs.picture, seen: line.seen }), p);
      for (const s of found) {
        const good = s.fits || s.possible;
        if (good) all.push(s);
        if (!good && !(s.missing.length <= 2 && s.stray.length <= 1 && s.score > 0)) continue;
        const m = s.cand.moves[0];
        if (good && maybeCastling(c, m) && (this.waitingSince === null || t - this.waitingSince < p.castlingHoldMs)) {
          if (this.waitingSince === null) this.waitingSince = t;
          return { next, near, good: all, wait: true };
        }
        c.move(plain(m));
        const fen = c.fen();
        const seen = layoutKeeping(c, obs.occluded, line.seen);
        (good ? next : near).push({ ...line, from: line, moves: [...line.moves, m], fen, seen, score: line.score + s.score, fits: s.fits });
        c.undo();
      }
    }
    return { next, near, good: all, wait: false };
  }

  // Take the lines one step further.
  #extend(next, doubt, t, events) {
    const p = this.params;
    const q = this.question;
    const { snap, occluded, reach } = q.view;
    next.sort((a, b) => b.score - a.score);
    const old = { lines: q.lines, ref: q.ref, steps: q.steps };
    const kept = next.filter((l) => l.score >= next[0].score - p.lineWindow).slice(0, p.maxLines);
    // Dropping a line for its score is a guess; dropping it because the
    // move was impossible is not.
    if (kept.length < next.length && new Set(kept.map((l) => l.choice)).size < new Set(next.map((l) => l.choice)).size) q.firm = false;
    if (doubt) q.firm = false;
    q.ref = mergeSnapshot(this.warp, snap, q.ref, occluded, reach);
    // Remember the board on both sides of a place that may need asking.
    const pictures = { before: old.ref, after: q.ref };
    q.lines = kept.map(({ from, ...l }) => {
      const split = kept.filter((k) => k.from === from).length > 1;
      if (!doubt && !split) return l;
      const fork = { at: from.moves.length, doubt, seen: from.seen, pictures, then: { fen: l.fen, seen: l.seen } };
      return { ...l, forks: [...l.forks, fork] };
    });
    q.before = doubt ? old : null;
    q.near = [];
    q.steps += 1;
    q.stuckSince = null;
    events.push({ type: 'followed', t, id: q.id, steps: q.steps });
    if (q.firm && q.lines.length === 1) this.#settle(q.lines[0], q.ref, 'later', t, events, q.lines[0].seen);
  }

  // Write a line into the record.
  #settle(line, picture, how, t, events, seen = null) {
    this.#close(t, events);
    if (line.back) {
      const m = this.chess.undo();
      events.push({ type: 'undo', t, how, san: m && m.san });
    }
    for (const m of line.moves) this.chess.move(plain(m));
    this.undone = null;
    this.#accept(picture, null);
    if (seen) {
      this.seen = seen;
      this.past.pop();
      this.#remember();
    }
    if (line.moves.length) {
      const kind = line.back ? 'replace' : line.moves.length > 1 ? 'pair' : 'move';
      events.push({ type: 'commit', t, how, kind, san: line.moves.map((m) => m.san), uci: line.moves.map(uci), latency: null });
    }
    this.#afterMoves(line.moves, t, events);
  }

  #close(t, events) {
    if (!this.question) return;
    events.push({ type: 'ask-closed', t, id: this.question.id });
    this.question = null;
  }

  // The user picked option `index` of question `id`, or none (null).
  answer(id, index, t) {
    const events = [];
    const q = this.question;
    if (!q || q.id !== id) return events;
    if (index === null || index === undefined) {
      this.dismissed = q.sig;
      this.looked = null;
      this.question = null;
      this.#setState('waiting', t, events);
      return events;
    }
    const lines = q.lines.filter((l) => l.choice === index);
    const line = lines.length ? lines[0] : q.starts[index];
    // Lines can share the answer and still differ later on, or hold a move
    // that was not seen in full. Record up to there and ask about the rest.
    let sure = line.moves.length;
    for (const l of lines) {
      let k = 0;
      while (k < sure && l.moves[k] && uci(l.moves[k]) === uci(line.moves[k])) k++;
      sure = Math.min(k, ...l.forks.filter((f) => f.doubt).map((f) => f.at));
    }
    if (sure === line.moves.length) {
      this.#settle(line, lines.length ? q.ref : q.first, 'tap', t, events, line.seen);
      return events;
    }
    const fork = line.forks.find((f) => f.at === sure);
    if (!fork || lines.some((l) => !l.forks.some((f) => f.at === sure))) {
      this.#settle(q.starts[index], q.first, 'tap', t, events, q.starts[index].seen);
      return events;
    }
    this.#settle({ ...line, moves: line.moves.slice(0, sure) }, fork.pictures.before, 'tap', t, events, fork.seen);
    if (!this.over) this.#askNext(q, lines, sure, t, events);
    return events;
  }

  // Manual corrections from the "fix move" picker.
  undo(t) {
    const events = [];
    this.#close(t, events);
    const m = this.chess.undo();
    if (!m) return events;
    // Go back to a picture from before that move. The board may show a
    // different move there, and the next look will find it.
    const ply = this.chess.history().length;
    while (this.past.length > 1 && this.past[this.past.length - 1].ply > ply) this.past.pop();
    const p = this.past[this.past.length - 1];
    if (p && p.ply <= ply) {
      this.ref = p.ref;
      this.seen = p.seen;
    }
    this.undone = uci(m);
    this.over = false;
    this.#handChanged();
    events.push({ type: 'undo', t, how: 'manual', san: m.san });
    return events;
  }

  play(san, t) {
    const events = [];
    this.#close(t, events);
    const m = this.chess.move(san);
    this.undone = null;
    this.#handChanged();
    events.push({ type: 'commit', t, how: 'manual', kind: 'move', san: [m.san], uci: [uci(m)], latency: null });
    this.#checkGameOver(t, events);
    return events;
  }

  #handChanged() {
    this.looked = null;
    this.byHand = true;
    this.waitingSince = null;
    this.unexplainedSince = null;
    this.mismatchShown = false;
  }

  // Change the piece of the last move's promotion (the camera can't tell).
  setPromotion(piece, t) {
    const last = this.chess.undo();
    if (!last || !last.promotion) {
      if (last) this.chess.move(plain(last));
      return [];
    }
    const m = this.chess.move({ from: last.from, to: last.to, promotion: piece });
    this.seen = layoutOf(this.chess);
    const events = [{ type: 'promotion-changed', t, san: m.san }];
    // The new piece may give mate where the queen didn't, or the reverse.
    this.#checkGameOver(t, events);
    return events;
  }

  #checkGameOver(t, events) {
    const c = this.chess;
    let end = null;
    if (c.isCheckmate()) end = { result: c.turn() === 'w' ? '0-1' : '1-0', reason: 'checkmate' };
    else if (c.isStalemate()) end = { result: '1/2-1/2', reason: 'stalemate' };
    else if (c.isInsufficientMaterial()) end = { result: '1/2-1/2', reason: 'insufficient material' };
    this.over = Boolean(end);
    if (end) events.push({ type: 'gameover', t, ...end });
  }

  #setState(state, t, events) {
    if (this.state === state) return;
    this.state = state;
    events.push({ type: 'status', t, state });
  }
}

const uci = (m) => m.from + m.to + (m.promotion || '');

// Did the squares of the move itself visibly change? After a correction by
// hand the record can be ahead of the picture, and a move that puts a
// piece back where the picture had it would "fit" without being seen.
function witnessed(scored) {
  const { moves, states } = scored.cand;
  return moves.every((m) => {
    const from = states[squareIndex(m.from)] !== SAME;
    const to = states[squareIndex(m.to)] !== SAME;
    return moves.length === 1 ? from && to : from || to;
  });
}

// Two explanations that leave the board looking the same.
const sameEnd = (a, b) => a.states.every((s, sq) => s === b.states[sq] && a.afterOcc[sq] === b.afterOcc[sq]) &&
  a.kind === b.kind && a.san.join() === b.san.join();
const plain = (m) => ({ from: m.from, to: m.to, promotion: m.promotion });

function pickOptions(pool, best, p) {
  const out = [best];
  for (const s of [...pool].sort((a, b) => b.score - a.score)) {
    if (out.length >= p.maxOptions) break;
    if (s === best || s.score < best.score - p.askWindow) continue;
    if (s.fits || s.missing.length <= 1) out.push(s);
  }
  return out;
}

// A new reference picture, keeping the old pixels for squares that are
// covered right now (so an arm resting on the board doesn't get baked in).
export function mergeSnapshot(warp, snap, ref, occluded, reach = null) {
  if (!ref || !occluded || !occluded.some((x) => x)) return snap;
  const out = { ...snap, stats: Object.fromEntries(Object.entries(snap.stats).map(([k, v]) => [k, v.slice()])) };
  for (const key of PIXEL_KEYS) out[key] = snap[key].slice();
  for (let k = 0; k < out.E.length; k++) {
    const sq = warp.squareOf[k];
    if (sq >= 0 ? occluded[sq] : reach && reach[k]) for (const key of PIXEL_KEYS) out[key][k] = ref[key][k];
  }
  for (let sq = 0; sq < 64; sq++) {
    if (!occluded[sq]) continue;
    for (const key of Object.keys(out.stats)) out.stats[key][sq] = ref.stats[key][sq];
  }
  return out;
}
