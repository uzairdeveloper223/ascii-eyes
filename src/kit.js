// Local kit download: bundles the deployed page (fetched from this same origin),
// the Python launcher + terminal renderer, a README and the user's own clip
// into one zip. Everything happens in the browser; nothing is uploaded.

import { zip } from "fflate";

const BASE = new URL(import.meta.env.BASE_URL || "./", window.location.href);

const CLIP_EXTENSIONS = new Set(["mp4", "m4v", "mov", "webm", "ogv", "mkv"]);
const PY_NAMES = ["launch.py", "termrender.py"];

function clipExtension(file) {
  const raw = (file?.name.split(".").pop() || "").toLowerCase();
  if (CLIP_EXTENSIONS.has(raw)) return raw;
  return /^[a-z0-9]{2,5}$/.test(raw) ? raw : "mp4";
}

/** The clip is always stored as eyes.<ext> inside the kit so launch.py finds it. */
export function kitClipName(file) {
  return `eyes.${clipExtension(file)}`;
}

const ROTATION_WORDS = {
  auto: "auto (portrait clips turn 90° CCW into landscape, the rest stay as-is)",
  "0": "0° (as-is)",
  "90": "90° counter-clockwise",
  "180": "180°",
  "270": "90° clockwise",
};

function readme(clipName, rotation) {
  const orientation = ROTATION_WORDS[rotation] || ROTATION_WORDS.auto;
  return `EYES // ASCII FIELD - local kit
=================================

This folder was downloaded from the web page. It contains:

  launch.py, termrender.py   Python launcher + terminal ASCII renderer
  dist/                      prebuilt copy of the page
  dist/${clipName}${" ".repeat(Math.max(1, 22 - clipName.length))}your clip
  kit-config.json            the orientation you picked on the page

Chosen orientation: ${orientation}

You need Python 3.9+ and a Chrome/Chromium browser. No pip installs.

  python3 launch.py --terminal
      plays the hacky ASCII render in this terminal, then opens the page
      fullscreen at the particle scatter / assembly hand-off.

  python3 launch.py --terminal --rotate 0
      change the orientation: auto, 0, 90 (CCW), 180 or 270 (90° CW).
      The terminal render and the page both use it.

  python3 launch.py --terminal --loop --duration 60
      repeats terminal -> page cycles and stops by itself after 60 seconds.

  python3 launch.py
      straight to the fullscreen page (it runs its own render terminal).

  python3 launch.py --record take1.mp4 --loop --duration 60
      also records the screen with ffmpeg (needs ffmpeg + X11/XWayland).

  python3 launch.py --terminal --windowed --muted --pace 5000
      normal window, sound off, 5 second terminal pass.

--terminal needs ffmpeg on PATH. Close the kiosk with Alt+F4 or Ctrl+C.
dist/ is also a complete static site: host it anywhere to share this clip page.
`;
}

async function fetchBytes(relative) {
  const response = await fetch(new URL(relative, BASE), { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Kit asset missing: ${relative} (${response.status}).`);
  }
  return new Uint8Array(await response.arrayBuffer());
}

/**
 * @param {File} file  The user's clip.
 * @param {{
 *   rotation?: string,  Orientation preference picked on the page ("auto"|"0"|"90"|"180"|"270").
 *   onProgress?: (ratio: number, label: string) => void,
 * }} [options]
 * @returns {Promise<{ blob: Blob, filename: string, clipName: string }>}
 */
export async function buildLocalKit(file, { rotation = "auto", onProgress } = {}) {
  const safeRotation = ROTATION_WORDS[rotation] ? rotation : "auto";
  const manifestResponse = await fetch(new URL("site-manifest.json", BASE), { cache: "no-store" });
  if (!manifestResponse.ok) {
    throw new Error("The local kit is not available on this build (site-manifest.json is missing).");
  }
  const manifest = await manifestResponse.json();
  const files = Array.isArray(manifest?.files) ? manifest.files : [];
  if (!files.length) throw new Error("The local kit manifest is empty.");

  const entries = {};
  const total = files.length + 1;
  let done = 0;

  for (const relative of files) {
    entries[`ascii-eyes-kit/dist/${relative}`] = await fetchBytes(relative);
    done += 1;
    onProgress?.(done / total, relative);
  }

  // Put the Python files at the kit root as well, next to dist/.
  for (const name of PY_NAMES) {
    const bytes = entries[`ascii-eyes-kit/dist/py/${name}`];
    if (!bytes) throw new Error(`The kit is missing ${name}.`);
    entries[`ascii-eyes-kit/${name}`] = bytes;
  }

  const clipName = kitClipName(file);
  entries[`ascii-eyes-kit/dist/${clipName}`] = new Uint8Array(await file.arrayBuffer());
  entries["ascii-eyes-kit/kit-config.json"] = new TextEncoder().encode(
    JSON.stringify({ rotation: safeRotation }, null, 2) + "\n"
  );
  entries["ascii-eyes-kit/README.txt"] = new TextEncoder().encode(readme(clipName, safeRotation));
  onProgress?.((total - 0.5) / total, clipName);

  const zipped = await new Promise((resolve, reject) => {
    zip(entries, { level: 6 }, (error, data) => (error ? reject(error) : resolve(data)));
  });
  onProgress?.(1, "done");

  return {
    blob: new Blob([zipped], { type: "application/zip" }),
    filename: "ascii-eyes-kit.zip",
    clipName,
  };
}

/** Trigger a browser download for a Blob and clean up the object URL afterwards. */
export function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
