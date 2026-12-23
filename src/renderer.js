// WebGL2 instanced renderer: one glyph quad per ASCII cell.
// Frame luminance lives in a packed 2D atlas, so nothing is re-uploaded per frame.

import { buildGlyphAtlas, CHAR_ASPECT, RAMP_CHARS } from "./ascii.js";
import { VERTEX_SHADER, FRAGMENT_SHADER } from "./shaders.js";

const COLORS = {
  black: [0.0196, 0.0196, 0.0196], // #050505
  white: [0.949, 0.937, 0.906], // #f2efe7
  paper: [0.929, 0.918, 0.886], // #edeae2
  paperInk: [0.035, 0.033, 0.03], // #090808
};

const MOUSE_RADIUS = 96;
const MAX_RENDER_PIXELS = 4_200_000;

function mix3(a, b, t) {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Could not create a WebGL shader.");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || "Unknown shader error";
    gl.deleteShader(shader);
    throw new Error(`Shader compile failed: ${log}`);
  }
  return shader;
}

function createProgram(gl) {
  const vertex = compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  const fragment = compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  const program = gl.createProgram();
  if (!program) throw new Error("Could not create a WebGL program.");
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) || "Unknown link error";
    gl.deleteProgram(program);
    throw new Error(`Shader link failed: ${log}`);
  }
  return program;
}

function mulberry32(seed) {
  let value = seed;
  return () => {
    value |= 0;
    value = (value + 0x6d2b79f5) | 0;
    let t = Math.imul(value ^ (value >>> 15), 1 | value);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Deterministic per-cell randomness so the scatter pattern is stable per grid. */
function buildInstanceData(cols, rows, random = mulberry32(0x51a7c0de)) {
  const data = new Float32Array(cols * rows * 6);
  let offset = 0;
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      data[offset] = col;
      data[offset + 1] = row;
      data[offset + 2] = random();
      data[offset + 3] = random();
      data[offset + 4] = random();
      data[offset + 5] = random();
      offset += 6;
    }
  }
  return data;
}

/**
 * Pack per-frame luminance grids into a 2D texture atlas.
 * Each tile is cols x rows; tiles fill left-to-right, top-to-bottom.
 */
function packFrameAtlas(frames, tilesX) {
  const { cols, rows, frameCount, data } = frames;
  const tilesY = Math.ceil(frameCount / tilesX);
  const width = tilesX * cols;
  const height = tilesY * rows;
  const atlas = new Uint8Array(width * height);
  const cellCount = cols * rows;

  for (let frame = 0; frame < frameCount; frame += 1) {
    const tileX = frame % tilesX;
    const tileY = Math.floor(frame / tilesX);
    const srcBase = frame * cellCount;
    for (let row = 0; row < rows; row += 1) {
      const src = data.subarray(srcBase + row * cols, srcBase + (row + 1) * cols);
      const dst = (tileY * rows + row) * width + tileX * cols;
      atlas.set(src, dst);
    }
  }
  return { atlas, width, height, tilesX, tilesY };
}

