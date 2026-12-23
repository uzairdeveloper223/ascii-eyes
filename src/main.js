// EYES — ASCII FIELD
// Flow: load clip -> present a local render pass over every frame ->
// scatter particles -> assemble the landscape ASCII portrait -> play the clip ->
// melt back into particles and loop.

import {
  GRID_COLUMNS,
  TONE,
  drawScanPreview,
  gridRowsFor,
  normalizeRotation,
  resolveRotation,
  rotatedSize,
} from "./ascii.js";
import { ensureMetadata, sampleVideo } from "./frame-sampler.js";
import { sampleWithWebCodecs, supportsWebCodecs } from "./webcodecs-sampler.js";
import { AsciiRenderer } from "./renderer.js";
import { buildLocalKit, saveBlob } from "./kit.js";

const PLAYBACK_FPS = 30;
const INTRO_FULL = { driftMs: 2000, assembleMs: 3100 };
const INTRO_LOOP = { driftMs: 850, assembleMs: 2500 };

// How the scan screen is paced. The decode itself runs as fast as the machine
// allows; the on-screen pass advances at this rate and waits if decode lags, so
// the progress readout is always smooth and recordable.
const SCAN_PACE_MS = 7200;
const SCAN_HOLD_MS = 450;
const SCAN_FADE_MS = 750;
const SCAN_LOG_LINES = 6;
const SCAN_LOG_CHUNK = 36;

const query = new URLSearchParams(window.location.search);
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const queryMs = (name, fallback, min, max) => {
  const raw = Number(query.get(name));
  return Number.isFinite(raw) && query.has(name) ? clamp(raw, min, max) : fallback;
};

// Optional URL overrides (used by the launcher and for quick previews):
// ?sound=1, ?pace=7200, ?drift=2000, ?assemble=3100
const SETTINGS = {
  sound: query.get("sound") === "1",
  scanPaceMs: queryMs("pace", SCAN_PACE_MS, 600, 30000),
  driftMs: queryMs("drift", INTRO_FULL.driftMs, 100, 30000),
  assembleMs: queryMs("assemble", INTRO_FULL.assembleMs, 100, 30000),
  holdMs: queryMs("hold", SCAN_HOLD_MS, 50, 15000),
  loop: query.get("loop") === "1",
  // ?handoff=1: the terminal prelude already played the scan, so decode quietly
  // and jump straight into the scatter -> assemble intro.
  handoff: query.get("handoff") === "1",
  // ?clip=eyes.mp4: auto-load a clip served next to the page (local launcher).
  // Without it the page opens on the landing screen so anyone can drop a file.
  clip: (query.get("clip") || "").trim(),
  // ?rotate=auto|0|90|180|270: starting orientation (degrees CCW). "auto"
  // turns portrait clips 90° CCW into landscape and leaves the rest as-is.
  rotate: normalizeRotation(query.get("rotate")),
};

// A chosen clip lives only in this tab as an object URL; it is never uploaded.
const MAX_CLIP_BYTES = 400 * 1024 * 1024;

const $ = (selector) => document.querySelector(selector);
const dom = {
  body: document.body,
  canvas: $("#stage"),
  video: $("#source"),
  scan: $("#scan"),
  scanPreview: $("#scan-preview"),
  scanCount: $("#scan-count"),
  scanTotal: $("#scan-total"),
  scanPct: $("#scan-pct"),
  scanKicker: $("#scan-kicker"),
  scanGrid: $("#scan-grid"),
  scanGlyphs: $("#scan-glyphs"),
  scanElapsed: $("#scan-elapsed"),
  scanStep: $("#scan-step"),
  scanBar: $("#scan-bar"),
  scanBarNote: $("#scan-bar-note"),
  scanProgress: $("#scan-progress"),
  scanLog: $("#scan-log"),
  scanRes: $("#scan-res"),
  scanFile: $("#scan-file"),
  scanDims: $("#scan-dims"),
  scanRotateTag: $("#scan-rotate-tag"),
  orientButtons: Array.from(document.querySelectorAll("[data-rotate]")),
  orientResolved: $("#orient-resolved"),
  landing: $("#landing"),
  drop: $("#drop"),
  dropIdle: $("#drop-idle"),
  dropPicked: $("#drop-picked"),
  fileInput: $("#file-input"),
  pickedName: $("#picked-name"),
  pickedInfo: $("#picked-info"),
  landingError: $("#landing-error"),
  btnChoose: $("#btn-choose"),
  btnRender: $("#btn-render"),
  btnDownloadKit: $("#btn-download-kit"),
  btnChange: $("#btn-change"),
  btnNew: $("#btn-new"),
  statusText: $("#status-text"),
  hint: $("#hint"),
  metaGrid: $("#meta-grid"),
  metaGlyphs: $("#meta-glyphs"),
  controls: $("#controls"),
  btnPlay: $("#btn-play"),
  btnReplay: $("#btn-replay"),
  btnInvert: $("#btn-invert"),
  btnSound: $("#btn-sound"),
  fatal: $("#fatal"),
  fatalMessage: $("#fatal-message"),
  fatalRetry: $("#fatal-retry"),
  themeColor: $('meta[name="theme-color"]'),
};

