// The app: setup wizard, live recording, prompts, export and the game
// library. Recognition itself runs in app/worker.js.

import { Chess } from '../src/vendor/chess.js';
import { BoardWarp } from '../src/core/warp.js';
import { cameraTilt } from '../src/core/sight.js';
import { suggestOrientation, rotations } from '../src/core/orientation.js';
import { formatPgn, pgnDate } from '../src/core/pgn.js';
import { openCamera, FrameSource, FramePump, ScreenKeeper } from './camera.js';
import { CornerEditor, drawGrid } from './corners.js';
import { MiniBoard } from './board.js';
import { games, recordings, settings, persist } from './store.js';
import { analyzeOnLichess, analysisUrl } from './lichess.js';
import { TestRecorder, recordingFiles } from './recorder.js';

const $ = (id) => document.getElementById(id);
const finished = (game) => /^(1-0|0-1|1\/2-1\/2)$/.test(game?.result || '');
const START_FEN = new Chess().fen();

const S = {
  stream: null,
  demo: null,
  source: null,
  worker: null,
  pump: null,
  editor: null,
  corners: null, // a1, h1, h8, a8 in frame pixels
  orientations: null,
  orientIndex: 0,
  game: null,
  state: null,
  resume: null, // a saved game being picked up again
  ask: null, // the question the recognizer is waiting on
  sheet: null, // what the bottom sheet shows: 'ask', 'fix' or null
  endAfterAnswer: false,
  frame: null, // { width, height } the corners were marked in
  recorder: null,
  settings: { recording: false, lock: false, fps: 10 },
  hintTimer: null,
  chipTimer: null,
};
const screen = new ScreenKeeper();
let board = null;
const live = () => !$('stage').hidden && !$('step-live').hidden;

// Screens ------------------------------------------------------------------

function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== id;
  window.scrollTo(0, 0);
  // Away from home, the phone's back button goes back inside the app
  // instead of closing it in the middle of a game.
  if (id !== 'home' && !history.state?.inside) history.pushState({ inside: true }, '');
  if (id === 'home') offerResume();
}

function onBack() {
  const open = (id) => !$(id).hidden;
  if (open('home')) return;
  if (S.sheet === 'fix') closeSheet();
  else if (open('stage')) {
    if (!live() || S.demo || !S.game?.sans.length || confirm('Stop recording? The moves so far are kept, and you can pick the game up again.')) leaveStage();
  } else if (open('gameover')) leaveStage();
  else if (open('game-view')) openLibrary();
  else show('home');
  if (!open('home')) history.pushState({ inside: true }, '');
}

function step(id) {
  for (const s of document.querySelectorAll('.step')) s.hidden = s.id !== id;
}

function toast(text, ms = 2200) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

// Camera and setup ---------------------------------------------------------

async function startSetup(useDemo) {
  $('home-error').hidden = true;
  try {
    if (useDemo) {
      const { DemoCamera } = await import('./demo-camera.js');
      S.demo = new DemoCamera({ fps: 10 });
      S.stream = S.demo.start();
    } else {
      S.demo = null;
      S.stream = await openCamera();
    }
  } catch (err) {
    const e = $('home-error');
    e.textContent = err && err.name === 'NotAllowedError'
      ? 'Squarecast needs the camera. Allow it in your browser settings, then try again.'
      : `The camera did not start (${err && err.message ? err.message : err}).`;
    e.hidden = false;
    return;
  }
  const video = $('video');
  video.srcObject = S.stream;
  await video.play().catch(() => {});
  await new Promise((r) => (video.readyState >= 2 ? r() : video.addEventListener('loadeddata', r, { once: true })));
  S.source = new FrameSource(video);
  S.source.onResize = onTurned;
  fitOverlay();
  $('overlay').replaceChildren();
  $('camera-banner').hidden = true;
  watchTrack();
  show('stage');
  screen.on();
  if (S.demo) {
    startDemo();
    return;
  }
  step('step-camera');
  setupZoom();
  clearInterval(S.hintTimer);
  S.hintTimer = setInterval(lightHint, 1000);
  lightHint();
}

function fitOverlay() {
  $('overlay').setAttribute('viewBox', `0 0 ${S.source.width} ${S.source.height}`);
}

function banner(text, action = null) {
  const b = $('camera-banner');
  b.textContent = text || '';
  b.hidden = !text;
  b.onclick = action;
}

// The picture changed shape: the phone was turned. Corners marked in the
// other shape mean nothing now, so wait for it to be turned back, or have
// them marked again if the game hasn't started.
function onTurned() {
  fitOverlay();
  if (!$('step-camera').hidden) return;
  if (S.frame && S.frame.width === S.source.width && S.frame.height === S.source.height) {
    banner(null);
    return;
  }
  if (live()) {
    banner('The phone was turned. Turn it back the way it was to go on.');
    return;
  }
  S.corners = null;
  S.pump?.stop();
  toCorners();
}

