// Vertex/fragment shaders for the ASCII particle field.
// One quad is instanced per character cell. Everything that moves a glyph lives here.

export const VERTEX_SHADER = /* glsl */ `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec2 a_cell;
layout(location = 2) in vec4 a_rand;

uniform vec2  u_res;
uniform vec2  u_artOrigin;
uniform vec2  u_cell;
uniform float u_time;
uniform float u_scatterTime;
uniform float u_morph;
uniform float u_frame;
uniform float u_glyphCount;
uniform vec2  u_mouse;
uniform float u_mouseStrength;
uniform float u_mouseRadius;
uniform float u_paper;
uniform vec2  u_grid;
uniform vec2  u_frameTiles;

uniform sampler2D u_glyphAtlas;
uniform sampler2D u_frames;

out vec2  v_glyphUv;
out float v_alpha;

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}

float smootherstep(float edge0, float edge1, float x) {
  float t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);
  return t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
}

void main() {
  // ---------------------------------------------------------------------------
  // 1. Scattered state: the glyph drifts around the whole viewport.
  // ---------------------------------------------------------------------------
  vec2 scatterBase = (a_rand.xy - 0.5) * vec2(u_res.x * 1.08, u_res.y * 1.12)
                   + u_res * 0.5;
  float speed = 0.32 + a_rand.z * 0.5;
  float phase = a_rand.w * 6.2831853;

  vec2 drift = vec2(
    sin(u_time * speed + phase + scatterBase.y * 0.011),
    cos(u_time * speed * 0.83 + phase * 1.7 + scatterBase.x * 0.008)
  ) * vec2(u_res.x * 0.055, u_res.y * 0.07);

  // A slow, cheap curl-like field so nearby glyphs drift together.
  drift += vec2(
    sin(scatterBase.y * 0.012 + u_time * 0.55 + a_rand.x * 4.0),
    cos(scatterBase.x * 0.009 + u_time * 0.47 + a_rand.y * 4.0)
  ) * vec2(u_res.x * 0.035, u_res.y * 0.045);

  vec2 floatPos = scatterBase + drift;

  // ---------------------------------------------------------------------------
  // 2. Home: the glyph's cell in the centred ASCII portrait.
  // ---------------------------------------------------------------------------
  vec2 home = u_artOrigin + (a_cell + 0.5) * u_cell;

  // ---------------------------------------------------------------------------
  // 3. Assembly: staggered, curved flights into the grid.
  //    Each particle gets its own delay, side and arc so the image condenses
  //    in streams instead of sliding in like a flat sheet.
  // ---------------------------------------------------------------------------
  float delay = a_rand.w * 0.13 + (1.0 - a_rand.z) * 0.05;
  float local = clamp((u_morph - delay) / (1.0 - delay), 0.0, 1.0);
  float e = smootherstep(0.0, 1.0, local);

  vec2 toHome = home - floatPos;
  float dist = length(toHome);
  vec2 dir = toHome / max(dist, 1.0);
  vec2 perp = vec2(-dir.y, dir.x);
  float side = a_rand.x > 0.5 ? 1.0 : -1.0;
  float arc = min(190.0, dist * (0.16 + a_rand.z * 0.28)) * side;

  // Travel toward the home cell along a bowed side-path. The side offset
  // (curl) is zero at the start and gone again by ~72% of the flight, so the
  // stream sweeps sideways through the field and then slides straight home.
  float curl = sin(clamp(e / 0.72, 0.0, 1.0) * 3.14159265);
  vec2 assembled = mix(floatPos, home, e) + perp * arc * curl;

  // A little turbulence mid-flight that vanishes on arrival.
  float flight = sin(e * 3.14159265);
  assembled += vec2(
    sin(u_time * 2.4 + phase * 2.0),
    cos(u_time * 2.1 + a_rand.x * 9.0)
  ) * u_cell.y * 1.1 * flight * (1.0 - e);

  vec2 pos = assembled;

  // Hand-off from drift to assembly happens at e = 0 (pos == floatPos).
  // ---------------------------------------------------------------------------
  // 4. Pointer: glyphs are pushed away from the cursor and curl around it.
  // ---------------------------------------------------------------------------
  vec2 away = pos - u_mouse;
  float mouseDist = length(away);
  vec2 mouseDir = away / max(mouseDist, 0.001);
  float push = smoothstep(u_mouseRadius, 0.0, mouseDist);
  push = push * push * u_mouseStrength;
  pos += (mouseDir * 34.0 + vec2(-mouseDir.y, mouseDir.x) * 16.0 * side) * push * u_cell.y / 9.0;

  // Subtle sway after assembly so the live image never feels frozen.
  float live = step(0.999, local);
  pos += vec2(
    sin(u_time * 0.9 + a_cell.y * 0.11 + a_rand.x * 6.0),
    cos(u_time * 0.8 + a_cell.x * 0.13 + a_rand.y * 6.0)
  ) * vec2(0.55, 0.7) * live;

  // ---------------------------------------------------------------------------
  // 5. Glyph: flicker random characters while scattered, settle on the frame's
  //    character as the particle reaches its cell.
  // ---------------------------------------------------------------------------
  ivec2 cell = ivec2(a_cell);
  int frameIndex = int(u_frame + 0.5);
  int tilesX = int(u_frameTiles.x + 0.5);
  ivec2 tile = ivec2(frameIndex % tilesX, frameIndex / tilesX);
  ivec2 grid = ivec2(u_grid + 0.5);
  vec2 frameTexel = vec2(tile * grid + cell);
  float luma = texelFetch(u_frames, ivec2(frameTexel), 0).r;
  float shaped = mix(luma, 1.0 - luma, u_paper);
  float actualIdx = floor(shaped * (u_glyphCount - 0.0001));

  float tick = floor(u_time * 11.0 + a_rand.z * 37.0);
  float rnd = hash11(a_rand.w * 91.7 + a_rand.x * 13.1 + tick * 1.713);
  float randomIdx = 1.0 + floor(rnd * (u_glyphCount - 2.0));

  float settle = smoothstep(0.62, 0.94, e);
  float glyphIndex = mix(randomIdx, actualIdx, settle);

  // Slightly larger and lighter while floating, exact once landed.
  float size = mix(1.0 + 0.08 * sin(u_time * (1.6 + a_rand.z * 2.2) + phase), 1.0, e);
  vec2 glyphSize = u_cell * size;
  vec2 center = pos + vec2(0.0, -sin(e * 3.14159265) * u_cell.y * 1.4);
  vec2 px = center + (a_corner - 0.5) * glyphSize;

  vec2 clip = vec2(px.x / u_res.x * 2.0 - 1.0, 1.0 - px.y / u_res.y * 2.0);
  gl_Position = vec4(clip, 0.0, 1.0);

  v_glyphUv = vec2((glyphIndex + a_corner.x) / u_glyphCount, a_corner.y);

  float appear = smoothstep(0.0, 0.45, u_scatterTime - a_rand.w * 0.55);
  float twinkle = mix(0.62 + 0.34 * hash11(a_rand.x * 57.0 + tick * 0.31), 1.0, settle);
  v_alpha = appear * twinkle;
}
`;

export const FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;

uniform sampler2D u_glyphAtlas;
uniform vec3 u_ink;

in vec2  v_glyphUv;
in float v_alpha;

out vec4 outColor;

void main() {
  float coverage = texture(u_glyphAtlas, v_glyphUv).r;
  float alpha = coverage * v_alpha;
  if (alpha < 0.004) discard;
  outColor = vec4(u_ink, alpha);
}
`;