/** Mutable render state read by the WebGL renderer each frame. */
const state = {
  time: 0,
  scatterTime: 0,
  morph: 0,
  frame: 0,
  mouseX: -9999,
  mouseY: -9999,
  mouseStrength: 0,
  paper: 0,
};

/** State for the local scan pass. */
const scanState = {
  decoded: 0,
  total: 0,
  lumaFrames: [],
  result: null,
  error: null,
  done: false,
  shown: 0,
  startedAt: 0,
  mode: "webcodecs",
  log: [],
  lastBucket: 0,
  bufferLogged: false,
  cols: 0,
  rows: 0,
  rotation: 90,
};

let renderer = null;
let mode = "boot"; // boot | intro | live
let uiPhase = "";
let media = null;
/**
 * The active clip: { file, url, name, isObjectUrl, rotation, meta }.
 * `file` is the user's picked File (null for the launcher's own ?clip= file).
 * `rotation` is the orientation preference ("auto" | "0" | "90" | "180" | "270").
 * `meta` is { width, height, duration } once the clip's metadata has been probed.
 */
let clip = null;
let introStart = 0;
let driftMs = SETTINGS.driftMs;
let assembleMs = SETTINGS.assembleMs;
let lastFrameTime = 0;
let paperTarget = 0;
let soundOn = SETTINGS.sound;
let metadataReady = false;
let loopRunning = false;
let playToken = 0;
let bootGen = 0;
let loopTimer = 0;

const pointer = { x: -9999, y: -9999, strength: 0, target: 0 };

/* -------------------------------------------------------------------------- */
/* Phase + UI sync                                                            */
/* -------------------------------------------------------------------------- */

const PHASE_COPY = {
  boot: { status: "BOOTING", hint: "" },
  scanning: { status: "LOCAL RENDER", hint: "" },
  drifting: {
    status: "SCATTERED",
    hint: "DRIFTING · MOVE CURSOR TO DISTURB",
  },
  assembling: {
    status: "ASSEMBLING",
    hint: "ASSEMBLING · MOVE CURSOR TO DISTURB",
  },
  playing: {
    status: "PLAYING · LOCAL RENDER",
    hint: "MOVE CURSOR TO DISTURB · SPACE PAUSE · R REPLAY · S RE-RENDER",
  },
  paused: {
    status: "PAUSED",
    hint: "PAUSED · SPACE TO RESUME · R TO REPLAY · S TO RE-RENDER",
  },
};

function setPhase(phase) {
  if (phase === uiPhase) return;
  uiPhase = phase;
  dom.body.dataset.phase = phase;
  dom.statusText.textContent = PHASE_COPY[phase].status;
  dom.hint.textContent = PHASE_COPY[phase].hint;

  const live = phase === "playing" || phase === "paused";
  dom.btnPlay.disabled = !live;
  dom.btnPlay.textContent = phase === "paused" ? "PLAY" : "PAUSE";
}

function updateSoundButton() {
  dom.btnSound.setAttribute("aria-pressed", String(soundOn));
  dom.btnSound.textContent = soundOn ? "SOUND ON" : "SOUND OFF";
}

function updateInvertButton() {
  dom.btnInvert.setAttribute("aria-pressed", String(paperTarget === 1));
  dom.body.classList.toggle("is-paper", paperTarget === 1);
  dom.themeColor?.setAttribute("content", paperTarget === 1 ? "#edeae2" : "#050505");
}

/* -------------------------------------------------------------------------- */
/* Playback + intro timeline                                                  */
/* -------------------------------------------------------------------------- */

function requestPlayback() {
  const token = ++playToken;
  dom.video.muted = !soundOn;

  const attempt = dom.video.play();
  if (!attempt || typeof attempt.catch !== "function") return;

  attempt
    .then(() => {
      if (token === playToken && mode === "live") setPhase("playing");
    })
    .catch(() => {
      if (token !== playToken) return;
      // Unmuted autoplay was blocked: drop to muted so the visual still plays.
      if (!dom.video.muted) {
        soundOn = false;
        updateSoundButton();
        dom.video.muted = true;
        dom.video
          .play()
          .then(() => {
            if (token === playToken && mode === "live") setPhase("playing");
          })
          .catch(() => {
            if (token === playToken && mode === "live") setPhase("paused");
          });
        return;
      }
      if (mode === "live") setPhase("paused");
    });
}

function enterLive() {
  // Handoff mode starts drifting before the frame decode finishes; if assembly
  // is already done, hold the formed field until the real frames arrive.
  if (!media) return;
  mode = "live";
  state.morph = 1;
  state.scatterTime = 10;
  setPhase("playing");
  requestPlayback();
}

function startIntro({ quick = false } = {}) {
  playToken += 1; // cancels any pending autoplay fallback from a previous run
  const timing = quick
    ? INTRO_LOOP
    : { driftMs: SETTINGS.driftMs, assembleMs: SETTINGS.assembleMs };
  driftMs = timing.driftMs;
  assembleMs = timing.assembleMs;

  dom.video.pause();
  mode = "intro";
  introStart = performance.now();
  state.scatterTime = 0;
  state.morph = 0;
  state.frame = 0;

  // Rewind the hidden clip so live playback starts at frame 0 when assembly ends.
  try {
    dom.video.currentTime = 0;
  } catch {
    /* metadata not ready yet; the scan completes before startIntro is called */
  }

  setPhase("drifting");
}

