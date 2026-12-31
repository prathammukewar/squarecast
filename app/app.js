// The app: setup wizard, live recording, prompts, export and the game
// library. Recognition itself runs in app/worker.js.

import { Chess } from '../src/vendor/chess.js';
import { BoardWarp } from '../src/core/warp.js';
import { cameraTilt } from '../src/core/sight.js';
import { suggestOrientation, rotations } from '../src/core/orientation.js';
import { formatPgn, pgnDate } from '../src/core/pgn.js';
import { openCamera, FrameSource, FramePump, ScreenKeeper } from './camera.js';
import { CornerEditor, drawGrid, drawArrows } from './corners.js';
import { MiniBoard, ARROW_COLORS } from './board.js';
import { games, recordings, settings, persist } from './store.js';
import { analyzeOnLichess, analysisUrl, signInUrl, finishSignIn, signOut, myRounds, roundGames, pushGame, named, LichessError } from './lichess.js';
import { Broadcaster, broadcastPgn, gameId } from './broadcast.js';
import { drawSheet, moveRows } from './sheet.js';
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
  lichess: null, // { token, user } when signed in
  editing: null, // the game open on the details screen
  hintTimer: null,
  chipTimer: null,
};
const screen = new ScreenKeeper();
let board = null;
const live = () => !$('stage').hidden && !$('step-live').hidden;
const recording = () => !$('stage').hidden && Boolean(S.game?.live);

// Screens ------------------------------------------------------------------

function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.hidden = s.id !== id;
  window.scrollTo(0, 0);
  // Away from home, the phone's back button goes back inside the app
  // instead of closing it in the middle of a game.
  if (id !== 'home' && !history.state?.inside) history.pushState({ inside: true }, '');
  document.querySelector('meta[name="theme-color"]').content = getComputedStyle($(id)).getPropertyValue('--page').trim();
  if (id === 'home') {
    offerResume();
    showHomeSheet();
  }
}

function onBack() {
  const open = (id) => !$(id).hidden;
  if (open('home')) return;
  if (S.sheet === 'fix') closeSheet();
  else if (open('stage')) {
    if (recording() && !live()) backToLive();
    else if (!live() || S.demo || !S.game?.sans.length || confirm('Stop recording? The moves so far are kept, and you can pick the game up again.')) leaveStage();
  } else if (open('gameover')) leaveStage();
  else if (open('edit')) closeEdit();
  else if (open('game-view')) openLibrary();
  else show('home');
  if (!open('home')) history.pushState({ inside: true }, '');
}

function step(id) {
  for (const s of document.querySelectorAll('.step')) s.hidden = s.id !== id;
}

function toast(text, ms = 2700) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

// Camera and setup ---------------------------------------------------------

let starting = false;

// The camera takes a moment, and asks for permission the first time. The
// button that was pressed says so, and a second press doesn't start twice.
async function startSetup(useDemo, pressed = null) {
  if (starting) return;
  starting = true;
  const label = pressed?.textContent;
  if (pressed) {
    pressed.style.minWidth = `${pressed.offsetWidth}px`;
    pressed.textContent = 'Starting…';
    pressed.setAttribute('aria-busy', 'true');
  }
  try {
    await setUp(useDemo);
  } finally {
    starting = false;
    if (pressed) {
      pressed.textContent = label;
      pressed.style.minWidth = '';
      pressed.removeAttribute('aria-busy');
    }
  }
}

const NO_CAMERA = {
  NotAllowedError: 'Squarecast needs the camera. Allow it in your browser settings, then try again.',
  NotFoundError: 'No camera was found on this device. The demo board works without one.',
  NotReadableError: 'Another app is using the camera. Close it, then try again.',
};

function noCamera(err) {
  const e = $('home-error');
  e.textContent = NO_CAMERA[err?.name] || 'The camera did not start. Close other apps that use it, then try again.';
  e.hidden = false;
}