function watchTrack() {
  const stream = S.stream;
  const track = stream.getVideoTracks()[0];
  if (!track) return;
  const mine = (fn) => () => S.stream === stream && fn();
  track.addEventListener('ended', mine(() => banner('The camera stopped. Tap here to start it again.', restartCamera)));
  // A phone call or another app can take the camera away for a while.
  track.addEventListener('mute', mine(() => banner('The camera is paused. Moves are not being recorded.', restartCamera)));
  track.addEventListener('unmute', mine(() => banner(null)));
}

async function restartCamera() {
  banner(null);
  if (S.demo || !S.stream) return;
  try {
    const old = S.stream;
    S.stream = await openCamera();
    old.getTracks().forEach((t) => t.stop());
    $('video').srcObject = S.stream;
    await $('video').play().catch(() => {});
    if (S.zoom) S.stream.getVideoTracks()[0].applyConstraints({ advanced: [{ zoom: S.zoom }] }).catch(() => {});
    watchTrack();
    if (S.recorder) {
      // The old recording ends here; what follows is a different video.
      await stopTestRecording();
      $('rec-badge').hidden = true;
    }
  } catch {
    banner('The camera did not start. Tap here to try again.', restartCamera);
  }
}

// Coming back to the page: some phones stop the camera while it is hidden.
function onReturn() {
  if (document.visibilityState !== 'visible' || !S.stream || S.demo || $('stage').hidden) return;
  const track = S.stream.getVideoTracks()[0];
  if (!track || track.readyState === 'ended') restartCamera();
  else $('video').play().catch(() => {});
}

function setupZoom() {
  const track = S.stream.getVideoTracks()[0];
  const caps = track && track.getCapabilities ? track.getCapabilities() : {};
  const row = $('zoom-row');
  if (!caps.zoom) {
    row.hidden = true;
    return;
  }
  const input = $('zoom');
  input.min = caps.zoom.min;
  input.max = caps.zoom.max;
  input.step = caps.zoom.step || 0.1;
  input.value = track.getSettings().zoom || caps.zoom.min;
  input.oninput = () => {
    S.zoom = Number(input.value);
    track.applyConstraints({ advanced: [{ zoom: S.zoom }] }).catch(() => {});
  };
  row.hidden = false;
}

function lightHint() {
  if (!S.source || $('step-camera').hidden) return;
  const b = S.source.brightness();
  $('light-hint').textContent = b < 45 ? 'It is quite dark. Turn on a light if you can.' : '';
}

function toCorners() {
  clearInterval(S.hintTimer);
  step('step-corners');
  const overlay = $('overlay');
  S.editor?.destroy();
  S.editor = new CornerEditor(overlay, $('video'), { onChange: cornerHints });
  if (S.demo) {
    S.editor.set(S.demo.cornerFractions().map(([x, y]) => [x * S.source.width, y * S.source.height]));
    cornerHints(S.editor.points);
  } else if (S.corners || S.settings.corners) {
    // Start from where they were last time; a stand often hasn't moved.
    S.editor.set(S.corners || S.settings.corners.map(([x, y]) => [x * S.source.width, y * S.source.height]));
    cornerHints(S.editor.points);
  } else {
    cornerHints([]);
  }
}

function cornerHints(points) {
  $('to-orient').disabled = points.length !== 4;
  if (points.length !== 4) {
    $('corner-hint').textContent = `${points.length} of 4 corners marked.`;
    return;
  }
  const W = S.source.width;
  const H = S.source.height;
  const area = Math.abs(points.reduce((a, p, i) => {
    const q = points[(i + 1) % 4];
    return a + p[0] * q[1] - q[0] * p[1];
  }, 0) / 2);
  const ring = rotations(points)[0];
  let tilt = 0;
  try {
    tilt = cameraTilt(new BoardWarp({ corners: ring, width: W, height: H }).H, W, H);
  } catch {
    // Corners in a line; the hint below covers it.
  }
  const nearEdge = points.some(([x, y]) => x < W * 0.02 || y < H * 0.02 || x > W * 0.98 || y > H * 0.98);
  let hint = '';
  if (area < W * H * 0.12) hint = 'The board is small in the picture. Move the phone closer or zoom in.';
  else if (nearEdge) hint = 'Leave a little space between the board and the edge of the picture.';
  else if (tilt > 50) hint = 'The camera is low, so a king can hide the square behind it. Raise it if you can.';
  $('corner-hint').textContent = hint;
}

function toOrient() {
  const points = S.editor.points;
  S.editor.destroy();
  S.editor = null;
  const frame = S.source.grab();
  const ranked = suggestOrientation(frame, points);
  // The four ways round, in order, so Turn moves a1 to the next corner.
  S.ring = rotations(points);
  const same = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6;
  S.orientIndex = Math.max(0, S.ring.findIndex((c) => same(c[0], ranked[0].corners[0])));
  let margin = ranked[0].score - ranked[1].score;
  if (S.resume) {
    // Not the starting position, so go by which side was White's before.
    margin = 0;
    const a1 = S.resume.corners && S.resume.corners[0];
    if (a1) {
      const far = (c) => Math.hypot(c[0][0] / S.source.width - a1[0], c[0][1] / S.source.height - a1[1]);
      S.orientIndex = S.ring.map((c, i) => [far(c), i]).sort((a, b) => a[0] - b[0])[0][1];
    }
  }
  $('orient-text').textContent = margin > 5
    ? 'Guessed from the starting position. The bar marks the side White sits on.'
    : 'Tap Turn until the bar is on the side White sits on.';
  step('step-orient');
  drawOrientation();
}