function togglePlay() {
  if (mode !== "live") return;
  if (dom.video.paused || dom.video.ended) {
    requestPlayback();
  } else {
    playToken += 1;
    dom.video.pause();
    setPhase("paused");
  }
}

dom.video.addEventListener("ended", () => {
  if (mode !== "live") return;
  // Melt back into the field, then re-form before looping.
  startIntro({ quick: true });
});

/* -------------------------------------------------------------------------- */
/* Render loop                                                                */
/* -------------------------------------------------------------------------- */

function updateIntro(now) {
  const elapsed = now - introStart;
  state.scatterTime = elapsed / 1000;

  if (elapsed < driftMs) {
    state.morph = 0;
    setPhase("drifting");
  } else if (elapsed < driftMs + assembleMs) {
    state.morph = (elapsed - driftMs) / assembleMs;
    setPhase("assembling");
  } else {
    enterLive();
  }
}

function updateLive() {
  const video = dom.video;
  state.scatterTime = 10;
  state.morph = 1;
  const frame = Math.floor((video.currentTime + 0.0005) * media.fps);
  state.frame = Math.min(media.frameCount - 1, Math.max(0, frame));
  setPhase(video.paused ? "paused" : "playing");
}

function frame(now) {
  requestAnimationFrame(frame);
  if (!renderer || !renderer.ready) return;

  const dt = Math.min(0.05, Math.max(0, (now - lastFrameTime) / 1000));
  lastFrameTime = now;
  state.time = now / 1000;

  if (mode === "intro") updateIntro(now);
  else if (mode === "live") updateLive();

  // Smooth cursor force + theme cross-fade.
  const ease = 1 - Math.exp(-dt * 9);
  pointer.strength += (pointer.target - pointer.strength) * ease;
  state.mouseStrength = pointer.strength;
  state.mouseX = pointer.x;
  state.mouseY = pointer.y;

  state.paper += (paperTarget - state.paper) * (1 - Math.exp(-dt * 5.5));
  if (Math.abs(paperTarget - state.paper) < 0.001) state.paper = paperTarget;

  if (!metadataReady) return;
  renderer.draw(state);
}

function startRenderLoop() {
  if (loopRunning) return;
  loopRunning = true;
  lastFrameTime = performance.now();
  requestAnimationFrame(frame);
}

function resize() {
  if (!renderer) return;
  const width = dom.canvas.clientWidth || window.innerWidth;
  const height = dom.canvas.clientHeight || window.innerHeight;
  renderer.resize(width, height, window.devicePixelRatio || 1);
}

/* -------------------------------------------------------------------------- */
/* Scan terminal                                                              */
/* -------------------------------------------------------------------------- */

function padCount(value, length = 3) {
  return String(value).padStart(length, "0");
}

function pushScanLog(text) {
  scanState.log.push(text);
  while (scanState.log.length > SCAN_LOG_LINES) scanState.log.shift();

  const fragment = document.createDocumentFragment();
  for (const line of scanState.log) {
    const item = document.createElement("li");
    item.textContent = line;
    fragment.appendChild(item);
  }
  dom.scanLog.replaceChildren(fragment);
}

function resetScanUi(total = 0) {
  dom.scan.hidden = false;
  dom.scan.classList.remove("is-leaving", "is-complete");
  dom.scanKicker.textContent = "LOCAL RENDER IN PROGRESS";
  dom.scanCount.textContent = padCount(0);
  dom.scanTotal.textContent = padCount(total);
  dom.scanPct.textContent = "0.0";
  dom.scanElapsed.textContent = "0.0s";
  dom.scanStep.textContent = "LOADING";
  dom.scanBar.style.transform = "scaleX(0)";
  dom.scanProgress.setAttribute("aria-valuenow", "0");
  dom.scanBarNote.textContent = "READING VIDEO";
  dom.scanLog.replaceChildren();

  const preview = dom.scanPreview.getContext("2d");
  if (preview) {
    preview.fillStyle = "#050505";
    preview.fillRect(0, 0, dom.scanPreview.width, dom.scanPreview.height);
  }
}

function drawScanFrame(shown) {
  const total = scanState.total;
  if (!total || shown <= 0) return;
  const index = Math.min(total - 1, shown - 1);
  const luma = scanState.lumaFrames[index];
  if (!luma) return;
  drawScanPreview(
    dom.scanPreview,
    luma,
    scanState.cols,
    scanState.rows,
    dom.scanPreview.width,
    dom.scanPreview.height
  );
}

function updateScanReadout(shown, now) {
  const total = scanState.total;
  if (!total) return;
  const ratio = Math.min(1, shown / total);
  const elapsed = Math.max(0, (now - scanState.startedAt) / 1000);

  dom.scanCount.textContent = padCount(shown);
  dom.scanPct.textContent = (ratio * 100).toFixed(1);
  dom.scanBar.style.transform = `scaleX(${ratio})`;
  dom.scanProgress.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
  dom.scanElapsed.textContent = `${elapsed.toFixed(1)}s`;

  if (shown >= total) {
    dom.scanStep.textContent = "COMPLETE";
    dom.scanBarNote.textContent = "ALL FRAMES MAPPED";
  } else {
    dom.scanStep.textContent =
      scanState.decoded > shown || scanState.done ? "MAPPING" : "READING";
    dom.scanBarNote.textContent = `FRAME ${padCount(shown)} OF ${padCount(total)}`;
  }
}