async function setUp(useDemo) {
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
    noCamera(err);
    return;
  }
  const video = $('video');
  video.srcObject = S.stream;
  const running = video.play().catch(() => {}).then(() => new Promise((r) => (video.readyState >= 2 ? r(true) : video.addEventListener('loadeddata', () => r(true), { once: true }))));
  const picture = await Promise.race([running, new Promise((r) => setTimeout(r, 10000, false))]);
  if (!picture) {
    S.demo?.stop();
    S.stream.getTracks().forEach((t) => t.stop());
    S.stream = S.demo = null;
    noCamera();
    return;
  }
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
    console.warn('Recognition stopped:', why);
    showAlert('Recognition keeps stopping. The moves so far are saved.', [['Try again', () => {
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

// The details form is used in two places: before (or during) a game, and
// on its own screen afterwards.
function fillDetails(headers = {}) {
  const form = $('details');
  form.reset();
  for (const el of form.elements) {
    el.readOnly = false;
    if (el.name !== 'Date') el.value = headers[el.name] || '';
  }
  form.Date.value = (headers.Date || pgnDate()).replace(/\./g, '-');
}

function readDetails() {
  const headers = {};
  for (const [k, v] of new FormData($('details')).entries()) if (String(v).trim()) headers[k] = String(v).trim();
  headers.Date = (headers.Date || pgnDate()).replace(/-/g, '.');
  if (headers.TimeControl) headers.TimeControl = timeControl(headers.TimeControl);
  return headers;
}

// People write 90+30 for minutes and seconds; PGN wants seconds in both.
function timeControl(text) {
  const m = /^(\d{1,3})(?:\s*\+\s*(\d{1,3}))?$/.exec(text);
  if (!m || Number(m[1]) >= 150) return text;
  return `${m[1] * 60}${m[2] ? `+${Number(m[2])}` : ''}`;
}

function toDetails() {
  if (S.resume) {
    startLive(S.resume.headers);
    return;
  }
  hideAlert();
  $('details-home').appendChild($('details'));
  fillDetails(S.game?.headers);
  $('to-live').textContent = S.game?.live ? 'Save' : 'Start';
  $('cast-hint').textContent = '';
  castChoices();
  step('step-details');
}

function backToLive() {
  step('step-live');
  renderGame();
}

function startLive(given) {
  let headers = given;
  let cast;
  if (!headers) {
    headers = readDetails();
    cast = chosenCast();
    if (cast && !(named(headers.White) && named(headers.Black))) {
      $('cast-hint').textContent = 'Lichess needs the names of both players for a broadcast.';
      return;
    }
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
  if (cast !== undefined) setCast(cast);
  saveGame();
  const overlay = $('overlay');
  overlay.replaceChildren();
  const g = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  g.setAttribute('class', 'live-grid');
  overlay.appendChild(g);
  S.liveGrid = g;
  S.arrows = document.createElementNS('http://www.w3.org/2000/svg', 'g');
  overlay.appendChild(S.arrows);
  drawGrid(g, S.corners);
  step('step-live');
  if (!board) board = new MiniBoard($('board-box'));
  renderGame();
  setStatus(S.state?.status || 'watching');
  showCast();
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
  showCast();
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
      onMismatch(ev.squares, ev.covered);
      break;
    case 'gameover':
      S.autoResult = ev;
      showAlert(ev.reason === 'checkmate' ? 'Checkmate.' : `Draw by ${ev.reason}.`, [['End game', () => endGame(ev.result)]], 'gameover');
      break;
    default:
      break;
  }
}

function onMismatch(squares, covered = false) {
  if (S.liveGrid && squares?.length) {
    const tint = new Array(64).fill(null);
    for (const sq of squares) tint[sq] = '#e5484d';
    drawGrid(S.liveGrid, S.corners, { tint });
  }
  showAlert(covered ? 'Most of the board is covered, or the phone has moved.' : 'The board doesn\'t match the record.', [['Fix the record', openFix], ['Mark the corners again', markAgain], ['Dismiss', hideAlert]], 'mismatch');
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
  S.game = { ...freshGame(old), live: true, corners: old.corners };
  await saveGame(old);
  if (S.recorder) stopTestRecording(true, old).then(startTestRecording);
  showCast();
  showAlert(old.broadcast
    ? 'New game. The last one is saved. Enter the names to broadcast this one.'
    : 'New game. The last one is saved under Games.', [['Edit names', toDetails], ['OK', hideAlert]], 'newgame');
}

// Live screen --------------------------------------------------------------

const STATUS = {
  calibrating: ['Checking the board', 'busy'],
  watching: ['Watching', 'ok'], // followed by whose move it is
  busy: ['Hand over the board', 'busy'],
  waiting: ['Waiting for the move to finish', 'busy'],
  asking: ['Needs you', 'ask'],
};

function setStatus(state) {
  const [text, kind] = STATUS[state] || [state, 'ok'];
  const turn = S.state?.turn && S.state.legal?.length ? `, ${S.state.turn === 'w' ? 'White' : 'Black'} to move` : '';
  $('status-text').textContent = state === 'watching' ? text + turn : text;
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
  moveRows(list, S.state.sans, { open: Boolean(S.ask && !['takeback', 'replace'].includes(S.ask.reason)) });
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
  showArrows(arrows);
  // A question about something further back has to say where that was.
  const sans = S.state?.sans || [];
  const n = sans.length;
  const after = ev.later && n ? `${Math.ceil(n / 2)}${n % 2 ? '.' : '...'} ${sans[n - 1]}` : '';
  let title = after ? `What was played after ${after}?` : 'Which move was played?';
  let text = 'Tap it. The colors match the arrows in the picture.';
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
    b.style.setProperty('--swatch', ARROW_COLORS[i % ARROW_COLORS.length]);
    b.textContent = o.kind === 'takeback' ? 'Yes, take it back' : o.kind === 'replace' ? `Make it ${o.san.join(' ')}` : o.san.join(' then ');
    b.onclick = () => answer(i);
    box.appendChild(b);
  });
  $('sheet-cancel').textContent = cancel;
  $('sheet-cancel').onclick = () => answer(null);
  $('sheet').classList.add('clear');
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
  $('sheet').classList.remove('clear');
  showArrows([]);
}

// The same arrows on the small board and on the camera picture.
function showArrows(moves) {
  board?.showArrows(moves);
  if (S.arrows && S.corners) drawArrows(S.arrows, S.corners, moves.map((m, i) => ({ ...m, color: ARROW_COLORS[i % ARROW_COLORS.length] })));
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

// Broadcasting -------------------------------------------------------------

const signedOut = () => Promise.reject(new LichessError('signin', 'Not signed in to Lichess.'));
const caster = new Broadcaster({
  push: (round, pgn) => (S.lichess ? pushGame(S.lichess.token, round, pgn) : signedOut()),
  onChange: onCast,
});
const casts = new Map(); // game id -> how its broadcast is doing

function cast(game) {
  if (!game.broadcast) return;
  const { pgn, moves } = broadcastPgn(game);
  caster.set(game.id, { round: game.broadcast.round, pgn, moves, sent: game.broadcast.sent });
}

async function onCast(id, status) {
  if (status.state !== 'sending') casts.set(id, status);
  if (S.game?.id === id) {
    showCast();
    if (!$('gameover').hidden) castLine($('over-cast'), S.game);
  }
  if (S.viewing?.id === id) castLine($('game-cast'), S.viewing);
  if (!status.pgn) return;
  // Remember what Lichess has, so nothing is sent twice after a restart.
  try {
    const g = S.game?.id === id ? S.game : S.viewing?.id === id ? S.viewing : await games.get(id);
    if (!g?.broadcast) return;
    g.broadcast.sent = status.pgn;
    if (g.stored) await games.put({ ...g });
  } catch {
    // Not saved: it is sent once more next time, which does no harm.
  }
}

// How the broadcast is doing, in words. Kinds: ok, wait, bad.
function castWords(game) {
  const s = casts.get(game.id);
  const held = game.live ? Math.min(game.broadcast.delay || 0, Math.ceil(game.sans.length / 2)) : 0;
  switch (s?.state) {
    case undefined:
      return game.broadcast.sent === broadcastPgn(game).pgn ? ['On Lichess, up to date', 'ok'] : ['Sending to Lichess', 'ok'];
    case 'sent':
      return [held ? `On Lichess, ${held} move${held === 1 ? '' : 's'} behind` : 'On Lichess, up to date', 'ok'];
    case 'short':
      return [`Lichess kept ${s.kept} of ${s.moves} half-moves. Check the game there.`, 'bad'];
    case 'offline':
      return ['No connection to Lichess. The moves are kept and sent when it is back.', 'wait'];
    case 'slow':
      return ['Lichess asked for a short break. The moves are kept and sent after it.', 'wait'];
    case 'signin':
      return ['Lichess has signed this phone out. The moves are kept. Sign in again under Settings after the game.', 'bad'];
    default:
      return [`Not on Lichess: ${s.message}`, 'bad'];
  }
}

function castLine(el, game, link = true) {
  el.hidden = !game?.broadcast;
  if (el.hidden) return;
  const [text, kind] = castWords(game);
  el.dataset.kind = kind;
  el.textContent = text;
  if (link && game.broadcast.url) {
    const a = document.createElement('a');
    a.href = game.broadcast.url;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'Open the broadcast';
    el.append(' ', a);
  }
}

// No link while recording: leaving the page would stop the camera.
const showCast = () => castLine($('cast'), S.game, false);

function setCast(choice) {
  const g = S.game;
  const old = g.broadcast;
  if (!choice) {
    if (old) caster.drop(g.id);
    casts.delete(g.id);
    g.broadcast = null;
    return;
  }
  const same = old && old.round === choice.round;
  if (!same) casts.delete(g.id);
  // Once Lichess has the game it is known by its id, so names may change.
  g.broadcast = same && old.sent ? { ...choice, tags: { GameId: old.tags?.GameId || gameId(g) }, sent: old.sent } : choice;
  S.lastRound = choice.round;
  S.settings.delay = choice.delay;
  settings.set('delay', choice.delay).catch(() => {});
}

// The next game at the same board. Names carry over for a rematch, but
// not when they would be shown to the world unchecked.
function freshGame(old) {
  const headers = { ...old.headers, Date: pgnDate() };
  if (old.broadcast) for (const k of ['White', 'Black', 'WhiteElo', 'BlackElo']) delete headers[k];
  return { id: Date.now(), startedAt: Date.now(), headers, sans: [], result: '*' };
}

const option = (value, text, chosen = false) => new Option(text, value, chosen, chosen);

// Rounds to choose from in the game details.
async function castChoices() {
  const box = $('cast-setup');
  box.hidden = !S.lichess;
  if (!S.lichess) return;
  const now = S.game?.broadcast;
  const select = $('cast-round');
  select.replaceChildren(option('', 'Off'));
  if (now) select.add(option(now.round, now.name, true));
  $('cast-delay').value = String(now ? now.delay : S.settings.delay);
  S.rounds = now ? [{ id: now.round, name: now.name, url: now.url }] : [];
  S.pairings = null;
  castRound();
  try {
    const rounds = await myRounds(S.lichess.token);
    S.rounds = [...S.rounds, ...rounds.filter((r) => r.id !== now?.round)];
    const chosen = select.value || (now ? '' : S.lastRound || '');
    select.replaceChildren(option('', 'Off'), ...S.rounds.map((r) => option(r.id, r.name, r.id === chosen)));
    if (!S.rounds.length) $('cast-hint').textContent = 'No open round found. Create a broadcast with a round on lichess.org first.';
    if (select.value && select.value !== now?.round) castRound();
  } catch (err) {
    $('cast-hint').textContent = err.kind === 'signin'
      ? 'Lichess has signed this phone out. Sign in again under Settings to broadcast.'
      : 'Lichess can\'t be reached. You can record now and turn the broadcast on later under Details.';
  }
}

// A round was picked: offer the games already in it.
async function castRound() {
  const id = $('cast-round').value;
  $('cast-delay-row').hidden = !id;
  $('cast-game-row').hidden = !id;
  $('cast-hint').textContent = '';
  const now = S.game?.broadcast;
  const pick = $('cast-game');
  S.pairings = null;
  pick.disabled = false;
  pick.replaceChildren(option('', 'Use the names above'));
  castGame();
  if (!id) return;
  if (now?.round === id && now.sent) {
    pick.replaceChildren(option('', 'This game'));
    pick.disabled = true;
    return;
  }
  try {
    const list = await roundGames(S.lichess.token, id);
    if ($('cast-round').value !== id) return;
    S.pairings = list;
    list.forEach(({ tags, started }, i) => pick.add(option(String(i), `${tags.Board ? `${tags.Board}: ` : ''}${tags.White} vs ${tags.Black}${started ? ' (started)' : ''}`)));
    const mine = now?.round === id && now.tags?.White ? list.findIndex((g) => g.tags.White === now.tags.White && g.tags.Black === now.tags.Black) : -1;
    if (mine >= 0) pick.value = String(mine);
    castGame();
  } catch {
    // Without the list the names can still be typed.
  }
}

// A game from the round fills in the details. Those Lichess goes by can't
// be edited then, or it would take this for another game.
function castGame() {
  const picked = S.pairings?.[$('cast-game').value]?.tags;
  const form = $('details');
  for (const k of ['White', 'Black', 'WhiteElo', 'BlackElo', 'Event', 'Round', 'Board']) {
    if (form[k].readOnly && !picked) form[k].value = '';
    if (picked) form[k].value = picked[k] || '';
    form[k].readOnly = Boolean(picked);
  }
}

function chosenCast() {
  const round = S.lichess && S.rounds?.find((r) => r.id === $('cast-round').value);
  if (!round) return null;
  return { round: round.id, name: round.name, url: round.url, delay: Number($('cast-delay').value), tags: { ...S.pairings?.[$('cast-game').value]?.tags } };
}

// Games Lichess doesn't have in full yet, from before the app was closed.
async function sendWaiting() {
  try {
    for (const g of await games.all()) if (g.broadcast && g.id !== S.game?.id) cast(g);
  } catch {
    // Storage blocked: nothing kept, nothing to send.
  }
}

// Signing in to Lichess leaves the page and comes back to it.
async function backFromLichess() {
  const { search, origin, pathname } = location;
  try {
    const got = await finishSignIn(search);
    if (!got) return;
    S.lichess = got;
    await settings.set('lichess', got).catch(() => {});
    toast(`Signed in to Lichess as ${got.user}`, 4000);
  } catch (err) {
    toast(err.kind === 'offline' ? 'Lichess did not answer. Try signing in again.' : err.message, 5000);
  }
  history.replaceState(history.state, '', origin + pathname);
  openSettings();
}

function showSignIn() {
  const b = $('lichess-sign');
  b.textContent = S.lichess ? 'Sign out' : 'Sign in';
  b.onclick = S.lichess ? leaveLichess : goToLichess;
  $('lichess-text').textContent = S.lichess
    ? `Signed in as ${S.lichess.user}. Pick a broadcast round when you enter the game details.`
    : 'Sign in to send games to your broadcast while they are played. Squarecast can then read and change your studies and broadcasts, and nothing else on your account.';
}

async function goToLichess() {
  try {
    location.href = await signInUrl(location.origin + location.pathname);
  } catch {
    toast('Signing in needs a secure (https) page and storage turned on.', 5000);
  }
}

async function leaveLichess() {
  const { token } = S.lichess;
  S.lichess = null;
  await settings.set('lichess', null).catch(() => {});
  showSignIn();
  try {
    await signOut(token);
    toast('Signed out');
  } catch {
    toast('Signed out here. Lichess could not be told; you can revoke access in your account there.', 6000);
  }
}

// Ending, export, library --------------------------------------------------

function pgnOf(game) {
  return formatPgn({ headers: game.headers, moves: game.sans, result: game.result || '*' });
}

async function saveGame(game = S.game) {
  if (!game || S.demo) return;
  cast(game);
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
    const n = Math.ceil(g.sans.length / 2);
    $('resume-text').textContent = `${h.White || 'White'} vs ${h.Black || 'Black'} was still being recorded, at move ${n}.`;
    $('resume-go').onclick = (e) => {
      S.resume = g;
      startSetup(false, e.currentTarget);
    };
    $('resume-no').onclick = async () => {
      const done = { ...g, live: false };
      await games.put(done);
      cast(done); // moves held back from viewers can go out now
      box.hidden = true;
      showHomeSheet();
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
  $('gameover-text').textContent = decided ? { '1-0': 'White won', '0-1': 'Black won', '1/2-1/2': 'Draw' }[g.result] : 'Choose the result';
  for (const b of document.querySelectorAll('[data-result]')) b.classList.toggle('chosen', b.dataset.result === g.result);
  drawSheet($('over-sheet'), g);
  castLine($('over-cast'), g);
  $('keep-going').hidden = !S.worker || Boolean(S.demo);
  const last = g.sans[g.sans.length - 1];
  $('trim').hidden = !last;
  $('trim').textContent = `Remove the last move, ${last}`;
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

// Names, details and the result can be put right afterwards.
function openEdit(game) {
  S.editing = { game, from: $('gameover').hidden ? 'game-view' : 'gameover', result: game.result };
  $('edit-home').appendChild($('details'));
  fillDetails(game.headers);
  chooseEditResult(game.result);
  show('edit');
}

function chooseEditResult(result) {
  S.editing.result = result;
  for (const b of document.querySelectorAll('[data-edit-result]')) b.classList.toggle('chosen', b.dataset.editResult === result);
}

async function saveEdit() {
  const { game, result } = S.editing;
  const headers = readDetails();
  if (game.broadcast && !(named(headers.White) && named(headers.Black))) {
    toast('This game is on a broadcast, so it needs both names.', 4000);
    return;
  }
  game.headers = headers;
  game.result = result;
  // Lichess knows the game by its id once it has it.
  if (game.broadcast?.sent) game.broadcast.tags = { GameId: game.broadcast.tags?.GameId || gameId(game) };
  await saveGame(game);
  closeEdit();
}

function closeEdit() {
  const { game, from } = S.editing;
  S.editing = null;
  if (from === 'gameover') showGameOver();
  else openGame(game.id);
}

// End game was tapped too early. The camera and the recognizer are still
// there, so go on where it stopped.
function keepGoing() {
  S.autoResult = null;
  S.game.result = '*';
  S.game.live = true;
  // Moves may have been trimmed here; the recognizer still has them all.
  S.game.sans = S.state?.sans || S.game.sans;
  saveGame();
  show('stage');
  step('step-live');
  screen.on();
  S.pump = new FramePump(S.source, S.worker, { fps: S.settings.fps });
  S.pump.start();
  renderGame();
  showCast();
}

// The home screen shows what comes out: the latest game, or a famous one
// before there is any.
const SAMPLE = {
  headers: { White: 'Paul Morphy', Black: 'Duke Karl, Count Isouard', Event: 'Paris Opera', Date: '1858' },
  sans: 'e4 e5 Nf3 d6 d4 Bg4 dxe5 Bxf3 Qxf3 dxe5 Bc4 Nf6 Qb3 Qe7 Nc3 c6 Bg5 b5 Nxb5 cxb5 Bxb5+ Nbd7 O-O-O Rd8 Rxd7 Rxd7 Rd1 Qe6 Bxd7+ Nxd7 Qb8+ Nxb8 Rd8#'.split(' '),
  result: '1-0',
};

async function showHomeSheet() {
  let game = SAMPLE;
  try {
    const mine = (await games.all()).filter((g) => g.sans?.length > 1 && !g.live).sort((a, b) => b.id - a.id)[0];
    if (mine) game = mine;
  } catch {
    // No storage, no games.
  }
  S.homeGame = game.id || null;
  const box = $('home-sheet');
  box.classList.toggle('mine', Boolean(game.id));
  drawSheet(box.querySelector('.paper'), game, { recent: 18 });
  box.querySelector('figcaption').textContent = game.id ? 'The last game you recorded' : 'What you get, shown with a famous game';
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
  S.game = freshGame(S.game);
  S.state = null;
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
  S.arrows = null;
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
    const line = (cls, text) => {
      const e = document.createElement('span');
      e.className = cls;
      e.textContent = text;
      b.appendChild(e);
    };
    const n = Math.ceil((g.sans || []).length / 2);
    line('players', `${h.White || 'White'} vs ${h.Black || 'Black'}`);
    line('score', finished(g) ? g.result.replace('1/2-1/2', '½-½') : '');
    line('muted', [(h.Date || '').replace(/\./g, '-'), `${n} move${n === 1 ? '' : 's'}`, h.Event].filter(Boolean).join(', '));
    b.onclick = () => openGame(g.id);
    li.appendChild(b);
    list.appendChild(li);
  }
  $('library-empty').hidden = shown.length > 0;
  $('library-empty').textContent = q ? 'No game matches that.' : 'Games you record are kept here, on this phone.';
  $('export-all').hidden = all.length === 0;
}

async function openGame(id) {
  const g = await games.get(id);
  if (!g) return;
  S.viewing = g;
  show('game-view');
  $('game-title').textContent = `${g.headers.White || 'White'} vs ${g.headers.Black || 'Black'}`;
  drawSheet($('game-sheet'), g);
  castLine($('game-cast'), g);
  recordingFiles(g.id, 'x').then((f) => ($('game-recording').hidden = f.length === 0)).catch(() => {});
}

async function openSettings() {
  show('settings');
  $('set-recording').checked = S.settings.recording;
  $('set-recording').disabled = !TestRecorder.supported;
  $('set-lock').checked = S.settings.lock;
  $('set-fps').value = String(S.settings.fps);
  showSignIn();
}

async function loadSettings() {
  try {
    S.settings.recording = await settings.get('recording', false);
    S.settings.lock = await settings.get('lock', false);
    S.settings.fps = await settings.get('fps', 10);
    S.settings.corners = await settings.get('corners', null);
    S.settings.delay = await settings.get('delay', 2);
    S.lichess = await settings.get('lichess', null);
  } catch {
    // Private mode or blocked storage: defaults.
  }
}

// Wiring -------------------------------------------------------------------

function wire() {
  $('start-camera').onclick = (e) => startSetup(false, e.currentTarget);
  $('start-demo').onclick = (e) => startSetup(true, e.currentTarget);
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
  $('edit-live').onclick = toDetails;
  $('cast-round').onchange = castRound;
  $('cast-game').onchange = castGame;
  $('over-edit').onclick = () => openEdit(S.game);
  $('game-edit').onclick = () => openEdit(S.viewing);
  $('edit-save').onclick = saveEdit;
  $('edit-cancel').onclick = closeEdit;
  for (const b of document.querySelectorAll('[data-edit-result]')) b.onclick = () => chooseEditResult(b.dataset.editResult);
  $('details').onsubmit = (e) => e.preventDefault();
  $('keep-going').onclick = keepGoing;
  $('home-sheet').onclick = () => S.homeGame && openGame(S.homeGame);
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
  $('search').oninput = () => {
    clearTimeout(S.searchTimer);
    S.searchTimer = setTimeout(renderLibrary, 120);
  };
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
    caster.drop(S.viewing.id);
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
persist();
offerResume();
showHomeSheet();
loadSettings().then(backFromLichess).then(sendWaiting);
window.addEventListener('online', () => caster.wake());
window.addEventListener('popstate', onBack);
document.addEventListener('visibilitychange', onReturn);
window.addEventListener('beforeunload', (e) => {
  if (recording() && !S.demo && S.game.sans.length) e.preventDefault();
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