function drawOrientation() {
  const overlay = $('overlay');
  overlay.replaceChildren();
  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  overlay.appendChild(g);
  S.corners = S.ring[S.orientIndex];
  drawGrid(g, S.corners, { labels: true });
}

function rotate() {
  S.orientIndex = (S.orientIndex + 1) % 4;
  drawOrientation();
}

// Recognition worker -------------------------------------------------------

// sans: moves already played, when picking a game up again.
function startWorker(sans = []) {
  S.pump?.stop();
  S.worker?.terminate();
  S.worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
  S.worker.onmessage = onWorker;
  S.worker.onerror = (e) => recoverWorker(e.message);
  S.calibrated = false;
  S.ask = null;
  // A new game must not inherit the last one's checkmate.
  S.autoResult = null;
  S.frame ??= { width: S.source.width, height: S.source.height };
  S.worker.postMessage({ type: 'init', corners: S.corners, ...S.frame, fen: START_FEN, moves: sans });
  S.pump = new FramePump(S.source, S.worker, { fps: S.settings.fps });
  S.pump.start();
}

// The phone was moved too far to follow: set it up again and go on with
// the same game.
function markAgain() {
  hideAlert();
  closeSheet();
  S.pump?.stop();
  S.resume = { ...S.game, sans: S.state?.sans || S.game.sans };
  stopTestRecording().catch(() => {});
  toCorners();
}

// If recognition breaks down, start it again from the moves so far. The
// next look at the board tells whether anything was missed.
function recoverWorker(why) {
  if (!S.worker || $('stage').hidden) return;
  const now = Date.now();
  S.restarts = (S.restarts || []).filter((t) => now - t < 60000);
  if (S.restarts.length >= 3) {
    S.pump?.stop();
    showAlert(`Recognition keeps stopping (${why || 'no answer'}). The moves so far are saved.`, [['Try again', () => {
      S.restarts = [];
      hideAlert();
      startWorker(S.state?.sans || []);
    }]], 'broken');
    return;
  }
  S.restarts.push(now);
  startWorker(S.state?.sans || []);
}

function toCheck() {
  step('step-check');
  $('to-details').disabled = true;
  $('recheck').textContent = 'Check again';
  $('recheck').onclick = toCheck;
  $('check-title').textContent = S.resume?.sans.length ? 'Where you left off' : 'Starting position';
  const n = S.resume ? S.resume.sans.length : 0;
  $('check-text').textContent = n
    ? `Put the pieces as they stood after ${Math.ceil(n / 2)}${n % 2 ? '.' : '...'} ${S.resume.sans[n - 1]} and keep hands off the board for a moment.`
    : 'Set up the pieces and keep hands off the board for a moment.';
  S.frame = { width: S.source.width, height: S.source.height };
  S.settings.corners = S.corners.map(([x, y]) => [x / S.source.width, y / S.source.height]);
  settings.set('corners', S.settings.corners).catch(() => {});
  const overlay = $('overlay');
  overlay.replaceChildren();
  S.checkGroup = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  overlay.appendChild(S.checkGroup);
  drawGrid(S.checkGroup, S.corners);
  lockCamera();
  startWorker(S.resume ? S.resume.sans : []);
  startTestRecording();
}

// The demo skips setup: its corners are known, so it goes straight to
// recording and starts playing once the starting position is checked.
function startDemo() {
  S.corners = S.demo.cornerFractions().map(([x, y]) => [x * S.source.width, y * S.source.height]);
  S.game = { id: Date.now(), startedAt: Date.now(), headers: {}, sans: [], result: '*' };
  startWorker();
  startLive({ Event: 'Squarecast demo', White: 'Demo White', Black: 'Demo Black', Date: pgnDate() });
  setStatus('calibrating');
}

function onCalibrated({ mismatched, swapped }) {
  S.calibrated = true;
  if (S.demo && live()) S.demo.play();
  // Started again in the middle of a game.
  if (live() && !S.demo && mismatched.length > 2) onMismatch(mismatched);
  if ($('step-check').hidden || !S.checkGroup) return;
  const tint = new Array(64).fill('#2fbf71');
  for (const sq of mismatched) tint[sq] = '#e5484d';
  drawGrid(S.checkGroup, S.corners, { tint });
  if (swapped) {
    $('check-text').textContent = 'The dark pieces seem to be on White\'s side. If so, turn the board around here.';
    $('recheck').textContent = 'Turn around';
    $('recheck').onclick = () => {
      S.orientIndex = (S.orientIndex + 2) % 4;
      S.corners = S.ring[S.orientIndex];
      toCheck();
    };
  } else $('check-text').textContent = mismatched.length === 0
    ? 'All 64 squares look right.'
    : `${mismatched.length} square${mismatched.length > 1 ? 's' : ''} in red don't look right. Check the light, the corners, and that the pieces are in place, then check again. You can also go on.`;
  $('to-details').disabled = false;
}