function maybeScanLog(shown) {
  const total = scanState.total;
  if (!total) return;

  if (shown > 0 && shown < total) {
    const bucket = Math.floor(shown / SCAN_LOG_CHUNK);
    if (bucket > scanState.lastBucket) {
      scanState.lastBucket = bucket;
      const first = (bucket - 1) * SCAN_LOG_CHUNK + 1;
      const last = Math.min(bucket * SCAN_LOG_CHUNK, total);
      const pct = ((last / total) * 100).toFixed(1);
      pushScanLog(`map cells ${padCount(first)}–${padCount(last)} · ${pct}% · ok`);
    }
  }

  if (!scanState.bufferLogged && scanState.decoded >= total) {
    scanState.bufferLogged = true;
    pushScanLog(`frame buffer full · ${total} frames · ok`);
  }
}

/**
 * Animate the scan progress over SETTINGS.scanPaceMs. Frames are drawn from the
 * decoded buffer as the readout advances, and the progress stalls (rather than
 * overshooting) if local decoding falls behind.
 */
function presentScan(gen) {
  const s = scanState;
  return new Promise((resolve) => {
    let last = performance.now();
    let lastShown = -1;
    s.startedAt = last;

    const tick = (now) => {
      const dt = Math.min(120, Math.max(0, now - last));
      last = now;

      if (gen !== bootGen) {
        resolve();
        return;
      }
      if (s.error) {
        resolve();
        return;
      }

      const total = s.total;
      if (!total) {
        requestAnimationFrame(tick);
        return;
      }

      const rate = total / SETTINGS.scanPaceMs; // frames per millisecond
      const target = Math.min(s.decoded, total);
      s.shown = Math.min(target, s.shown + dt * rate);
      const shown = Math.min(total, Math.floor(s.shown));

      if (shown !== lastShown) {
        lastShown = shown;
        drawScanFrame(shown);
        updateScanReadout(shown, now);
        maybeScanLog(shown);
      } else if (shown < total) {
        dom.scanElapsed.textContent = `${Math.max(0, (now - s.startedAt) / 1000).toFixed(1)}s`;
      }

      if (shown >= total && s.done) {
        resolve();
        return;
      }
      requestAnimationFrame(tick);
    };

    requestAnimationFrame(tick);
  });
}

/**
 * Neutral single-frame stand-in used in handoff mode so the scatter can begin
 * on the first paint. Its glyphs are only placeholders until the decode swaps
 * in the real frame atlas a moment later.
 */
function placeholderFrames(cols, rows, frameCount) {
  return {
    cols,
    rows,
    fps: PLAYBACK_FPS,
    frameCount,
    duration: dom.video.duration || 0,
    videoWidth: dom.video.videoWidth,
    videoHeight: dom.video.videoHeight,
    data: new Uint8Array(cols * rows).fill(128),
  };
}

/** Resolve as soon as the background decode finishes (or a newer boot takes over). */
function waitForDecode(gen) {
  return new Promise((resolve) => {
    const check = () => {
      if (gen !== bootGen || scanState.done) {
        resolve();
        return;
      }
      setTimeout(check, 25);
    };
    check();
  });
}

function startDecode({ gen, url, cols, rows, frameCount, rotation }) {
  const s = scanState;
  s.decoded = 0;
  s.lumaFrames = new Array(frameCount);
  s.done = false;
  s.error = null;
  s.mode = supportsWebCodecs() ? "webcodecs" : "seeks";

  const onProgress = ({ frame, frameCount: total, luma }) => {
    if (gen !== bootGen) return; // a newer scan has taken over
    s.total = total;
    s.lumaFrames[frame] = luma.slice();
    s.decoded = Math.max(s.decoded, frame + 1);
  };

  const run = async () => {
    if (supportsWebCodecs()) {
      try {
        return await sampleWithWebCodecs({
          url,
          cols,
          rows,
          fps: PLAYBACK_FPS,
          rotation,
          onProgress,
        });
      } catch (fastError) {
        if (gen !== bootGen) throw fastError;
        console.warn("Fast scan unavailable, falling back to video seeks:", fastError);
        s.mode = "seeks";
        s.decoded = 0;
        s.lumaFrames = new Array(frameCount);
        pushScanLog("fast decoder n/a · using video seeks");
      }
    }
    return sampleVideo({
      video: dom.video,
      cols,
      rows,
      fps: PLAYBACK_FPS,
      rotation,
      onProgress,
    });
  };

  run().then(
    (frames) => {
      if (gen !== bootGen) return;
      s.result = frames;
      s.done = true;
    },
    (error) => {
      if (gen !== bootGen) return;
      s.error = error;
      s.done = true;
    }
  );
}

/* -------------------------------------------------------------------------- */
/* Clip selection + landing                                                   */
/* -------------------------------------------------------------------------- */

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function setLandingError(message) {
  dom.landingError.textContent = message || "";
  dom.landingError.hidden = !message;
}

