// Runs the recognition pipeline off the main thread so the screen stays
// smooth. Frames arrive as raw RGBA buffers; game events go back.

import { Pipeline } from '../src/core/pipeline.js';

let pipe = null;

function state() {
  const c = pipe.tracker.chess;
  const history = c.history({ verbose: true });
  const last = history[history.length - 1];
  return {
    fen: c.fen(),
    sans: history.map((m) => m.san),
    lastMove: last ? { from: last.from, to: last.to } : null,
    status: pipe.tracker.state,
    turn: c.turn(),
    legal: c.moves(),
    waiting: pipe.tracker.movesWaiting,
  };
}

function reply(events, extra = {}) {
  self.postMessage({ type: 'update', events, state: state(), ...extra });
}

// The page sends no new frame until the last one came back, so every
// frame gets an answer, also when something goes wrong with it.
function frame(m, t) {
  const start = performance.now();
  let events = [];
  let error = null;
  try {
    // A phone that was turned sends pictures of another shape. The marked
    // corners mean nothing in them.
    if (pipe && m.width === pipe.warp.width && m.height === pipe.warp.height) {
      events = pipe.processFrame({ width: m.width, height: m.height, data: new Uint8ClampedArray(m.buffer) }, t);
    }
  } catch (err) {
    error = err;
  }
  // Hand the buffer back so the main thread can reuse it.
  self.postMessage({ type: 'frame-done', ms: performance.now() - start, moving: pipe ? pipe.wasMoving : false }, [m.buffer]);
  if (events.length) reply(events);
  if (error) throw error;
}

self.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === 'init') {
      pipe = new Pipeline({ corners: m.corners, width: m.width, height: m.height, fen: m.fen || undefined, moves: m.moves });
      reply([]);
      return;
    }
    if (m.type === 'frame') {
      frame(m, m.t ?? performance.now());
      return;
    }
    if (!pipe) return;
    const t = m.t ?? performance.now();
    if (m.type === 'answer') {
      reply(pipe.tracker.answer(m.id, m.index, t));
    } else if (m.type === 'undo') {
      reply(pipe.tracker.undo(t));
    } else if (m.type === 'play') {
      reply(pipe.tracker.play(m.san, t));
    } else if (m.type === 'promotion') {
      reply(pipe.tracker.setPromotion(m.piece, t));
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err && err.message ? err.message : err) });
  }
};