async function lockCamera() {
  if (!S.settings.lock || S.demo) return;
  const track = S.stream.getVideoTracks()[0];
  const caps = track.getCapabilities ? track.getCapabilities() : {};
  const lock = {};
  if (caps.whiteBalanceMode?.includes('manual')) lock.whiteBalanceMode = 'manual';
  if (caps.exposureMode?.includes('manual')) lock.exposureMode = 'manual';
  if (Object.keys(lock).length) await track.applyConstraints({ advanced: [lock] }).catch(() => {});
}

function toDetails() {
  if (S.resume) {
    startLive(S.resume.headers);
    return;
  }
  const form = $('details');
  // Coming from "Same setup" or a new game: start from the last details.
  if (S.game?.headers) for (const [k, v] of Object.entries(S.game.headers)) if (form[k] && k !== 'Date' && !form[k].value) form[k].value = v;
  form.Date.value = pgnDate().replace(/\./g, '-');
  $('to-live').textContent = S.game?.sans?.length ? 'Save' : 'Start';
  step('step-details');
}

function startLive(given) {
  let headers = given;
  if (!headers) {
    headers = {};
    const form = new FormData($('details'));
    for (const [k, v] of form.entries()) if (String(v).trim()) headers[k] = String(v).trim();
    if (headers.Date) headers.Date = headers.Date.replace(/-/g, '.');
    else headers.Date = pgnDate();
  }
  // Keep the id a test recording may already have started under.
  if (S.resume) {
    S.game = { ...S.resume, headers };
    S.resume = null;
  } else {
    const same = S.game && !finished(S.game);
    S.game = { ...(same ? S.game : { id: Date.now(), startedAt: Date.now() }), headers, result: '*' };
  }
  S.game.sans = S.state?.sans || S.game.sans || [];
  S.game.live = true;
  S.game.corners = cornerFractions();
  saveGame();
  const overlay = $('overlay');
  overlay.replaceChildren();
  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  g.setAttribute('class', 'live-grid');
  overlay.appendChild(g);
  S.liveGrid = g;
  drawGrid(g, S.corners);
  step('step-live');
  if (!board) board = new MiniBoard($('board-box'));
  renderGame();
  setStatus(S.state?.status || 'watching');
  $('rec-badge').hidden = !S.recorder;
  $('demo-note').hidden = !S.demo;
  showBattery();
  if (S.calibrated) S.demo?.play();
}

function onWorker(e) {
  const m = e.data;
  if (m.type === 'error') {
    recoverWorker(m.message);
    return;
  }
  if (m.type !== 'update') return;
  S.state = m.state;
  for (const ev of m.events) handleEvent(ev);
  if (S.game && !finished(S.game) && S.game.sans.join() !== m.state.sans.join()) {
    S.game.sans = m.state.sans;
    saveGame();
    S.recorder?.update({ pgn: pgnOf(S.game) });
  }
  renderGame();
  if (S.sheet === 'fix') openFix();
  if (S.endAfterAnswer && !S.ask) {
    S.endAfterAnswer = false;
    endGame(S.autoResult ? S.autoResult.result : null);
  }
}

function handleEvent(ev) {
  S.recorder?.log(ev);
  switch (ev.type) {
    case 'calibrated':
      onCalibrated(ev);
      break;
    case 'status':
      setStatus(ev.state);
      // A mismatch alert goes away by itself once the board matches again.
      if (ev.state === 'watching' && S.alertKind === 'mismatch') hideAlert();
      if (ev.state === 'watching' && S.liveGrid) drawGrid(S.liveGrid, S.corners);
      break;
    case 'undo':
    case 'promotion-changed':
      S.autoResult = null;
      if (S.alertKind === 'gameover') hideAlert();
      break;
    case 'commit':
      S.autoResult = null;
      if (ev.how !== 'manual') flash(`Recorded ${ev.san.join(' ')}`);
      hideAlert();
      break;
    case 'promotion':
      showChip(ev.san);
      break;
    case 'ask':
      S.ask = { ...ev, steps: 0 };
      // Someone fixing the record sees it when they are done.
      if (S.sheet !== 'fix') showAsk();
      break;
    case 'followed':
      if (S.ask?.id === ev.id) {
        S.ask.steps = ev.steps;
        askText();
      }
      break;
    case 'ask-closed':
      if (S.ask?.id === ev.id) {
        S.ask = null;
        if (S.sheet === 'ask') closeSheet();
      }
      break;
    case 'newgame':
      onNewGame();
      break;
    case 'moved':
      onMoved(ev);
      break;
    case 'mismatch':
      onMismatch(ev.squares);
      break;
    case 'gameover':
      S.autoResult = ev;
      showAlert(ev.reason === 'checkmate' ? 'Checkmate.' : `Draw by ${ev.reason}.`, [['End game', () => endGame(ev.result)]], 'gameover');
      break;
    default:
      break;
  }
}

function onMismatch(squares) {
  if (S.liveGrid && squares?.length) {
    const tint = new Array(64).fill(null);
    for (const sq of squares) tint[sq] = '#e5484d';
    drawGrid(S.liveGrid, S.corners, { tint });
  }
  showAlert('The board doesn\'t match the record.', [['Fix the record', openFix], ['Mark the corners again', markAgain], ['Dismiss', hideAlert]], 'mismatch');
}

