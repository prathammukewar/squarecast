// Candidate explanations for what happened on the board.
//
// We never recognize piece types. The game starts from a known position
// and every later position follows from legal moves, so the only question
// is which legal move (or, rarely, which pair of moves, or a takeback)
// turns the recorded position into what the camera sees.

import { Chess } from '../vendor/chess.js';
import { squareIndex, occupancyOf, piecesOf } from './squares.js';

// Squares a move touches, by move type.
//   quiet move or capture: from, to
//   en passant: from, to, and the square of the captured pawn
//   castling: king from, king to, rook from, rook to
//   promotion: from, to (the new piece type is invisible to us)
export function affectedSquares(move) {
  const from = squareIndex(move.from);
  const to = squareIndex(move.to);
  if (move.flags.includes('e')) {
    // The captured pawn sits beside the moving pawn: same rank as "from",
    // same file as "to".
    return [from, to, (from & ~7) | (to & 7)];
  }
  if (move.flags.includes('k') || move.flags.includes('q')) {
    const rank = from & ~7;
    const kingside = move.flags.includes('k');
    return [from, to, rank + (kingside ? 7 : 0), rank + (kingside ? 5 : 3)];
  }
  return [from, to];
}

// What we expect each square to do if a candidate is right:
export const SAME = 0; // still holds the same piece (or nothing)
export const CHANGED = 1; // went from empty/light/dark to something else
export const UNKNOWN = 2; // same color, different piece: may or may not look different

// stale marks squares that were covered when the picture was taken, whose
// pixels are from an earlier look. They may or may not have changed.
export function expectedStates(beforeOcc, beforePieces, afterOcc, afterPieces, stale = null) {
  const states = new Uint8Array(64);
  for (let sq = 0; sq < 64; sq++) {
    if (beforeOcc[sq] !== afterOcc[sq]) states[sq] = stale && stale[sq] ? UNKNOWN : CHANGED;
    else if (beforePieces[sq] !== afterPieces[sq]) states[sq] = UNKNOWN;
  }
  return states;
}

// Piece codes after a move, worked out directly from the move rather
// than by playing it in chess.js (which regenerates every legal move on
// each call and makes the two-move search slow).
export function applyMove(pieces, move) {
  const out = pieces.slice();
  const from = squareIndex(move.from);
  const to = squareIndex(move.to);
  const piece = out[from];
  out[from] = '';
  if (move.flags.includes('e')) out[(from & ~7) | (to & 7)] = '';
  if (move.flags.includes('k') || move.flags.includes('q')) {
    const rank = from & ~7;
    const kingside = move.flags.includes('k');
    out[rank + (kingside ? 7 : 0)] = '';
    out[rank + (kingside ? 5 : 3)] = piece[0] + 'R';
  }
  out[to] = move.promotion ? piece[0] + move.promotion.toUpperCase() : piece;
  return out;
}

function occupancyFromPieces(pieces) {
  const occ = new Uint8Array(64);
  for (let sq = 0; sq < 64; sq++) if (pieces[sq]) occ[sq] = pieces[sq][0] === 'w' ? 1 : 2;
  return occ;
}

function candidate(kind, moves, afterPieces, before) {
  const afterOcc = occupancyFromPieces(afterPieces);
  return {
    kind,
    moves, // verbose chess.js moves, in order
    san: moves.map((m) => m.san),
    after: afterPieces,
    afterOcc,
    states: expectedStates(before.occ, before.pieces, afterOcc, afterPieces, before.stale),
  };
}

// What stands on every square: { occ, pieces }. The tracker keeps one of
// these with each reference picture, saying what the picture shows.
export function layoutOf(chess) {
  return { occ: occupancyOf(chess), pieces: piecesOf(chess), stale: null };
}

// The same, for a picture in which the squares in `keep` still show an
// earlier look at the board, `old`.
export function layoutKeeping(chess, keep, old) {
  const now = layoutOf(chess);
  if (!keep || !old || !keep.some((x) => x)) return now;
  now.stale = new Uint8Array(64);
  for (let sq = 0; sq < 64; sq++) {
    if (!keep[sq]) continue;
    now.occ[sq] = old.occ[sq];
    now.pieces[sq] = old.pieces[sq];
    now.stale[sq] = 1;
  }
  return now;
}

// Promotions to different pieces look the same to the camera. Keep only
// the queen promotion; the user can change it afterward.
function distinctMoves(chess) {
  return chess.moves({ verbose: true }).filter((m) => !m.promotion || m.promotion === 'q');
}

// Every function below takes `seen`, the layout in the reference picture.
// It is normally the current position, but after a correction by hand the
// record can be ahead of the last picture we understood.

// Nothing more has happened: the board shows the record as it is.
export function noMove(chess, seen = layoutOf(chess)) {
  return candidate('none', [], piecesOf(chess), seen);
}

// Every legal move from the current position.
export function singleMoves(chess, seen = layoutOf(chess)) {
  const now = piecesOf(chess);
  return distinctMoves(chess).map((m) => candidate('move', [m], applyMove(now, m), seen));
}

// Every legal move followed by every legal reply. Used when both players
// moved before the board was still (blitz). About a thousand pairs.
export function movePairs(chess, seen = layoutOf(chess)) {
  const now = piecesOf(chess);
  const out = [];
  for (const m1 of distinctMoves(chess)) {
    const mid = applyMove(now, m1);
    chess.move(m1);
    for (const m2 of distinctMoves(chess)) out.push(candidate('pair', [m1, m2], applyMove(mid, m2), seen));
    chess.undo();
  }
  return out;
}

// The board went back to the position before the last move.
export function takeback(chess, seen = layoutOf(chess)) {
  const last = chess.undo();
  if (!last) return null;
  const c = candidate('takeback', [last], piecesOf(chess), seen);
  chess.move(last);
  return c;
}

// The side that just moved seems to have moved again: usually a
// correction of the last move rather than a new one.
export function replacements(chess, seen = layoutOf(chess)) {
  const last = chess.undo();
  if (!last) return [];
  const prev = piecesOf(chess);
  const out = [];
  for (const m of distinctMoves(chess)) {
    if (m.from === last.from && m.to === last.to) continue;
    out.push(candidate('replace', [m], applyMove(prev, m), seen));
  }
  chess.move(last);
  return out;
}

// All pieces back on their starting squares.
export function startAgain(seen) {
  return candidate('newgame', [], piecesOf(new Chess()), seen);
}

// A rook landing next to its king with castling still possible may be the
// first half of castling done rook first.
export function maybeCastling(chess, move) {
  if (move.piece !== 'r') return false;
  const side = { h: 'k', a: 'q' }[move.from[0]];
  if (!side || move.to !== (side === 'k' ? 'f' : 'd') + move.from[1]) return false;
  return chess.moves({ verbose: true }).some((m) => m.flags.includes(side) && m.color === move.color);
}

export function newGame(fen) {
  return fen ? new Chess(fen) : new Chess();
}