/* --- orientation ----------------------------------------------------------- */

/** Short feed-tag text for an actual rotation in degrees CCW. */
function rotationTag(rotation) {
  if (rotation === 90) return "ROTATE 90° CCW";
  if (rotation === 180) return "ROTATE 180°";
  if (rotation === 270) return "ROTATE 90° CW";
  return "NO ROTATION";
}

/** Log line describing how the clip is oriented before sampling. */
function rotationLog(rotation, width, height) {
  const { width: outW, height: outH } = rotatedSize(width, height, rotation);
  const shape = outH > outW ? "portrait" : outW > outH ? "landscape" : "square";
  const action =
    rotation === 90
      ? "rotate 90° ccw"
      : rotation === 180
        ? "rotate 180°"
        : rotation === 270
          ? "rotate 90° cw"
          : "keep orientation";
  return `${action} → ${outW}×${outH} ${shape}`;
}

/** The choice with the rotation "auto" would pick spelled out, e.g. "90° CCW". */
function autoRotationText(width, height) {
  const resolved = resolveRotation("auto", width, height);
  const shape = height > width ? "portrait" : width > height ? "landscape" : "square";
  const action =
    resolved === 90 ? "rotates 90° CCW" : resolved === 180 ? "rotates 180°" : resolved === 270 ? "rotates 90° CW" : "stays as-is";
  return `${shape} ${width}×${height} → auto ${action}`;
}

/** Paint the orientation segmented control for the currently selected clip. */
function updateOrientationUi() {
  const pref = clip?.rotation || "auto";
  for (const button of dom.orientButtons) {
    button.setAttribute("aria-pressed", String(button.dataset.rotate === pref));
  }
  if (!dom.orientResolved) return;
  const meta = clip?.meta;
  if (!meta) {
    dom.orientResolved.textContent = pref === "auto"
      ? "Portrait clips turn 90° CCW into landscape; landscape clips stay as they are."
      : `Clips are rotated ${pref === "270" ? "90° clockwise" : `${pref}° counter-clockwise`} before rendering.`;
    return;
  }
  const rotation = resolveRotation(pref, meta.width, meta.height);
  const { width, height } = rotatedSize(meta.width, meta.height, rotation);
  const shape = height > width ? "portrait" : width > height ? "landscape" : "square";
  dom.orientResolved.textContent =
    pref === "auto"
      ? `Auto: ${autoRotationText(meta.width, meta.height)} · ${rotationTag(rotation).toLowerCase()}`
      : `${rotationTag(rotation)} · ${width}×${height} ${shape}`;
}

for (const button of dom.orientButtons) {
  button.addEventListener("click", () => {
    if (!clip) return;
    clip.rotation = normalizeRotation(button.dataset.rotate);
    updateOrientationUi();
  });
}

/** Read a picked clip's dimensions/duration without decoding it. */
function probeClipMeta(target) {
  return new Promise((resolve) => {
    const probe = document.createElement("video");
    probe.preload = "metadata";
    probe.muted = true;
    let settled = false;
    const finish = (meta) => {
      if (settled) return;
      settled = true;
      probe.removeAttribute("src");
      probe.load();
      resolve(meta);
    };
    probe.addEventListener("loadedmetadata", () => {
      finish({
        width: probe.videoWidth,
        height: probe.videoHeight,
        duration: Number.isFinite(probe.duration) ? probe.duration : 0,
      });
    });
    probe.addEventListener("error", () => finish(null));
    window.setTimeout(() => finish(null), 8000);
    probe.src = target.url;
  });
}

function releaseClip() {
  if (clip?.isObjectUrl && clip.url) URL.revokeObjectURL(clip.url);
  clip = null;
}

/** The clip served next to the page by the local launcher (?clip=eyes.mp4). */
function libraryClip() {
  return {
    file: null,
    url: new URL(SETTINGS.clip, document.baseURI).href,
    name: SETTINGS.clip.split("/").pop() || SETTINGS.clip,
    isObjectUrl: false,
    rotation: SETTINGS.rotate,
    meta: null,
  };
}

function renderLanding() {
  const picked = Boolean(clip);
  dom.dropIdle.hidden = picked;
  dom.dropPicked.hidden = !picked;
}

const KIT_LABEL = "DOWNLOAD LOCAL KIT (.ZIP)";
let kitBusy = false;

function resetKitButton() {
  dom.btnDownloadKit.disabled = false;
  dom.btnDownloadKit.textContent = KIT_LABEL;
}

