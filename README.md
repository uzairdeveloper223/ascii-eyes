# EYES // ASCII FIELD

**Turn any video into a living black-and-white ASCII particle field.** Drop a clip, watch thousands of glyphs drift as particles, swirl together into the landscape ASCII video, then play it live. Render it right in the browser, or download a local kit with the Python launcher and run the whole thing on your own machine.

**Live:** https://uzairdeveloper223.github.io/ascii-eyes/

> Everything happens on your device. Your video is never uploaded anywhere.

---

## Use it on the web

1. Open the live page and drop in a video (MP4 renders fastest; WebM / MOV also work, up to 400 MB).
2. Pick an **orientation** if you want one — `AUTO` (default), `0°`, `90° CCW`, `180°`, or `90° CW`. `AUTO` turns portrait clips 90° counter-clockwise into landscape and leaves landscape clips exactly as they are. The picker shows the clip's resolution and what the chosen rotation resolves to before you render.
3. **Render in browser** — the page decodes your clip locally into a 192-column ASCII grid (rows follow the displayed orientation), shows a live "local render engine" readout, then scatters the glyphs into particles and assembles them into the finished frame.
4. Or **Download local kit (.zip)** — you get your clip, the Python launcher, the terminal prelude renderer, a prebuilt copy of the page, and `kit-config.json` remembering your chosen orientation.

Rotation degrees are counter-clockwise as you see them on screen, so `90° CCW` is the original portrait → landscape turn from the eyes clip.

## Run the local kit

Unzip `ascii-eyes-kit.zip`, then (Python 3.9+, a Chrome/Chromium browser, and no `pip install`s needed):

```bash
python3 launch.py --terminal
```

That plays a hacky ASCII render of your clip inside the terminal first — sweeping beam, frame counter, scrolling log, progress bar — and when it hits 100% opens the page fullscreen, already at the particle scatter → assembly hand-off. Film the screen and it looks like the terminal booted the field.

```bash
python3 launch.py                               # fullscreen page, with its own render terminal
python3 launch.py --terminal --loop              # terminal -> page -> terminal -> … hands-free
python3 launch.py --terminal --loop --duration 60
python3 launch.py --terminal --record take1.mp4 --loop --duration 60   # record the screen with ffmpeg
python3 launch.py --terminal --windowed --muted --pace 5000            # windowed, sound off, 5s pass
python3 launch.py --terminal --rotate 0                                # keep the clip's original orientation
```

`--terminal` needs `ffmpeg` on your `PATH`; `--record` uses `ffmpeg` (X11/XWayland) or `wf-recorder` on Wayland. Close the kiosk with `Alt+F4` or `Ctrl+C` in the terminal.

**Orientation:** the kit's `kit-config.json` carries the orientation chosen on the page; `--rotate auto|0|90|180|270` overrides it for both the terminal render and the browser page. `auto` = portrait clips turn 90° CCW into landscape, others as-is; degrees are counter-clockwise (270 = 90° CW).

| Flag | What it does |
| --- | --- |
| `-t`, `--terminal` | Play the ASCII render in the terminal first, then open the page at the scatter hand-off |
| `--rotate MODE` | Orientation in degrees CCW (`auto`, `0`, `90`, `180`, `270`); default from `kit-config.json` or `auto` |
| `--loop` | Repeat full cycles hands-free (with `--terminal`, the launcher alternates terminal and page) |
| `--record FILE` | Record the screen to `FILE` with ffmpeg (or wf-recorder) |
| `--duration N` | Stop automatically after `N` seconds (total session with `--loop`; browser time otherwise) |
| `--pace MS` | Length of the scan prelude in milliseconds |
| `--drift MS`, `--assemble MS` | Tune the scatter / assembly timing |
| `--windowed`, `--muted`, `--browser PATH`, `--port N` | Window mode, start muted, pick browser, fixed port |
| `--build`, `--no-build` | Force or skip the site build |

**In-page controls:** `S` re-render · `R` replay · `Space` pause · `I` invert · `M` sound. Point the cursor at the field to disturb the particles.

## Run from source

Needs Node.js 18+ (and Python 3 + ffmpeg for the terminal prelude).

```bash
npm install
npm run dev        # opens on the landing screen; drop any clip in, or use the launcher below
npm run build      # production build in dist/ (relative paths; works on any static host)
```

For the kiosk launcher, put your clip at `public/eyes.mp4` (video files are git-ignored, so it never lands in the repo) and run:

```bash
python3 launch.py --terminal
```

Deployments are automatic: every push to `main` runs [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), builds the site, and publishes `dist/` to GitHub Pages. No video is ever part of the repo or the deployed site.

## How it works

- **Decode** (`src/webcodecs-sampler.js`): `mp4box.js` demuxes the MP4 and WebCodecs (`VideoDecoder`) decodes every frame straight into tone-mapped luminance bytes. Clips the fast path cannot handle fall back to frame-by-frame seeking (`src/frame-sampler.js`).
- **Grid** (`src/ascii.js`): 192 columns; rows follow the displayed orientation for any rotation (`auto` / `0` / `90` / `180` / `270`); tone curve `lo 0.22 · hi 0.88 · γ 1.15`, mapped onto a 17-step ramp `" .',:;~=+*x#%&@"`.
- **Render** (`src/renderer.js`, `src/shaders.js`): WebGL2 with one instanced quad per cell (≈12.5k glyphs), frames packed into a 2D R8 texture atlas. Each glyph has its own scatter → curved-stream → assemble motion, reacts to the cursor, and can invert to a paper theme.
- **Terminal prelude** (`termrender.py`): ffmpeg decodes and rotates the clip (same orientation rules) into the same glyph ramp, then plays it in the terminal with ANSI truecolor, an alt-screen takeover, a sweeping reverse-video beam, block-digit frame counter, and progress bar. Unrotated portrait clips get a tall, centred box instead of a wide one.
- **Local kit** (`src/kit.js`, `vite.config.js`): the build emits `py/launch.py`, `py/termrender.py`, and `site-manifest.json`; the browser fetches those same-origin files plus your clip and zips them with `fflate`.

## Project layout

```
index.html              page shell: landing, scan terminal, HUD, controls
src/main.js             state machine, landing/upload flow, scan pass, playback
src/renderer.js         WebGL2 instanced glyph renderer + frame atlas
src/shaders.js          vertex/fragment shaders (drift, assembly beam, invert)
src/ascii.js            ramp, tone curve, grid, rotated frame sampling
src/kit.js              browser-side local-kit zip builder
launch.py               local launcher: build/serve, kiosk browser, recorder, --terminal prelude
termrender.py           terminal ASCII render prelude
.github/workflows/      GitHub Pages deploy
```
