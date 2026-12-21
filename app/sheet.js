// A game drawn the way a tournament scoresheet looks: the players and the
// event in boxes on top, numbered moves in two columns below, and the
// position reached. Used on the home screen, at the end of a game and in
// the library. The live screen uses the same rows (see moveRows).

import { Chess } from '../src/vendor/chess.js';
import { MiniBoard } from './board.js';

const make = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

// Rows "number, White, Black" for moves from..to (counted in full moves).
// open: draw a question mark where the next move belongs. pad: fill up with
// empty rows to this many.
export function moveRows(list, sans, { from = 0, to = Infinity, open = false, pad = 0 } = {}) {
  const cells = open ? [...sans, '?'] : sans;
  const rows = [];
  for (let n = from; n < Math.max(from + pad, Math.min(to, Math.ceil(cells.length / 2))); n++) {
    const li = make('li');
    li.appendChild(make('span', 'no', n + 1));
    for (const i of [2 * n, 2 * n + 1]) {
      const cell = make('span', 'mv', cells[i] || '');
      if (open && i === sans.length) cell.classList.add('open');
      else if (i === sans.length - 1) cell.classList.add('last');
      li.appendChild(cell);
    }
    rows.push(li);
  }
  list.replaceChildren(...rows);
}

function box(label, value, cls = '') {
  const d = make('div', `box ${cls}`);
  d.append(make('span', 'box-label', label), make('span', 'box-value', value || ''));
  return d;
}

// recent: show only the last so many full moves.
export function drawSheet(into, game, { recent = Infinity } = {}) {
  const h = game.headers || {};
  const sans = game.sans || [];
  const chess = new Chess();
  let last = null;
  for (const san of sans) last = chess.move(san);

  const head = make('div', 'paper-head');
  const diagram = make('div', 'paper-board');
  new MiniBoard(diagram).render(chess.board(), last);
  const boxes = make('div', 'boxes');
  const rated = (name, elo) => (elo ? `${name || ''} ${elo}`.trim() : name);
  boxes.append(
    box('White', rated(h.White, h.WhiteElo), 'wide'),
    box('Black', rated(h.Black, h.BlackElo), 'wide'),
    box('Event', h.Event, 'wide'),
    box('Date', (h.Date || '').replace(/\.\?\?/g, '').replace(/\./g, '-')),
    box('Result', { '1/2-1/2': '½-½', '*': '' }[game.result] ?? game.result),
  );
  head.append(diagram, boxes);

  const total = Math.ceil(sans.length / 2);
  const first = Math.max(0, total - recent);
  const pad = Math.max(5, Math.ceil((total - first) / 2));
  const half = first + pad;
  const body = make('div', 'paper-moves');
  for (const [from, to] of [[first, half], [half, Infinity]]) {
    const ol = make('ol', 'moves');
    moveRows(ol, sans, { from, to, pad });
    body.appendChild(ol);
  }
  into.replaceChildren(head, body);
}