/** A user-picked File becomes the active clip (object URL, never uploaded). */
function selectFile(file) {
  setLandingError("");
  if (!file) return;

  const looksLikeVideo =
    (file.type && file.type.startsWith("video/")) ||
    /\.(mp4|m4v|mov|webm|ogv|mkv)$/i.test(file.name);
  if (!looksLikeVideo) {
    setLandingError(`"${file.name}" is not a video file. Pick an MP4, WebM or MOV clip.`);
    return;
  }
  if (file.size > MAX_CLIP_BYTES) {
    setLandingError(
      `"${file.name}" is ${formatBytes(file.size)}. Clips up to 400 MB work — trim or compress it first.`
    );
    return;
  }

  releaseClip();
  clip = {
    file,
    url: URL.createObjectURL(file),
    name: file.name,
    isObjectUrl: true,
    rotation: "auto",
    meta: null,
  };
  dom.pickedName.textContent = file.name;
  dom.pickedInfo.textContent = `${formatBytes(file.size)} · stays on this device`;
  resetKitButton();
  dom.btnNew.hidden = false;
  updateOrientationUi();
  renderLanding();

  // Read the clip's dimensions so the orientation control can say what "auto"
  // resolves to before anything is decoded.
  const target = clip;
  probeClipMeta(target).then((meta) => {
    if (clip !== target || !meta) return;
    target.meta = meta;
    const duration = meta.duration
      ? `${Math.floor(meta.duration / 60)}:${String(Math.floor(meta.duration % 60)).padStart(2, "0")}`
      : "";
    dom.pickedInfo.textContent = [
      formatBytes(file.size),
      meta.width && meta.height ? `${meta.width}×${meta.height}` : "",
      duration,
      "stays on this device",
    ]
      .filter(Boolean)
      .join(" · ");
    updateOrientationUi();
  });
}

function openLanding() {
  // Cancel whatever is running and return to the picker, keeping the chosen file.
  bootGen += 1;
  window.clearTimeout(loopTimer);
  playToken += 1;
  dom.video.pause();
  mode = "boot";
  metadataReady = false;
  uiPhase = "idle";
  dom.body.dataset.phase = "idle";
  dom.body.classList.remove("is-ready");
  dom.fatal.hidden = true;
  dom.scan.classList.add("is-leaving");
  dom.scan.hidden = true;
  pointer.target = 0;
  pointer.strength = 0;
  setLandingError("");
  resetKitButton();
  updateOrientationUi();
  renderLanding();
  dom.landing.hidden = false;
}

async function downloadKit() {
  const file = clip?.file;
  if (!file || kitBusy) return;
  kitBusy = true;
  setLandingError("");
  dom.btnDownloadKit.disabled = true;
  dom.btnDownloadKit.textContent = "BUILDING KIT… 0%";
  try {
    const { blob, filename } = await buildLocalKit(file, {
      rotation: clip.rotation,
      meta: clip.meta,
      onProgress: (ratio) => {
        dom.btnDownloadKit.textContent = `BUILDING KIT… ${Math.round(ratio * 100)}%`;
      },
    });
    saveBlob(blob, filename);
    dom.btnDownloadKit.textContent = "DOWNLOADED · GET IT AGAIN";
  } catch (error) {
    console.error(error);
    setLandingError(`Could not build the local kit: ${error?.message || error}`);
    dom.btnDownloadKit.textContent = KIT_LABEL;
  } finally {
    kitBusy = false;
    dom.btnDownloadKit.disabled = false;
  }
}

function pickFile() {
  dom.fileInput.value = "";
  dom.fileInput.click();
}

dom.btnChoose.addEventListener("click", pickFile);
dom.btnChange.addEventListener("click", pickFile);
dom.btnRender.addEventListener("click", () => {
  if (clip && !kitBusy) boot();
});
dom.btnDownloadKit.addEventListener("click", downloadKit);
dom.btnNew.addEventListener("click", () => {
  if (clip?.file) openLanding();
});
dom.fileInput.addEventListener("change", () => {
  selectFile(dom.fileInput.files?.[0] || null);
});

// Drag and drop anywhere on the landing screen. Always swallow file drops so
// the browser never navigates away to the dropped video.
const hasDroppedFiles = (event) => Array.from(event.dataTransfer?.types || []).includes("Files");
let dragDepth = 0;