// The recognizer moved the corners: it straightened the ones tapped at
// setup, or followed a knock to the phone.
function onMoved(ev) {
  S.corners = ev.corners;
  if (S.game?.live) S.game.corners = cornerFractions();
  S.settings.corners = cornerFractions();
  settings.set('corners', S.settings.corners).catch(() => {});
  if (S.checkGroup && !$('step-check').hidden) drawGrid(S.checkGroup, S.corners);
  if (S.liveGrid) drawGrid(S.liveGrid, S.corners);
  if (ev.snapped) return;
  if (ev.cut) banner('The phone moved, and part of the board is out of the picture. Move it back.');
  else {
    banner(null);
    toast('The phone moved a little. The board was found again.', 3500);
  }
}

// The pieces went back to their starting squares, so the last game is over
// and the next one has begun. Keep both.
async function onNewGame() {
  if (!S.game || S.demo) return;
  const old = S.game;
  if (S.autoResult) old.result = S.autoResult.result;
  old.live = false;
  S.autoResult = null;
  S.game = { id: Date.now(), startedAt: Date.now(), headers: { ...old.headers, Date: pgnDate() }, sans: [], result: '*', live: true, corners: old.corners };
  await saveGame(old);
  if (S.recorder) stopTestRecording(true, old).then(startTestRecording);
  showAlert('New game. The last one is saved under Games.', [['Edit names', toDetails], ['OK', hideAlert]], 'newgame');
}

// Live screen --------------------------------------------------------------

const STATUS = {
  calibrating: ['Checking the board', 'busy'],
  watching: ['Watching', 'ok'],
  busy: ['Hand over the board', 'busy'],
  waiting: ['Waiting for the move to finish', 'busy'],
  asking: ['Needs you', 'ask'],
};

function setStatus(state) {
  const [text, kind] = STATUS[state] || [state, 'ok'];
  $('status-text').textContent = text;
  for (const d of [$('status-dot'), $('dim-dot')]) d.dataset.kind = kind;
}

function flash(text) {
  $('status-text').textContent = text;
  $('status-dot').dataset.kind = 'done';
  $('dim-dot').dataset.kind = 'done';
}

function renderGame() {
  if (!board || !S.state) return;
  const c = new Chess(S.state.fen);
  board.render(c.board(), S.state.lastMove);
  const list = $('moves');
  list.replaceChildren();
  const sans = S.state.sans;
  for (let i = 0; i < sans.length; i += 2) {
    const li = document.createElement('li');
    li.textContent = `${sans[i]}${sans[i + 1] ? '  ' + sans[i + 1] : ''}`;
    list.appendChild(li);
  }
  list.scrollTop = list.scrollHeight;
}

function showChip(san) {
  const chip = $('chip');
  chip.replaceChildren();
  const label = document.createElement('span');
  label.textContent = `${san}: queen?`;
  chip.appendChild(label);
  for (const [piece, name] of [['r', 'Rook'], ['b', 'Bishop'], ['n', 'Knight']]) {
    const b = document.createElement('button');
    b.textContent = name;
    b.onclick = () => {
      S.worker.postMessage({ type: 'promotion', piece });
      chip.hidden = true;
    };
    chip.appendChild(b);
  }
  chip.hidden = false;
  clearTimeout(S.chipTimer);
  S.chipTimer = setTimeout(() => (chip.hidden = true), 8000);
}

function showAlert(text, actions, kind = null) {
  S.alertKind = kind;
  const a = $('alert');
  a.replaceChildren();
  const p = document.createElement('span');
  p.textContent = text;
  a.appendChild(p);
  for (const [label, fn] of actions) {
    const b = document.createElement('button');
    b.textContent = label;
    b.onclick = fn;
    a.appendChild(b);
  }
  a.hidden = false;
}

function hideAlert() {
  S.alertKind = null;
  $('alert').hidden = true;
}

function askText() {
  const n = S.ask?.steps || 0;
  $('sheet-more').textContent = n ? `${n} more move${n === 1 ? ' was' : 's were'} seen since. ${n === 1 ? 'It is' : 'They are'} filled in when you answer.` : '';
}

function showAsk() {
  const ev = S.ask;
  if (!ev) return;
  S.sheet = 'ask';
  const options = ev.options;
  const arrows = options.flatMap((o) => o.uci.map((u) => ({ from: u.slice(0, 2), to: u.slice(2, 4) })).slice(0, 1));
  board?.showArrows(arrows);
  let title = 'Which move was played?';
  let text = 'Tap the move. The arrows on the board match the buttons.';
  let cancel = 'None of these';
  if (ev.reason === 'takeback') {
    title = `Take back ${S.state.sans[S.state.sans.length - 1]}?`;
    text = 'The board looks like it did before the last move.';
    cancel = 'No';
  } else if (ev.reason === 'replace') {
    title = 'Change the last move?';
    text = 'The same side seems to have moved again. Usually that corrects the last move.';
  }
  $('sheet-title').textContent = title;
  $('sheet-text').textContent = text;
  askText();
  const box = $('sheet-options');
  box.replaceChildren();
  options.forEach((o, i) => {
    const b = document.createElement('button');
    b.className = 'option';
    b.style.setProperty('--swatch', ['#2f7d55', '#2d6fb5', '#b5652d'][i % 3]);
    b.textContent = o.kind === 'takeback' ? 'Yes, take it back' : o.kind === 'replace' ? `Make it ${o.san.join(' ')}` : o.san.join(' then ');
    b.onclick = () => answer(i);
    box.appendChild(b);
  });
  $('sheet-cancel').textContent = cancel;
  $('sheet-cancel').onclick = () => answer(null);
  $('sheet').hidden = false;
}

