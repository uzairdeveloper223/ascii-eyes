// Reads the video locally, frame by frame, and bakes each one into a small grid
// of tone-mapped luminance bytes. The result is uploaded to the GPU once.

import { drawFrameRotated, toneLuma } from "./ascii.js";

export function ensureMetadata(video) {
  if (video.readyState >= 1 && Number.isFinite(video.duration)) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const cleanup = () => {
      video.removeEventListener("loadedmetadata", onLoaded);
      video.removeEventListener("error", onError);
      clearTimeout(timer);
    };
    const onLoaded = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(describeMediaError(video)));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out while loading the video."));
    }, 20000);

    video.addEventListener("loadedmetadata", onLoaded);
    video.addEventListener("error", onError);
    video.load();
  });
}

function describeMediaError(video) {
  const code = video.error?.code;
  if (code === 4) return "This video could not be decoded by this browser.";
  if (code === 2) return "This video could not be loaded.";
  if (code === 3) return "This video appears to be damaged.";
  return "This video could not be loaded.";
}

function seekTo(video, time) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      video.removeEventListener("seeked", onSeeked);
      video.removeEventListener("error", onError);
      clearTimeout(timer);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onSeeked = () => finish(resolve);
    const onError = () => finish(reject, new Error(describeMediaError(video)));
    // Some browsers occasionally drop a seeked event on very small seeks.
    // The frame is still usually available, so continue instead of hanging.
    const timer = setTimeout(() => finish(resolve), 2500);

    video.addEventListener("seeked", onSeeked);
    video.addEventListener("error", onError);
    try {
      video.currentTime = time;
    } catch (error) {
      finish(reject, error);
    }
  });
}

/**
 * @param {object} options
 * @param {HTMLVideoElement} options.video  Hidden source video element.
 * @param {number} options.cols
 * @param {number} options.rows
 * @param {number} [options.fps]
 * @param {number} [options.rotation]  Degrees counter-clockwise (0/90/180/270).
 * @param {(progress: {frame: number, frameCount: number, luma: Uint8Array}) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 */
export async function sampleVideo({
  video,
  cols,
  rows,
  fps = 30,
  rotation = 90,
  onProgress,
  signal,
}) {
  video.pause();
  video.muted = true;
  video.playsInline = true;

  await ensureMetadata(video);
  if (!Number.isFinite(video.duration) || video.duration <= 0) {
    throw new Error("This video has no readable duration.");
  }
  if (!video.videoWidth || !video.videoHeight) {
    throw new Error("This video has no readable video track.");
  }

  const frameCount = Math.max(1, Math.floor(video.duration * fps + 0.05));
  const grid = document.createElement("canvas");
  grid.width = cols;
  grid.height = rows;
  const ctx = grid.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Could not create the frame sampler canvas.");

  const data = new Uint8Array(cols * rows * frameCount);
  const cellCount = cols * rows;

  for (let frame = 0; frame < frameCount; frame += 1) {
    if (signal?.aborted) throw new DOMException("Scan aborted", "AbortError");

    // Midpoint of each 1/30s frame slot; matches Math.floor(currentTime * fps).
    const time = Math.min(video.duration - 0.0005, (frame + 0.5) / fps);
    await seekTo(video, time);

    drawFrameRotated(ctx, video, cols, rows, rotation);
    const pixels = ctx.getImageData(0, 0, cols, rows).data;
    const offset = frame * cellCount;

    for (let cell = 0; cell < cellCount; cell += 1) {
      const p = cell * 4;
      // Rec. 709 luma.
      const luma = (pixels[p] * 0.2126 + pixels[p + 1] * 0.7152 + pixels[p + 2] * 0.0722) / 255;
      data[offset + cell] = Math.round(toneLuma(luma) * 255);
    }

    onProgress?.({
      frame,
      frameCount,
      luma: data.subarray(offset, offset + cellCount),
    });
  }

  return {
    cols,
    rows,
    fps,
    frameCount,
    duration: video.duration,
    videoWidth: video.videoWidth,
    videoHeight: video.videoHeight,
    data,
  };
}
