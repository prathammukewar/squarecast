// Scores candidate explanations against what the camera saw.
//
// Two signals per square:
//   change: did the square change since the last recorded position?
//   occupancy: does it now look empty, light-occupied or dark-occupied?
// A candidate says which squares should have changed and what should be
// on them now. Its score is a log-likelihood ratio against "nothing
// happened", so it's comparable across candidates of any kind.

import { SAME, CHANGED, UNKNOWN } from './moves.js';

export const DEFAULTS = {
  changeMidpoint: 3.2, // normalized change where "changed" and "same" are equally likely
  changeSlope: 1.6,
  leastNoise: 2.5,
  changeMin: -5,
  changeMax: 7,
  occupancyWeight: 0.6,
  // A reading can be flat wrong when a tall piece leans over a square, so
  // no single one may count for more than this.
  occupancyFor: 5,
  occupancyAgainst: -3,
  seenChange: 0.5, // evidence a changed square needs to count as seen
  strayChange: 1.5, // evidence that marks an unexplained change
  changeWeight: 0.5, // of plain change and occupancy, next to what the camera should see
  lookFor: 4, // how far the predicted look of a square can make up for little change
  lookAgainst: -3,
  leftOver: 4, // changed patches (of 25) a moved piece doesn't account for
  shortlist: 80,
  clearLead: 14, // so far behind, an explanation is out even if nothing contradicts it
  doubt: -2.5, // above this, "unchanged" is only a guess
  // How much rarer than an ordinary move each kind of explanation is.
  prior: { none: 0, move: 0, pair: -2, takeback: -2, replace: -4, newgame: 0 },
};

// Turn raw per-square change into evidence. d is divided by the typical
// change of the board (most squares don't change between two still
// frames), then mapped to a log-likelihood ratio and clipped so that one
// square can't outvote the rest.
// moves: how many were played between the two pictures, as far as known.
// least: the noise to count on at the very least.
export function changeEvidence(d, occluded, params = DEFAULTS, moves = 1, least = params.leastNoise) {
  const visible = [];
  for (let sq = 0; sq < 64; sq++) if (!occluded[sq]) visible.push(d[sq]);
  visible.sort((a, b) => a - b);
  // The middle one of the unchanged squares shows the noise. After one
  // move that is nearly all of them. Against an old picture up to three
  // more have changed with every move, and those must not be taken for it.
  const same = visible.length - Math.min(3 * (moves - 1), 0.75 * visible.length);
  const typical = visible.length ? visible[Math.floor(same / 2)] : 1;
  const noise = Math.max(typical, least);
  const llr = new Float32Array(64);
  for (let sq = 0; sq < 64; sq++) {
    if (occluded[sq]) continue;
    const x = params.changeSlope * (d[sq] / noise - params.changeMidpoint);
    llr[sq] = Math.min(params.changeMax, Math.max(params.changeMin, x));
  }
  return { llr, noise };
}

// obs: { llr, occluded, occ (log-probs, 3 per square), beforeOcc, before
// (piece codes), sight }. sight, when there is one, compares the picture
// with what each candidate would look like from where the camera stands
// (see sight.js). Without it a candidate is judged square by square.
export function scoreCandidate(cand, obs, params = DEFAULTS) {
  const { llr, occluded, occ, beforeOcc } = obs;
  const moved = cand.states.some((s) => s !== SAME);
  const view = moved && obs.sight ? obs.sight.judge(obs.before, cand.after) : null;
  let score = (params.prior[cand.kind] || 0) + (view ? view.total : 0);
  let optimisticExtra = 0;
  const missing = [];
  const hidden = [];
  const stray = [];
  let faint = false; // something needed was hardly there at all
  for (let sq = 0; sq < 64; sq++) {
    const state = cand.states[sq];
    if (state === SAME) {
      if (occluded[sq] || llr[sq] <= params.strayChange) continue;
      // Changed, though nothing on it moved. Fine if a piece that did
      // move stands in front of it, as seen from the camera.
      if (view && view.touches[sq] && view.leftOver[sq] < params.leftOver) continue;
      stray.push(sq);
      continue;
    }
    if (occluded[sq]) {
      hidden.push(sq);
      if (state === CHANGED) optimisticExtra += params.changeMax;
      continue;
    }
    if (state === UNKNOWN) {
      score += Math.log(0.5 + 0.5 * Math.exp(llr[sq]));
      continue;
    }
    const after = cand.afterOcc[sq];
    const occScore = occ ? occ[sq * 3 + after] - occ[sq * 3 + beforeOcc[sq]] : 0;
    // Occupancy only adds or subtracts evidence. It never vetoes a
    // change we saw: with an angled camera, a tall piece in front can
    // make an empty square look occupied.
    // And a square that looks the same as before still holds what it
    // held, whatever the classifier now thinks of it.
    const reading = params.occupancyWeight * (llr[sq] > 0 ? occScore : Math.min(0, occScore));
    const weight = view ? params.changeWeight : 1;
    score += weight * (llr[sq] + Math.max(params.occupancyAgainst, Math.min(params.occupancyFor, reading)));
    const looks = view ? Math.max(params.lookAgainst, Math.min(params.lookFor, 0.5 * view.support[sq])) : 0;
    const seen = llr[sq] + looks;
    if (seen < params.seenChange) missing.push(sq);
    if (seen <= params.doubt) faint = true;
  }
  return {
    cand,
    score,
    optimistic: score + optimisticExtra,
    missing,
    stray,
    hidden,
    fits: missing.length === 0 && stray.length === 0 && hidden.length === 0,
    // Nothing speaks against it: whatever it needs and we didn't see is
    // covered, or too faint to call.
    possible: stray.length === 0 && !faint,
  };
}

// Squares that changed but no candidate accounts for, assuming nothing
// moved. Used to tell "nothing happened" from "something we can't explain".
export function strayChanges(obs, params = DEFAULTS) {
  const out = [];
  for (let sq = 0; sq < 64; sq++) {
    if (!obs.occluded[sq] && obs.llr[sq] > params.strayChange) out.push(sq);
  }
  return out;
}

export function rank(cands, obs, params = DEFAULTS) {
  let list = cands;
  if (obs.sight && cands.length > params.shortlist) {
    // Working out what a thousand pairs of moves would look like takes too
    // long on a phone. Only do it for the ones whose squares changed.
    const plain = { ...obs, sight: null };
    list = cands
      .map((c) => scoreCandidate(c, plain, params))
      .sort((a, b) => b.score - a.score)
      .slice(0, params.shortlist)
      .map((r) => r.cand);
  }
  return list.map((c) => scoreCandidate(c, obs, params)).sort((a, b) => b.score - a.score);
}