function answer(index) {
  if (!S.ask) return;
  S.worker.postMessage({ type: 'answer', id: S.ask.id, index });
  S.ask = null;
  closeSheet();
}

function closeSheet() {
  S.sheet = null;
  $('sheet').hidden = true;
  board?.showArrows([]);
}

// The fix-move picker: undo, or enter the move that was played.
// It stays open, so several moves can be corrected in a row.
function openFix() {
  hideAlert();
  closeSheet();
  if (!S.state) return;
  S.sheet = 'fix';
  $('sheet-title').textContent = 'Fix the record';
  $('sheet-text').textContent = S.state.legal.length
    ? `Undo the last move, or tap what ${S.state.turn === 'w' ? 'White' : 'Black'} played next.`
    : 'The game is over in this position. Undo the last move if that is wrong.';
  $('sheet-more').textContent = '';
  const box = $('sheet-options');
  box.replaceChildren();
  if (S.state.sans.length) {
    const u = document.createElement('button');
    u.className = 'option wide';
    u.textContent = `Undo ${S.state.sans[S.state.sans.length - 1]}`;
    u.onclick = () => S.worker.postMessage({ type: 'undo' });
    box.appendChild(u);
  }
  for (const san of [...S.state.legal].sort()) {
    const b = document.createElement('button');
    b.className = 'option small';
    b.textContent = san;
    b.onclick = () => S.worker.postMessage({ type: 'play', san });
    box.appendChild(b);
  }
  $('sheet-cancel').textContent = 'Done';
  $('sheet-cancel').onclick = () => {
    closeSheet();
    showAsk();
  };
  $('sheet').hidden = false;
}

async function showBattery() {
  if (!navigator.getBattery) return;
  try {
    const b = await navigator.getBattery();
    const upd = () => ($('battery').textContent = `${Math.round(b.level * 100)}%${b.charging ? ' charging' : ''}`);
    upd();
    b.onlevelchange = upd;
    b.onchargingchange = upd;
  } catch {
    // Not available.
  }
}

// Ending, export, library --------------------------------------------------

function pgnOf(game) {
  return formatPgn({ headers: game.headers, moves: game.sans, result: game.result || '*' });
}

async function saveGame(game = S.game) {
  if (!game || S.demo) return;
  try {
    if (!game.sans.length) {
      // Every move was taken back; don't leave an old copy behind.
      if (game.stored) await games.remove(game.id);
      game.stored = false;
      return;
    }
    game.stored = true;
    game.pgn = pgnOf(game);
    game.updatedAt = Date.now();
    await games.put({ ...game });
  } catch {
    if (!S.warnedStorage) toast('This phone is not letting Squarecast save. Copy the PGN before you close it.', 6000);
    S.warnedStorage = true;
  }
}

// A game that was being recorded when the app closed can be picked up.
async function offerResume() {
  const box = $('resume');
  box.hidden = true;
  try {
    const recent = (await games.all()).filter((g) => g.live && g.sans?.length && Date.now() - g.updatedAt < 12 * 3600e3);
    const g = recent.sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (!g || $('home').hidden) return;
    const h = g.headers || {};
    $('resume-text').textContent = `${h.White || 'White'} vs ${h.Black || 'Black'} stopped after ${g.sans.length} moves.`;
    $('resume-go').onclick = () => {
      S.resume = g;
      startSetup(false);
    };
    $('resume-no').onclick = async () => {
      await games.put({ ...g, live: false });
      box.hidden = true;
    };
    box.hidden = false;
  } catch {
    // Storage blocked: nothing was saved, so nothing to pick up.
  }
}

async function endGame(result) {
  if (S.ask) {
    // Answer it now, while someone remembers the move.
    S.endAfterAnswer = true;
    showAsk();
    return;
  }
  S.pump?.stop();
  if (S.game) {
    S.game.sans = S.state ? S.state.sans : S.game.sans;
    S.game.live = false;
    if (result) S.game.result = result;
    await saveGame();
  }
  hideAlert();
  closeSheet();
  await stopTestRecording();
  screen.off();
  showGameOver();
}

function showGameOver() {
  show('gameover');
  const g = S.game;
  const decided = finished(g);
  $('gameover-text').textContent = decided ? `Result ${g.result}.` : 'Choose the result.';
  for (const b of document.querySelectorAll('[data-result]')) b.classList.toggle('chosen', b.dataset.result === g.result);
  $('pgn').textContent = pgnOf(g);
  const last = g.sans[g.sans.length - 1];
  $('trim').hidden = !last;
  $('trim').textContent = `Remove the last move (${last})`;
  recordingFiles(g.id, 'x').then((files) => ($('export-recording').hidden = files.length === 0)).catch(() => {});
}