export class AsciiRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext("webgl2", {
      antialias: false,
      alpha: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    });
    if (!this.gl) {
      throw new Error(
        "This piece needs WebGL2. Enable hardware acceleration or open it in a current desktop browser."
      );
    }

    this.ready = false;
    this.cssWidth = 1;
    this.cssHeight = 1;
    this.art = { x: 0, y: 0, w: 1, h: 1, cellW: 1, cellH: 1 };
    this.disposables = [];
  }

  initialize(frames) {
    const gl = this.gl;
    const { cols, rows, fps, frameCount, duration } = frames;
    this.cols = cols;
    this.rows = rows;
    this.fps = fps;
    this.frameCount = frameCount;
    this.duration = duration;
    this.instanceCount = cols * rows;

    // Pack the frame grid into a 2D atlas that fits this GPU's texture limit.
    const maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    const maxTilesX = Math.max(1, Math.floor(maxTexture / cols));
    const maxTilesY = Math.max(1, Math.floor(maxTexture / rows));
    let tilesX = Math.min(frameCount, Math.ceil(Math.sqrt((frameCount * cols) / rows)));
    tilesX = Math.min(tilesX, maxTilesX);
    if (Math.ceil(frameCount / tilesX) > maxTilesY) {
      tilesX = Math.min(maxTilesX, Math.ceil(frameCount / maxTilesY));
    }
    const packed = packFrameAtlas(frames, tilesX);
    if (packed.width > maxTexture || packed.height > maxTexture) {
      throw new Error(
        `This GPU only supports ${maxTexture}px textures; the frame atlas needs ${packed.width}x${packed.height}px.`
      );
    }

    this.program = createProgram(gl);
    this.uniforms = {};
    const uniformNames = [
      "u_res",
      "u_artOrigin",
      "u_cell",
      "u_time",
      "u_scatterTime",
      "u_morph",
      "u_frame",
      "u_glyphCount",
      "u_mouse",
      "u_mouseStrength",
      "u_mouseRadius",
      "u_paper",
      "u_grid",
      "u_frameTiles",
      "u_glyphAtlas",
      "u_frames",
      "u_ink",
    ];
    for (const name of uniformNames) {
      this.uniforms[name] = gl.getUniformLocation(this.program, name);
    }

    // --- Quad -----------------------------------------------------------------
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    this.quadBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]),
      gl.STATIC_DRAW
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    // --- Per-cell instance data ----------------------------------------------
    this.instanceBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      buildInstanceData(cols, rows),
      gl.STATIC_DRAW
    );
    const stride = 6 * 4;
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 2 * 4);
    gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);

    // --- Glyph atlas texture --------------------------------------------------
    const atlasCanvas = buildGlyphAtlas();
    this.glyphTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.glyphTexture);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      atlasCanvas
    );
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // --- Frame atlas texture (R8) --------------------------------------------
    this.frameTexture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R8, packed.width, packed.height);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      packed.width,
      packed.height,
      gl.RED,
      gl.UNSIGNED_BYTE,
      packed.atlas
    );
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // --- Static uniforms / GL state ------------------------------------------
    gl.useProgram(this.program);
    gl.uniform1i(this.uniforms.u_glyphAtlas, 0);
    gl.uniform1i(this.uniforms.u_frames, 1);
    gl.uniform1f(this.uniforms.u_glyphCount, RAMP_CHARS.length);
    gl.uniform2f(this.uniforms.u_grid, cols, rows);
    gl.uniform2f(this.uniforms.u_frameTiles, packed.tilesX, packed.tilesY);
    gl.uniform1f(this.uniforms.u_mouseRadius, MOUSE_RADIUS);
    gl.uniform2f(this.uniforms.u_mouse, -9999, -9999);
    gl.uniform1f(this.uniforms.u_mouseStrength, 0);

    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    this.ready = true;
    this.applyLayout();
  }

  /** Resize the backing canvas (CSS px * DPR, capped) and recompute the art rect. */
  resize(cssWidth, cssHeight, devicePixelRatio = 1) {
    this.cssWidth = Math.max(1, cssWidth);
    this.cssHeight = Math.max(1, cssHeight);

    let scale = Math.min(Math.max(devicePixelRatio || 1, 1), 2);
    const pixels = this.cssWidth * this.cssHeight * scale * scale;
    if (pixels > MAX_RENDER_PIXELS) {
      scale *= Math.sqrt(MAX_RENDER_PIXELS / pixels);
    }
    this.canvas.width = Math.max(1, Math.round(this.cssWidth * scale));
    this.canvas.height = Math.max(1, Math.round(this.cssHeight * scale));

    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    this.applyLayout();
  }

  /** Centre a portrait art area between the top HUD and bottom controls. */
  applyLayout() {
    if (!this.ready) return;
    const w = this.cssWidth;
    const h = this.cssHeight;
    const compact = w < 700 || h < 560;
    // Keep the HUD in the top strip and the control pill in the bottom strip,
    // then let the landscape art fill everything in between.
    const top = compact ? 56 : Math.max(58, h * 0.062);
    const bottom = compact ? 108 : 88;
    const side = compact ? 12 : Math.max(20, w * 0.03);
    const availW = Math.max(40, w - side * 2);
    const availH = Math.max(80, h - top - bottom);
    const aspect = (this.cols * CHAR_ASPECT) / this.rows;

    let artH = availH;
    let artW = artH * aspect;
    if (artW > availW) {
      artW = availW;
      artH = artW / aspect;
    }

    this.art = {
      x: (w - artW) / 2,
      y: top + (availH - artH) / 2,
      w: artW,
      h: artH,
      cellW: artW / this.cols,
      cellH: artH / this.rows,
    };
  }

  /** Convert client coordinates to CSS pixels inside the canvas. */
  toCanvasPoint(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  }

  draw(state) {
    if (!this.ready) return;
    const gl = this.gl;
    const u = this.uniforms;
    const paper = state.paper;
    const bg = mix3(COLORS.black, COLORS.paper, paper);
    const ink = mix3(COLORS.white, COLORS.paperInk, paper);

    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.glyphTexture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture);

    gl.uniform2f(u.u_res, this.cssWidth, this.cssHeight);
    gl.uniform2f(u.u_artOrigin, this.art.x, this.art.y);
    gl.uniform2f(u.u_cell, this.art.cellW, this.art.cellH);
    gl.uniform1f(u.u_time, state.time);
    gl.uniform1f(u.u_scatterTime, state.scatterTime);
    gl.uniform1f(u.u_morph, state.morph);
    gl.uniform1f(u.u_frame, state.frame);
    gl.uniform2f(u.u_mouse, state.mouseX, state.mouseY);
    gl.uniform1f(u.u_mouseStrength, state.mouseStrength);
    gl.uniform1f(u.u_paper, paper);
    gl.uniform3f(u.u_ink, ink[0], ink[1], ink[2]);

    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.instanceCount);
    gl.bindVertexArray(null);
  }

  dispose() {
    const gl = this.gl;
    if (!gl) return;
    this.ready = false;
    if (this.glyphTexture) gl.deleteTexture(this.glyphTexture);
    if (this.frameTexture) gl.deleteTexture(this.frameTexture);
    if (this.quadBuffer) gl.deleteBuffer(this.quadBuffer);
    if (this.instanceBuffer) gl.deleteBuffer(this.instanceBuffer);
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.program) gl.deleteProgram(this.program);
  }
}
