// Everything that talks to Lichess: importing a finished game, signing in,
// and sending games to a broadcast. Lichess answers pages on other sites,
// so no server of ours is involved.

const HOST = 'https://lichess.org';

// Lichess usually answers within a second. After this long it won't.
const patience = (ms = 20000) => AbortSignal.timeout(ms);

// Finished games -----------------------------------------------------------

// "Analyze on Lichess": import the PGN as a game and open it. Lichess only
// answers with JSON (instead of redirecting) when asked for it, and only
// JSON responses carry the headers a page on another site needs.
export async function importGame(pgn) {
  const res = await fetch(`${HOST}/api/import`, {
    method: 'POST',
    headers: { Accept: 'application/json' },
    body: new URLSearchParams({ pgn }),
    signal: patience(8000), // someone is looking at an empty page
  });
  if (!res.ok) throw new Error(`Lichess said ${res.status}`);
  const data = await res.json();
  if (!data.url) throw new Error('Lichess did not return a link');
  return data.url;
}

// Works without the import API: the analysis board accepts moves in the
// address (about 5000 characters).
export function analysisUrl(sans) {
  return `${HOST}/analysis/pgn/${encodeURIComponent(sans.join(' ')).replace(/%20/g, '_')}`;
}

// Opens a window right away (so the browser doesn't block it as a popup)
// and points it at the imported game once Lichess answers.
export async function analyzeOnLichess(pgn, sans) {
  const win = window.open('', '_blank');
  if (win) win.document.body.textContent = 'Opening the game on Lichess';
  let url;
  try {
    url = await importGame(pgn);
  } catch {
    url = analysisUrl(sans);
  }
  if (win) win.location.href = url;
  else window.location.href = url;
}

// Signing in ---------------------------------------------------------------

// OAuth with PKCE. Lichess needs no registration: any client name works.
const CLIENT = 'squarecast';
const SCOPES = 'study:read study:write'; // broadcasts are studies underneath
const PENDING = 'squarecast-signin';

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const random = (n) => base64url(crypto.getRandomValues(new Uint8Array(n)));

// The address to send the person to. What is needed to finish afterwards
// waits in `keep` (localStorage), because the page is left in between.
export async function signInUrl(redirect, keep = localStorage) {
  const verifier = random(48);
  const state = random(16);
  keep.setItem(PENDING, JSON.stringify({ verifier, state, redirect }));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return `${HOST}/oauth?${new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT,
    redirect_uri: redirect,
    scope: SCOPES,
    code_challenge_method: 'S256',
    code_challenge: base64url(new Uint8Array(hash)),
    state,
  })}`;
}

// Back from Lichess. Returns null if this page load has nothing to do with
// signing in, otherwise { token, user }, or throws with what went wrong.
export async function finishSignIn(search, keep = localStorage) {
  const q = new URLSearchParams(search);
  if (!q.has('state') || (!q.has('code') && !q.has('error'))) return null;
  const pending = JSON.parse(keep.getItem(PENDING) || 'null');
  keep.removeItem(PENDING);
  if (!pending || pending.state !== q.get('state')) throw new Error('That sign-in was not started here. Try again.');
  if (q.has('error')) throw new Error('Not signed in.');
  const res = await fetch(`${HOST}/api/token`, {
    method: 'POST',
    signal: patience(),
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: q.get('code'),
      code_verifier: pending.verifier,
      redirect_uri: pending.redirect,
      client_id: CLIENT,
    }),
  }).catch(() => {
    throw new LichessError('offline', 'No answer from Lichess.');
  });
  if (!res.ok) throw new Error('Lichess did not accept the sign-in. Try again.');
  const { access_token: token } = await res.json();
  const me = await ask(token, '/api/account');
  return { token, user: (await me.json()).username };
}

export async function signOut(token) {
  await fetch(`${HOST}/api/token`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, signal: patience() });
}

// Broadcasts ---------------------------------------------------------------

// kind says what to do about it: 'offline' and 'slow' pass by themselves,
// 'signin' needs a new sign-in, 'refused' needs the round looked at.
export class LichessError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

async function ask(token, path, init = {}) {
  let res;
  try {
    res = await fetch(HOST + path, {
      ...init,
      headers: { ...init.headers, Authorization: `Bearer ${token}` },
      signal: patience(),
    });
  } catch {
    throw new LichessError('offline', 'No answer from Lichess.');
  }
  if (res.ok) return res;
  if (res.status === 429) throw new LichessError('slow', 'Lichess asked for a break.');
  if (res.status === 401) throw new LichessError('signin', 'Lichess has signed this phone out.');
  if (res.status >= 500) throw new LichessError('offline', 'Lichess has a problem.');
  if (res.status === 403 || res.status === 404) throw new LichessError('refused', 'This account can\'t write to that round.');
  const said = await res.json().catch(() => null);
  throw new LichessError('refused', typeof said?.error === 'string' ? said.error : 'Lichess did not take the game. Check the round there.');
}

// Rounds this account may write to, newest first, without finished ones.
export async function myRounds(token) {
  const res = await ask(token, '/api/broadcast/my-rounds?nb=40', { headers: { Accept: 'application/x-ndjson' } });
  return (await res.text())
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
    .filter((r) => r.study?.writeable !== false && !r.round.finishedAt && !r.round.finished)
    .map((r) => ({ id: r.round.id, name: `${r.tour.name}, ${r.round.name}`, url: r.round.url }));
}

// Games already in a round, so a board can be picked instead of typed.
// Returns their tags exactly as Lichess has them: it recognizes a game by
// them, and a difference would make a second board.
export async function roundGames(token, roundId) {
  const res = await ask(token, `/api/broadcast/round/${roundId}.pgn`);
  return parseTags(await res.text());
}

const KEEP = ['Event', 'Site', 'Round', 'Board', 'White', 'Black', 'WhiteElo', 'BlackElo', 'TimeControl', 'GameId'];

export function parseTags(text) {
  const list = [];
  let tags = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^\[(\w+) "((?:[^"\\]|\\.)*)"\]\s*$/.exec(line);
    if (m) {
      if (!tags) list.push({ tags: (tags = {}), started: false });
      tags[m[1]] = m[2].replace(/\\(["\\])/g, '$1');
    } else if (line.trim()) {
      if (list.length && /\b1\.\s*\S/.test(line)) list[list.length - 1].started = true;
      tags = null;
    }
  }
  return list
    .filter(({ tags: t }) => named(t.White) && named(t.Black) && (!t.Result || t.Result === '*'))
    .map(({ tags: t, started }) => {
      const kept = {};
      for (const k of KEEP) if (t[k] && t[k] !== '?') kept[k] = t[k];
      // Where a game has no event, the export makes one up from the round
      // and the players. Sending that back would not match.
      if (kept.Event?.endsWith(`: ${t.White} - ${t.Black}`)) delete kept.Event;
      return { tags: kept, started };
    });
}

// Lichess leaves out games where a name is missing, and doesn't say so.
export const named = (name) => {
  const n = (name || '').trim();
  return n.length > 1 && n.toLowerCase() !== 'unknown';
};

// Sends one game. The other boards of the round are left alone.
export async function pushGame(token, roundId, pgn) {
  const res = await ask(token, `/api/broadcast/round/${roundId}/push`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: pgn,
  });
  const game = (await res.json()).games?.[0];
  if (!game) throw new LichessError('refused', 'Lichess did not take the game.');
  if (game.error) throw new LichessError('refused', game.error);
  return { moves: game.moves };
}
