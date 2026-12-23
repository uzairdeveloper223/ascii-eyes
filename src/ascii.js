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

// The portrait source is rotated 90° counter-clockwise into landscape before
// sampling, so the ASCII grid is sized against the rotated aspect ratio.
export const GRID_COLUMNS = 192;
export const CHAR_ASPECT = 0.6; // monospace glyph width / height

/** Grid rows so the glyph cells match the landscape (rotated) video aspect. */
export function gridRowsFor(cols, videoWidth, videoHeight) {
  // After rotating the source: displayed width = videoHeight, height = videoWidth.
  const rows = Math.round((cols * CHAR_ASPECT * videoWidth) / videoHeight);
  return Math.max(1, rows);
}

/**
 * Draw a portrait video frame rotated 90° counter-clockwise onto a
 * cols x rows canvas. Used by both the WebCodecs scanner and the seek fallback.
 */
export function drawFrameRotated(ctx, source, cols, rows) {
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cols, rows);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  // CCW: local (x, y) maps to device (y, rows - x).
  ctx.translate(0, rows);
  ctx.rotate(-Math.PI / 2);
  // Unrotated frame has dimensions (cols tall x rows wide) in local space.
  ctx.drawImage(source, 0, 0, rows, cols);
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
  const cellW = viewWidth / previewCols;
  const cellH = viewHeight / previewRows;

  ctx.fillStyle = "#050505";
  ctx.fillRect(0, 0, viewWidth, viewHeight);
  ctx.fillStyle = "#f2efe7";
  ctx.font = `600 ${Math.round(cellH * 0.94)}px "DejaVu Sans Mono", "Liberation Mono", "SFMono-Regular", Menlo, Consolas, monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  for (let row = 0; row < rows; row += step) {
    const y = (row / step + 0.5) * cellH;
    for (let col = 0; col < cols; col += step) {
      const glyph = glyphFor(luma[row * cols + col] / 255);
      if (glyph === " ") continue;
      const x = (col / step + 0.5) * cellW;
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