async function setResult(result) {
  S.game.result = result;
  await saveGame();
  showGameOver();
}

// After the handshake people push pieces around, and now and then that
// looks like a move.
async function trimLast() {
  S.game.sans = S.game.sans.slice(0, -1);
  await saveGame();
  showGameOver();
}

function fileName(game) {
  const h = game.headers;
  const who = [h.White, h.Black].filter(Boolean).join('-vs-') || 'game';
  return `${(h.Date || pgnDate()).replace(/\./g, '-')}-${who}`.replace(/[^\w.-]+/g, '_');
}

function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/x-chess-pgn' }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(a.href);
    a.remove();
  }, 1000);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('PGN copied');
  } catch {
    toast('Copy did not work here. Use Download instead.');
  }
}

// A link anyone can open: the moves on Lichess's analysis board, no
// account or upload needed. (Copy PGN is there for the full record.)
async function share(game) {
  const h = game.headers || {};
  const who = `${h.White || 'White'} vs ${h.Black || 'Black'}`;
  const moves = Math.ceil(game.sans.length / 2);
  const result = finished(game) ? ` ${game.result}` : '';
  const url = analysisUrl(game.sans);
  const text = `${who}${result}, ${moves} move${moves === 1 ? '' : 's'}.`;
  if (navigator.share) {
    try {
      await navigator.share({ title: who, text, url });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }
  try {
    await navigator.clipboard.writeText(`${text} ${url}`);
    toast('Replay link copied');
  } catch {
    window.open(url, '_blank');
  }
}

async function shareRecording(game) {
  const files = await recordingFiles(game.id, fileName(game));
  if (!files.length) return;
  if (navigator.canShare && navigator.canShare({ files })) {
    try {
      await navigator.share({ files, title: 'Squarecast test recording' });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }
  for (const f of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(f);
    a.download = f.name;
    a.click();
  }
}

const cornerFractions = () => S.corners.map(([x, y]) => [x / S.frame.width, y / S.frame.height]);

async function startTestRecording() {
  await stopTestRecording(false);
  // Only whole games are any use for replaying later.
  if (!S.settings.recording || !TestRecorder.supported || S.resume || S.demo) return;
  const id = S.game && !finished(S.game) ? S.game.id : Date.now();
  S.game = S.game && S.game.id === id ? S.game : { id, startedAt: Date.now(), headers: {}, sans: [], result: '*' };
  const rec = new TestRecorder(S.stream, id);
  S.recorder = rec;
  try {
    await rec.start({ corners: cornerFractions(), pgn: '' });
  } catch {
    S.recorder = null;
    toast('Test recording did not start');
  }
  $('rec-badge').hidden = !S.recorder;
}

async function stopTestRecording(save = true, game = S.game) {
  const rec = S.recorder;
  if (!rec) return;
  S.recorder = null;
  if (save) await rec.stop({ pgn: game ? pgnOf(game) : '' });
  else await rec.discard().catch(() => {});
  if (rec.failed) toast('Part of the test recording could not be saved', 5000);
}

async function newGameSameSetup() {
  if (S.demo) {
    leaveStage();
    startSetup(true);
    return;
  }
  S.game = { id: Date.now(), startedAt: Date.now(), headers: { ...S.game.headers, Date: pgnDate() }, sans: [], result: '*' };
  S.state = null;
  $('details').reset();
  show('stage');
  screen.on();
  toCheck();
}

function leaveStage() {
  S.pump?.stop();
  S.worker?.terminate();
  S.worker = null;
  S.editor?.destroy();
  S.editor = null;
  clearInterval(S.hintTimer);
  screen.off();
  closeSheet();
  hideAlert();
  banner(null);
  // Keep the video of a game that is under way; it may be picked up again.
  stopTestRecording(Boolean(S.game?.sans.length)).catch(() => {});
  S.demo?.stop();
  S.stream?.getTracks().forEach((t) => t.stop());
  S.stream = null;
  S.demo = null;
  S.game = null;
  S.state = null;
  S.resume = null;
  S.ask = null;
  S.endAfterAnswer = false;
  S.corners = null;
  S.frame = null;
  S.liveGrid = null;
  show('home');
}

async function openLibrary() {
  show('library');
  await renderLibrary();
}

async function renderLibrary() {
  const all = (await games.all()).sort((a, b) => (b.updatedAt || b.startedAt) - (a.updatedAt || a.startedAt));
  const q = $('search').value.trim().toLowerCase();
  const list = $('game-list');
  list.replaceChildren();
  const shown = all.filter((g) => !q || Object.values(g.headers || {}).join(' ').toLowerCase().includes(q));
  for (const g of shown) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    const h = g.headers || {};
    b.innerHTML = '';
    const title = document.createElement('strong');
    title.textContent = `${h.White || 'White'} vs ${h.Black || 'Black'}`;
    const meta = document.createElement('span');
    meta.className = 'muted';
    meta.textContent = `${h.Date || ''} · ${Math.ceil((g.sans || []).length / 2)} moves · ${g.result || '*'}${h.Event ? ' · ' + h.Event : ''}`;
    b.append(title, meta);
    b.onclick = () => openGame(g.id);
    li.appendChild(b);
    list.appendChild(li);
  }
  $('library-empty').hidden = shown.length > 0;
  $('export-all').hidden = all.length === 0;
}

async function openGame(id) {
  const g = await games.get(id);
  if (!g) return;
  S.viewing = g;
  show('game-view');
  $('game-title').textContent = `${g.headers.White || 'White'} vs ${g.headers.Black || 'Black'}`;
  $('game-pgn').textContent = pgnOf(g);
  recordingFiles(g.id, 'x').then((f) => ($('game-recording').hidden = f.length === 0)).catch(() => {});
}

async function openSettings() {
  show('settings');
  $('set-recording').checked = S.settings.recording;
  $('set-recording').disabled = !TestRecorder.supported;
  $('set-lock').checked = S.settings.lock;
  $('set-fps').value = String(S.settings.fps);
}

async function loadSettings() {
  try {
    S.settings.recording = await settings.get('recording', false);
    S.settings.lock = await settings.get('lock', false);
    S.settings.fps = await settings.get('fps', 10);
    S.settings.corners = await settings.get('corners', null);
  } catch {
    // Private mode or blocked storage: defaults.
  }
}

// Wiring -------------------------------------------------------------------

function wire() {
  $('start-camera').onclick = () => startSetup(false);
  $('start-demo').onclick = () => startSetup(true);
  $('open-library').onclick = openLibrary;
  $('open-settings').onclick = openSettings;
  $('cancel-setup').onclick = leaveStage;
  $('to-corners').onclick = toCorners;
  $('clear-corners').onclick = () => {
    S.editor.set([]);
    cornerHints([]);
  };
  $('to-orient').onclick = toOrient;
  $('rotate').onclick = rotate;
  $('to-check').onclick = toCheck;
  $('to-details').onclick = toDetails;
  $('to-live').onclick = () => startLive();
  $('undo').onclick = () => S.worker?.postMessage({ type: 'undo' });
  $('fix').onclick = openFix;
  $('dim-on').onclick = () => ($('dim').hidden = false);
  $('dim').onclick = () => ($('dim').hidden = true);
  $('end-game').onclick = () => endGame(S.autoResult ? S.autoResult.result : null);
  for (const b of document.querySelectorAll('[data-result]')) b.onclick = () => setResult(b.dataset.result);
  $('analyze').onclick = () => analyzeOnLichess(pgnOf(S.game), S.game.sans);
  $('copy').onclick = () => copy(pgnOf(S.game));
  $('download').onclick = () => download(`${fileName(S.game)}.pgn`, pgnOf(S.game));
  $('share').onclick = () => share(S.game);
  $('export-recording').onclick = () => shareRecording(S.game);
  $('trim').onclick = trimLast;
  $('new-game').onclick = newGameSameSetup;
  $('done').onclick = leaveStage;
  $('library-back').onclick = () => show('home');
  $('search').oninput = renderLibrary;
  $('export-all').onclick = async () => {
    const all = await games.all();
    download('squarecast-games.pgn', all.map(pgnOf).join('\n'));
  };
  $('game-back').onclick = openLibrary;
  $('game-analyze').onclick = () => analyzeOnLichess(pgnOf(S.viewing), S.viewing.sans);
  $('game-copy').onclick = () => copy(pgnOf(S.viewing));
  $('game-download').onclick = () => download(`${fileName(S.viewing)}.pgn`, pgnOf(S.viewing));
  $('game-share').onclick = () => share(S.viewing);
  $('game-recording').onclick = () => shareRecording(S.viewing);
  $('game-delete').onclick = async () => {
    if (!confirm('Delete this game from this phone?')) return;
    await games.remove(S.viewing.id);
    await recordings.remove(S.viewing.id);
    openLibrary();
  };
  $('settings-back').onclick = () => show('home');
  $('set-recording').onchange = (e) => {
    S.settings.recording = e.target.checked;
    settings.set('recording', S.settings.recording);
  };
  $('set-lock').onchange = (e) => {
    S.settings.lock = e.target.checked;
    settings.set('lock', S.settings.lock);
  };
  $('set-fps').onchange = (e) => {
    S.settings.fps = Number(e.target.value);
    settings.set('fps', S.settings.fps);
  };
}

wire();
loadSettings();
persist();
offerResume();
window.addEventListener('popstate', onBack);
document.addEventListener('visibilitychange', onReturn);
window.addEventListener('beforeunload', (e) => {
  if (live() && !S.demo && S.game?.sans.length) e.preventDefault();
});
// Recognition answers every frame. If it goes quiet, start it again.
setInterval(() => {
  if (S.pump?.stuckFor(10000)) recoverWorker('no answer');
}, 3000);
if ('serviceWorker' in navigator && (location.hostname !== 'localhost' || location.search.includes('sw'))) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
// For tests: lets the page report what the recognizer is doing.
window.squarecast = S;
