// Frame in, game events out. The same code runs in a browser worker and
// in Node (for the evaluation harness), so nothing here touches the DOM.

import { BoardWarp } from './warp.js';
import { MotionDetector } from './motion.js';
import { snapshot } from './features.js';
import { findShift, straighten } from './align.js';
import { Tracker } from './tracker.js';

const OFF = 0.06; // corners this many squares off are worth moving
const BUMPS = { most: 4, within: 20000 }; // then stop chasing a swinging camera

export class Pipeline {
  // corners: outer corners of the playing area in frame pixels, in the
  // order a1, h1, h8, a8.
  // moves: SANs already played, to pick a game up again.
  constructor({ corners, width, height, fen, moves, pxPerSquare = 20, motion = {}, tracker = {}, recheckMs = 1000 }) {
    this.size = { width, height, pxPerSquare };
    this.motionOptions = motion;
    this.#aim(corners);
    this.tracker = new Tracker(this.warp, { fen, moves, params: tracker });
    this.recheckMs = recheckMs;
    this.lastCheck = -Infinity;
    this.wasMoving = false;
    this.view = null;
    // Corners are tapped by hand, so the first look straightens them. In
    // the middle of a game there is no telling which squares are bare.
    this.snapFirst = this.tracker.standard && !(moves && moves.length);
    this.touched = false; // something moved since the camera was last checked
    this.bumps = [];
    // How far the board had already slipped, corner by corner, in the
    // tracker's reference picture. Slow sagging adds up here.
    this.slip = NOWHERE;
    this.seenSlip = NOWHERE;
  }

  #aim(corners) {
    this.warp = new BoardWarp({ corners, ...this.size });
    this.motion = new MotionDetector(this.warp, this.motionOptions);
  }

  processFrame(frame, t) {
    // A fresh view each frame: the motion detector keeps the last few.
    this.view = this.warp.apply(frame);
    const m = this.motion.push(this.view, t);
    if (m.moving) {
      this.lastCheck = -Infinity;
      this.touched = true;
      if (this.wasMoving) return [];
      this.wasMoving = true;
      return this.tracker.onMotion(t);
    }
    this.wasMoving = false;
    if (m.stillFor < this.motion.stillMs || t - this.lastCheck < this.recheckMs) return [];
    this.lastCheck = t;
    const snap = snapshot(this.warp, this.motion.average());
    const found = this.#checkCamera(snap, frame, t);
    if (found) return found;
    const ref = this.tracker.ref;
    const events = this.tracker.onStill(snap, t, m.lastMotion);
    if (this.tracker.ref !== ref) this.slip = this.seenSlip;
    return events;
  }

  // Before reading the board, make sure the marked corners are still on
  // it. If the phone was knocked, move them and look again.
  #checkCamera(snap, frame, t) {
    const { warp, tracker } = this;
    if (!tracker.calibrated) {
      if (!this.snapFirst) return null;
      this.snapFirst = false;
      const fit = straighten(warp.corners, this.size, (w) => snapshot(w, w.apply(frame)));
      if (!fit || fit.far < OFF || fit.far > 0.9) return null;
      return this.#moveTo(fit.corners, t, { snapped: true });
    }
    if (!this.touched) return null;
    this.touched = false;
    this.seenSlip = this.slip;
    const fit = findShift(warp, tracker.ref, snap);
    if (!fit || fit.match < 0.85) return null;
    const slip = fit.corners.map((c, i) => c.map((v, k) => v - warp.corners[i][k] + this.slip[i][k]));
    this.seenSlip = slip;
    const side = Math.hypot(...[0, 1].map((k) => warp.corners[1][k] - warp.corners[0][k])) / 8;
    if (Math.max(...slip.map((d) => Math.hypot(...d))) < OFF * side) return null;
    this.bumps = this.bumps.filter((b) => t - b < BUMPS.within);
    if (this.bumps.length >= BUMPS.most) return null;
    this.bumps.push(t);
    const corners = warp.corners.map((c, i) => c.map((v, k) => v + slip[i][k]));
    return this.#moveTo(this.#closer(corners, frame), t, { snapped: false });
  }

  // Seen through the old corners, the edges of the board may be cut off or
  // smeared. Look again through the new ones and take up what is left.
  #closer(corners, frame) {
    const warp = new BoardWarp({ corners, ...this.size });
    const fit = findShift(warp, this.tracker.ref, snapshot(warp, warp.apply(frame)));
    if (!fit || fit.match < 0.85 || fit.far > 0.2) return corners;
    return corners.map((c, i) => c.map((v, k) => v + fit.corners[i][k] - warp.corners[i][k] + this.slip[i][k]));
  }

  #moveTo(corners, t, how) {
    this.#aim(corners);
    this.tracker.moveTo(this.warp);
    this.lastCheck = -Infinity;
    this.touched = true;
    return [{ type: 'moved', t, corners, cut: this.warp.cutOff.some((x) => x), ...how }];
  }

  get chess() {
    return this.tracker.chess;
  }
}

const NOWHERE = [[0, 0], [0, 0], [0, 0], [0, 0]];
