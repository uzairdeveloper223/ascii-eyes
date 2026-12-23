// Character ramp + tone curve shared by the scanner preview and the GPU renderer.
// Low values are dark (sparse glyphs), high values are bright (dense glyphs).

export const RAMP = " .',:;~=+*x#%&@";
export const RAMP_CHARS = [...RAMP];

// The source clip is bright and creamy with very dark lashes. Pulling the black
// point up and adding gamma keeps the skin texture mid-toned while letting the
// irises, lashes and brows read as deep dark shapes against it.
export const TONE = Object.freeze({
  blackPoint: 0.22,
  whitePoint: 0.88,
  gamma: 1.15,
});

// Every clip is sampled into a grid of this many columns. The grid is sized
// against the *displayed* (rotated) video aspect, so portrait clips stay tall
// when the user chooses not to rotate them.
export const GRID_COLUMNS = 192;
export const CHAR_ASPECT = 0.6; // monospace glyph width / height

// Orientation preferences offered on the landing screen and via ?rotate=.
// Degrees are counter-clockwise as seen on screen: 90 = the classic portrait ->
// landscape turn, 270 = 90° clockwise.
export const ROTATIONS = ["auto", "0", "90", "180", "270"];

/** Coerce anything into a valid rotation preference ("auto", "0", "90", "180", "270"). */
export function normalizeRotation(value) {
  const text = String(value ?? "auto").trim().toLowerCase().replace(/[°\s]/g, "");
  if (text === "0" || text === "90" || text === "180" || text === "270") return text;
  if (text === "-90") return "270";
  return "auto";
}

/**
 * Turn a preference into actual counter-clockwise degrees for this clip.
 * "auto" keeps landscape and square clips as they are and turns tall/portrait
 * clips 90° counter-clockwise into landscape.
 */
export function resolveRotation(preference, videoWidth, videoHeight) {
  const pref = normalizeRotation(preference);
  if (pref !== "auto") return Number(pref);
  return videoHeight > videoWidth ? 90 : 0;
}

/** Displayed (rotated) frame dimensions for a rotation in degrees CCW. */
export function rotatedSize(videoWidth, videoHeight, rotation) {
  return rotation === 90 || rotation === 270
    ? { width: videoHeight, height: videoWidth }
    : { width: videoWidth, height: videoHeight };
}

/** Grid rows so the glyph cells match the displayed (rotated) video aspect. */
export function gridRowsFor(cols, videoWidth, videoHeight, rotation = 90) {
  const { width, height } = rotatedSize(videoWidth, videoHeight, rotation);
  const rows = Math.round((cols * CHAR_ASPECT * height) / width);
  return Math.max(1, rows);
}

/**
 * Draw a video frame rotated by `rotation` degrees counter-clockwise (0, 90,
 * 180 or 270; default 90 keeps the original portrait -> landscape look) onto a
 * cols x rows canvas. Used by both the WebCodecs scanner and the seek fallback.
 */
export function drawFrameRotated(ctx, source, cols, rows, rotation = 90) {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cols, rows);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  if (rotation === 90) {
    // CCW: local (x, y) maps to device (y, rows - x).
    ctx.translate(0, rows);
    ctx.rotate(-Math.PI / 2);
    ctx.drawImage(source, 0, 0, rows, cols);
  } else if (rotation === 180) {
    ctx.translate(cols, rows);
    ctx.rotate(Math.PI);
    ctx.drawImage(source, 0, 0, cols, rows);
  } else if (rotation === 270) {
    // 270° CCW = 90° clockwise: local (x, y) maps to device (cols - y, x).
    ctx.translate(cols, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(source, 0, 0, rows, cols);
  } else {
    ctx.drawImage(source, 0, 0, cols, rows);
  }
  ctx.restore();
}

/** Convert linear luminance (0..1) to a tone-mapped value (0..1). */
export function toneLuma(luma) {
  const t = (luma - TONE.blackPoint) / (TONE.whitePoint - TONE.blackPoint);
  return Math.pow(Math.min(1, Math.max(0, t)), TONE.gamma);
}

/** Pick the ramp glyph for a tone-mapped value. */
export function glyphFor(tone) {
  const index = Math.min(
    RAMP_CHARS.length - 1,
    Math.floor(tone * RAMP_CHARS.length)
  );
  return RAMP_CHARS[index];
}

/**
 * Draw one frame of the luminance grid as chunky ASCII for the scan preview.
 * Uses every other cell so scanning stays fast while 432 frames are read.
 */
export function drawScanPreview(canvas, luma, cols, rows, viewWidth, viewHeight) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const step = 2;
  const previewCols = Math.ceil(cols / step);
  const previewRows = Math.ceil(rows / step);

  // Fit the glyph grid inside the 16:9 preview canvas without stretching it, so
  // unrotated (portrait) clips show up as a tall, centred picture.
  ctx.fillStyle = "#050505";
  ctx.fillRect(0, 0, viewWidth, viewHeight);
  const gridAspect = (cols * CHAR_ASPECT) / rows;
  const viewAspect = viewWidth / viewHeight;
  const fitWidth = gridAspect > viewAspect ? viewWidth : viewHeight * gridAspect;
  const fitHeight = gridAspect > viewAspect ? viewWidth / gridAspect : viewHeight;
  const originX = (viewWidth - fitWidth) / 2;
  const originY = (viewHeight - fitHeight) / 2;
  const cellW = fitWidth / previewCols;
  const cellH = fitHeight / previewRows;

  ctx.fillStyle = "#f2efe7";
  ctx.font = `600 ${Math.round(cellH * 0.94)}px "DejaVu Sans Mono", "Liberation Mono", "SFMono-Regular", Menlo, Consolas, monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  for (let row = 0; row < rows; row += step) {
    const y = originY + (row / step + 0.5) * cellH;
    for (let col = 0; col < cols; col += step) {
      const glyph = glyphFor(luma[row * cols + col] / 255);
      if (glyph === " ") continue;
      const x = originX + (col / step + 0.5) * cellW;
      ctx.fillText(glyph, x, y + cellH * 0.06);
    }
  }
}

/**
 * Build the horizontal glyph strip uploaded to the GPU.
 * Kept at 72x120 per glyph so mipmapping stays crisp at small display sizes.
 */
export function buildGlyphAtlas(cellWidth = 72, cellHeight = 120) {
  const canvas = document.createElement("canvas");
  canvas.width = cellWidth * RAMP_CHARS.length;
  canvas.height = cellHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not create the glyph atlas canvas.");

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#ffffff";
  ctx.font = `600 ${Math.round(cellHeight * 0.82)}px "DejaVu Sans Mono", "Liberation Mono", "SFMono-Regular", Menlo, Consolas, monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  RAMP_CHARS.forEach((char, index) => {
    if (char === " ") return;
    ctx.fillText(
      char,
      index * cellWidth + cellWidth / 2,
      cellHeight / 2 + cellHeight * 0.02
    );
  });

  return canvas;
}