window.addEventListener("dragenter", (event) => {
  if (dom.landing.hidden || !hasDroppedFiles(event)) return;
  event.preventDefault();
  dragDepth += 1;
  dom.drop.classList.add("is-dragging");
});
window.addEventListener("dragover", (event) => {
  if (!hasDroppedFiles(event)) return;
  event.preventDefault();
  if (dom.landing.hidden) return;
  event.dataTransfer.dropEffect = "copy";
});
window.addEventListener("dragleave", (event) => {
  if (dom.landing.hidden || !hasDroppedFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dom.drop.classList.remove("is-dragging");
});
window.addEventListener("drop", (event) => {
  if (!hasDroppedFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  dom.drop.classList.remove("is-dragging");
  if (dom.landing.hidden) return;
  const file = event.dataTransfer?.files?.[0];
  if (file) selectFile(file);
});

/* -------------------------------------------------------------------------- */
/* Boot                                                                       */
/* -------------------------------------------------------------------------- */

/**
 * With ?loop=1 the page reloads once per full cycle (scan -> scatter -> assemble
 * -> play -> quick scatter -> quick assemble), so each take starts cleanly with
 * the render terminal. Used by `launch.py --loop` for hands-free recording.
 */
function scheduleLoopReload() {
  if (!SETTINGS.loop) return;
  window.clearTimeout(loopTimer);
  const cycleMs =
    SETTINGS.driftMs +
    SETTINGS.assembleMs +
    media.duration * 1000 +
    INTRO_LOOP.driftMs +
    INTRO_LOOP.assembleMs +
    1300;
  loopTimer = window.setTimeout(() => window.location.reload(), cycleMs);
}

function showFatal(error) {
  console.error(error);
  mode = "boot";
  metadataReady = false;
  bootGen += 1;
  dom.scan.classList.add("is-leaving");
  dom.scan.hidden = true;
  dom.body.classList.remove("is-ready");
  dom.body.dataset.phase = "error";
  uiPhase = "error";
  dom.fatalMessage.textContent =
    error?.message || "An unexpected error stopped the local render.";
  dom.fatal.hidden = false;
}

async function boot() {
  if (!clip) return;
  const gen = ++bootGen;
  const clipUrl = clip.url;
  const clipName = clip.name;

  // Tear down any previous run before starting a fresh local scan.
  dom.landing.hidden = true;
  setLandingError("");
  window.clearTimeout(loopTimer);
  mode = "boot";
  metadataReady = false;
  playToken += 1;
  dom.video.pause();
  dom.fatal.hidden = true;
  dom.body.classList.remove("is-ready");
  uiPhase = "scanning";
  dom.body.dataset.phase = "scanning";

  // In handoff mode the terminal prelude already showed the scan, so the page's
  // own render terminal stays hidden and only the particle field appears.
  const handoff = SETTINGS.handoff;
  if (handoff) {
    dom.scan.classList.add("is-leaving");
    dom.scan.hidden = true;
  } else {
    resetScanUi();
  }

  Object.assign(scanState, {
    decoded: 0,
    total: 0,
    lumaFrames: [],
    result: null,
    error: null,
    done: false,
    shown: 0,
    startedAt: 0,
    mode: "webcodecs",
    log: [],
    lastBucket: 0,
    bufferLogged: false,
  });

  try {
    if (dom.video.src !== clipUrl) {
      dom.video.src = clipUrl;
      dom.video.load();
    }
    await ensureMetadata(dom.video);
    if (gen !== bootGen) return;

    // Resolve the orientation preference (auto: portrait -> 90° CCW, else as-is).
    const videoWidth = dom.video.videoWidth;
    const videoHeight = dom.video.videoHeight;
    const rotation = resolveRotation(clip.rotation, videoWidth, videoHeight);
    const { width: shownW, height: shownH } = rotatedSize(videoWidth, videoHeight, rotation);

    const cols = GRID_COLUMNS;
    const rows = gridRowsFor(cols, videoWidth, videoHeight, rotation);
    const frameCount = Math.max(1, Math.floor(dom.video.duration * PLAYBACK_FPS + 0.05));
    const glyphCount = cols * rows;

    scanState.cols = cols;
    scanState.rows = rows;
    scanState.total = frameCount;
    scanState.rotation = rotation;

    dom.scanTotal.textContent = padCount(frameCount);
    dom.scanFile.textContent = clipName.toUpperCase();
    dom.scanDims.textContent =
      shownW === videoWidth && shownH === videoHeight
        ? `${videoWidth} × ${videoHeight} · AS-IS`
        : `${videoWidth} × ${videoHeight} → ${shownW} × ${shownH}`;
    dom.scanRotateTag.textContent = rotationTag(rotation);
    dom.scanRes.textContent = `${cols} × ${rows} GRID`;
    dom.scanGrid.textContent = `${cols} × ${rows}`;
    dom.scanGlyphs.textContent = glyphCount.toLocaleString("en-US");
    dom.metaGrid.textContent = `GRID ${cols} × ${rows}`;
    dom.metaGlyphs.textContent = `${glyphCount.toLocaleString("en-US")} GLYPHS`;

    pushScanLog(`open ${clipName} · ${frameCount} frames · ${videoWidth}×${videoHeight}`);
    pushScanLog(rotationLog(rotation, videoWidth, videoHeight));
    pushScanLog(`luma grid ${cols}×${rows} · ${glyphCount.toLocaleString("en-US")} cells`);
    pushScanLog(
      `tone lo ${TONE.blackPoint.toFixed(2)} · hi ${TONE.whitePoint.toFixed(2)} · γ ${TONE.gamma.toFixed(2)}`
    );
    pushScanLog("decode h.264 · on-device");

    startDecode({ gen, url: clipUrl, cols, rows, frameCount, rotation });

    if (handoff) {
      // The terminal prelude already played the scan. Begin the drift on the
      // first paint with a placeholder atlas, and swap in real frames as soon
      // as the background decode finishes (normally during the drift).
      media = null;
      renderer?.dispose();
      renderer = new AsciiRenderer(dom.canvas);
      renderer.initialize(placeholderFrames(cols, rows, frameCount));
      resize();

      metadataReady = true;
      startIntro({ quick: false });
      startRenderLoop();
      scheduleLoopReload();
      dom.body.classList.add("is-ready");
      [dom.btnPlay, dom.btnReplay, dom.btnInvert, dom.btnSound].forEach((button) => {
        button.disabled = false;
      });

      await waitForDecode(gen);
      if (gen !== bootGen) return;
      if (scanState.error) throw scanState.error;
      if (!scanState.result) throw new Error("The local render did not produce any frames.");

      media = scanState.result;
      renderer.dispose();
      renderer = new AsciiRenderer(dom.canvas);
      renderer.initialize(media);
      resize();
      // If assembly already finished while decoding, enterLive() (called from
      // the intro timeline each frame) starts playback on the next tick.
      return;
    }

    await presentScan(gen);
    if (gen !== bootGen) return;
    if (scanState.error) throw scanState.error;
    if (!scanState.result) throw new Error("The local render did not produce any frames.");

    const frames = scanState.result;
    media = frames;

    // Build the GPU field now so the hand-off to particles is instant.
    renderer?.dispose();
    renderer = new AsciiRenderer(dom.canvas);
    renderer.initialize(frames);
    resize();

    // Completion readout.
    dom.scan.classList.add("is-complete");
    dom.scanKicker.textContent = "RENDER COMPLETE";
    dom.scanCount.textContent = padCount(frames.frameCount);
    dom.scanTotal.textContent = padCount(frames.frameCount);
    dom.scanPct.textContent = "100.0";
    dom.scanElapsed.textContent = `${Math.max(0, (performance.now() - scanState.startedAt) / 1000).toFixed(1)}s`;
    dom.scanStep.textContent = "COMPLETE";
    dom.scanBar.style.transform = "scaleX(1)";
    dom.scanProgress.setAttribute("aria-valuenow", "100");
    dom.scanBarNote.textContent = "HANDOFF TO PARTICLE FIELD";
    pushScanLog(`glyph atlas · ${(cols * rows).toLocaleString("en-US")} instances · ok`);
    pushScanLog("render complete · handing off to field");

    // Hold on the finished readout for a beat, then scatter while the overlay lifts.
    await new Promise((resolve) => setTimeout(resolve, SETTINGS.holdMs));
    if (gen !== bootGen) return;

    metadataReady = true;
    startIntro({ quick: false });
    startRenderLoop();
    scheduleLoopReload();

    dom.body.classList.add("is-ready");
    [dom.btnPlay, dom.btnReplay, dom.btnInvert, dom.btnSound].forEach((button) => {
      button.disabled = false;
    });

    dom.scan.classList.add("is-leaving");
    setTimeout(() => {
      if (gen !== bootGen) return;
      dom.scan.hidden = true;
    }, SCAN_FADE_MS);
  } catch (error) {
    if (gen !== bootGen) return;
    showFatal(error);
  }
}

/* -------------------------------------------------------------------------- */
/* Input                                                                      */
/* -------------------------------------------------------------------------- */

dom.btnPlay.addEventListener("click", togglePlay);

dom.btnReplay.addEventListener("click", () => {
  if (!metadataReady) return;
  startIntro({ quick: false });
});

dom.btnInvert.addEventListener("click", () => {
  paperTarget = paperTarget ? 0 : 1;
  updateInvertButton();
});

function toggleSound() {
  soundOn = !soundOn;
  dom.video.muted = !soundOn;
  updateSoundButton();
  if (soundOn && mode === "live" && dom.video.paused) requestPlayback();
}

dom.btnSound.addEventListener("click", toggleSound);

window.addEventListener("keydown", (event) => {
  if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
  if (!dom.fatal.hidden || !dom.landing.hidden) return;

  const onButton = event.target instanceof Element && event.target.closest("button");

  if (event.code === "Space") {
    if (onButton) return; // let the focused button handle its own Space press
    event.preventDefault();
    togglePlay();
  } else if (event.key === "r" || event.key === "R") {
    if (!metadataReady) return;
    startIntro({ quick: false });
  } else if (event.key === "s" || event.key === "S") {
    boot(); // full local re-render, including the scan terminal
  } else if (event.key === "i" || event.key === "I") {
    if (!metadataReady) return;
    paperTarget = paperTarget ? 0 : 1;
    updateInvertButton();
  } else if (event.key === "m" || event.key === "M") {
    if (!metadataReady) return;
    toggleSound();
  }
});

window.addEventListener(
  "pointermove",
  (event) => {
    if (!renderer?.ready || !metadataReady) return;
    if (event.target instanceof Element && event.target.closest("button")) {
      pointer.target = 0;
      return;
    }
    const point = renderer.toCanvasPoint(event.clientX, event.clientY);
    pointer.x = point.x;
    pointer.y = point.y;
    pointer.target = 1;
  },
  { passive: true }
);

function releasePointer() {
  pointer.target = 0;
}

document.documentElement.addEventListener("pointerleave", releasePointer);
window.addEventListener("blur", releasePointer);
window.addEventListener("pointerup", (event) => {
  if (event.pointerType !== "mouse") releasePointer();
});
window.addEventListener("pointercancel", releasePointer);

window.addEventListener("resize", resize, { passive: true });
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", resize, { passive: true });
}
document.addEventListener("visibilitychange", () => {
  lastFrameTime = performance.now();
});

dom.fatalRetry.addEventListener("click", () => {
  // A picked clip goes back to the picker (keeping the file); a library clip
  // just reloads to try the local scan again.
  if (clip?.file) openLanding();
  else window.location.reload();
});

/* -------------------------------------------------------------------------- */
/* Go                                                                         */
/* -------------------------------------------------------------------------- */

updateInvertButton();
updateSoundButton();

if (SETTINGS.clip) {
  // Launched locally with a clip served next to the page: skip the picker.
  clip = libraryClip();
  renderLanding();
  boot();
} else {
  uiPhase = "idle";
  dom.body.dataset.phase = "idle";
  renderLanding();
  dom.landing.hidden = false;
}
