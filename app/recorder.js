// Optional test recording (off unless turned on in settings). The camera
// video is saved on this phone alongside the game, so a game can later be
// replayed through the recognition code on a computer. Nothing is sent
// anywhere; the files leave the phone only if you share them.

import { recordings } from './store.js';

function pickType() {
  // avc3 allows the encoder to change its settings along the way; with
  // avc1 Chrome gives up on the recording when that happens.
  for (const t of ['video/mp4;codecs=avc3', 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(t)) return t;
  }
  return '';
}

export class TestRecorder {
  constructor(stream, gameId) {
    this.stream = stream;
    this.gameId = gameId;
    this.type = pickType();
    this.recorder = null;
    this.events = [];
    this.saved = Promise.resolve();
    this.failed = false;
  }

  static get supported() {
    return Boolean(window.MediaRecorder) && pickType() !== '';
  }

  // meta: { corners (fractions, a1 h1 h8 a8), pgn } saved next to the video.
  async start(meta) {
    this.startedAt = Date.now();
    this.meta = meta;
    await recordings.remove(this.gameId);
    await this.#saveDetails();
    this.recorder = new MediaRecorder(this.stream, {
      mimeType: this.type,
      videoBitsPerSecond: 1_500_000,
      // Some browsers hold the video back until the next full picture.
      videoKeyFrameIntervalDuration: 5000,
    });
    // Every few seconds of video go straight to storage, so a long game
    // doesn't fill the memory and a crash loses little.
    let n = 0;
    this.recorder.ondataavailable = (e) => {
      if (!e.data || !e.data.size) return;
      const k = n++;
      this.saved = this.saved.then(() => recordings.addChunk(this.gameId, k, e.data)).catch(() => (this.failed = true));
    };
    this.recorder.onerror = () => (this.failed = true);
    this.recorder.start(5000);
  }

  log(event) {
    this.events.push({ ms: Date.now() - this.startedAt, ...event });
  }

  // Bring the details saved with the video up to date.
  update(meta) {
    this.meta = { ...this.meta, ...meta };
    this.saved = this.saved.then(() => this.#saveDetails()).catch(() => (this.failed = true));
  }

  #saveDetails() {
    return recordings.put({
      id: this.gameId,
      type: this.type.split(';')[0],
      startedAt: this.startedAt,
      meta: { ...this.meta, events: this.events },
    });
  }

  async stop(meta) {
    await this.#end();
    this.update(meta);
    await this.saved;
  }

  // Stop and throw the recording away.
  async discard() {
    await this.#end();
    await this.saved;
    await recordings.remove(this.gameId);
  }

  // The camera going away stops the recorder by itself.
  async #end() {
    if (!this.recorder || this.recorder.state === 'inactive') return;
    await new Promise((resolve) => {
      this.recorder.onstop = resolve;
      this.recorder.stop();
    });
  }
}

// The video plus a small JSON file the evaluation harness reads.
export async function recordingFiles(gameId, baseName) {
  const rec = await recordings.get(gameId);
  if (!rec) return [];
  const video = rec.blob || new Blob(await recordings.chunks(gameId), { type: rec.type });
  if (!video.size) return [];
  const ext = rec.type.includes('mp4') ? 'mp4' : 'webm';
  return [
    new File([video], `${baseName}.${ext}`, { type: rec.type }),
    new File([JSON.stringify(rec.meta, null, 2)], `${baseName}.json`, { type: 'application/json' }),
  ];
}
