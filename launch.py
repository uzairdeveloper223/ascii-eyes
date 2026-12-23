#!/usr/bin/env python3
"""EYES — ASCII FIELD launcher.

Builds the site, serves it from 127.0.0.1 on a free port, and opens it in a
fullscreen kiosk browser window so it can be recorded straight off the screen.

The same script runs a downloaded "local kit" (launch.py + termrender.py + a
prebuilt dist/ with your clip in it): no Node.js or npm is needed there.

    python3 launch.py                              # build + serve + fullscreen Chrome
    python3 launch.py --terminal                   # terminal ASCII render, then launch
    python3 launch.py --terminal --loop            # terminal -> page -> terminal -> …
    python3 launch.py --record take1.mp4           # also record the screen with ffmpeg
    python3 launch.py --terminal --record take1.mp4 --loop --duration 75
    python3 launch.py --no-build --windowed --muted
    python3 launch.py --terminal --rotate 180   # orientation: auto|0|90|180|270

--rotate picks how the clip is turned before rendering (degrees counter-
clockwise). "auto" turns portrait clips 90° CCW into landscape and leaves
landscape clips as they are. A downloaded kit remembers the orientation chosen
on the page in kit-config.json; --rotate overrides it for both the terminal
render and the browser page.

--terminal plays the local ASCII render inside this terminal first (needs
ffmpeg), then opens the page already at the particle scatter / assembly so the
whole hand-off can be filmed. In that mode the launcher drives --loop itself:
every cycle starts with the terminal render again.

Press S inside the page to run the local render pass again, R to replay the
scatter/assemble intro, Space to pause, I to invert, M to toggle sound.
Close the kiosk window with Alt+F4 (or Ctrl+C in this terminal).
"""

from __future__ import annotations

import argparse
import functools
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import quote
from pathlib import Path

from termrender import run_terminal_render

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"

BROWSER_CANDIDATES = (
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "brave-browser",
    "microsoft-edge",
    "msedge",
)

MAC_BROWSERS = (
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
)

# Page defaults (keep in sync with src/main.js).
WEB_SCAN_PACE_MS = 7200
TERMINAL_PACE_MS = 6500
DRIFT_MS = 2000
ASSEMBLE_MS = 3100
LOOP_DRIFT_MS = 850
LOOP_ASSEMBLE_MS = 2500


def log(message: str) -> None:
    print(f"[eyes] {message}", flush=True)


def die(message: str, code: int = 1) -> "NoReturn":  # type: ignore[name-defined]
    print(f"[eyes] error: {message}", file=sys.stderr, flush=True)
    raise SystemExit(code)


# --------------------------------------------------------------------------- #
# Build + static server
# --------------------------------------------------------------------------- #


def needs_build() -> bool:
    index = DIST / "index.html"
    if not index.exists():
        return True
    built_at = index.stat().st_mtime
    watched = [ROOT / "index.html", ROOT / "vite.config.js", ROOT / "package.json"]
    for folder in ("src", "public"):
        directory = ROOT / folder
        if directory.exists():
            watched.extend(p for p in directory.rglob("*") if p.is_file())
    return any(path.exists() and path.stat().st_mtime > built_at for path in watched)


def build_site(force: bool) -> None:
    if not force and not needs_build():
        log("dist/ is up to date")
        return
    npm = shutil.which("npm") or ("npm.cmd" if os.name == "nt" else None)
    if not npm:
        if (DIST / "index.html").exists():
            log("npm not found; using the existing dist/ build")
            return
        die("npm is required to build the site (install Node.js 18+), or build dist/ first.")
    log("building the site (npm run build)…")
    result = subprocess.run([npm, "run", "build"], cwd=str(ROOT))
    if result.returncode != 0:
        die("the build failed; fix the error above and run launch.py again.")
    log("build finished")


class QuietHandler(SimpleHTTPRequestHandler):
    """Static handler with quiet logs and no-cache headers for local previews."""

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store, max-age=0")
        super().end_headers()


def start_server(port: int) -> ThreadingHTTPServer:
    handler = functools.partial(QuietHandler, directory=str(DIST))
    server = ThreadingHTTPServer(("127.0.0.1", port), handler)
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, name="static-server", daemon=True)
    thread.start()
    return server


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


VIDEO_EXTENSIONS = (".mp4", ".m4v", ".mov", ".webm", ".ogv", ".mkv")


def find_clip() -> Path | None:
    """Locate the clip served next to the page.

    Downloaded kit:      dist/eyes.<ext>   (the uploaded video, renamed)
    Local project:       dist/eyes.mp4 or public/eyes.mp4
    """
    for folder in (DIST, ROOT / "public"):
        if not folder.is_dir():
            continue
        for stem in ("eyes", "clip"):
            for ext in VIDEO_EXTENSIONS:
                candidate = folder / f"{stem}{ext}"
                if candidate.is_file():
                    return candidate
    return None


ROTATIONS = ("auto", "0", "90", "180", "270")


def kit_rotation() -> str:
    """Orientation saved by the web page when it built this kit (default auto)."""
    config = ROOT / "kit-config.json"
    try:
        value = str(json.loads(config.read_text(encoding="utf-8")).get("rotation", "auto"))
    except Exception:
        return "auto"
    return value if value in ROTATIONS else "auto"


def rotation_words(rotation: str) -> str:
    return {
        "auto": "auto (portrait → 90° CCW, landscape as-is)",
        "0": "as-is (0°)",
        "90": "90° counter-clockwise",
        "180": "180°",
        "270": "90° clockwise",
    }.get(rotation, rotation)


def clip_duration(clip: Path, fallback: float = 14.4) -> float:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe or not clip.exists():
        return fallback
    try:
        raw = subprocess.run(
            [
                ffprobe, "-v", "error", "-show_entries", "format=duration",
                "-of", "default=nw=1:nk=1", str(clip),
            ],
            capture_output=True, text=True, timeout=10, check=False,
        ).stdout.strip()
        return float(raw) if raw else fallback
    except Exception:
        return fallback


# --------------------------------------------------------------------------- #
# Browser
# --------------------------------------------------------------------------- #


def find_browser(explicit: str | None) -> str | None:
    if explicit:
        resolved = shutil.which(explicit) if not Path(explicit).exists() else explicit
        if resolved:
            return resolved
        die(f"browser not found: {explicit}")

    env_browser = os.environ.get("BROWSER")
    if env_browser:
        candidate = env_browser.split(os.pathsep)[0].strip()
        resolved = shutil.which(candidate) if not Path(candidate).exists() else candidate
        if resolved:
            return resolved

    for name in BROWSER_CANDIDATES:
        resolved = shutil.which(name)
        if resolved:
            return resolved

    if sys.platform == "darwin":
        for path in MAC_BROWSERS:
            if Path(path).exists():
                return path

    return None


def browser_command(browser: str, url: str, profile: Path, args: argparse.Namespace) -> list[str]:
    command = [
        browser,
        f"--app={url}",
        f"--user-data-dir={profile}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-infobars",
        "--disable-session-crashed-bubble",
        "--hide-crash-restore-bubble",
        "--disable-features=Translate,TranslateUI",
        "--autoplay-policy=no-user-gesture-required",
        # Keep the animation running at full rate even while recording/occluded.
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--password-store=basic",
    ]
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        command.append("--no-sandbox")

    if args.windowed:
        command += ["--window-size=1600,1000", "--window-position=60,40"]
    else:
        command += ["--kiosk", "--start-fullscreen"]

    # x11grab can only see X clients, so pin Chrome to X11/XWayland when recording.
    if args.record and os.environ.get("DISPLAY"):
        command.append("--ozone-platform=x11")
    return command


# --------------------------------------------------------------------------- #
# Optional screen recording
# --------------------------------------------------------------------------- #


def x11_screen_size() -> str | None:
    """Return the current X display size as WIDTHxHEIGHT, or None."""
    try:
        out = subprocess.run(
            ["xrandr", "--current"], capture_output=True, text=True, timeout=5
        ).stdout
        for line in out.splitlines():
            if "*" in line:
                token = line.split()[0]
                width, height = token.split("x")[:2]
                return f"{int(width)}x{int(height)}"
    except Exception:
        pass
    try:
        out = subprocess.run(
            ["xdpyinfo"], capture_output=True, text=True, timeout=5
        ).stdout
        for line in out.splitlines():
            if "dimensions:" in line:
                return line.split()[1]
    except Exception:
        pass
    return None


class ScreenRecorder:
    """Thin wrapper around an ffmpeg (x11grab) or wf-recorder process."""

    def __init__(self, target: Path, fps: int) -> None:
        self.target = target
        self.fps = fps
        self.proc: subprocess.Popen | None = None
        self.label = ""

    def start(self) -> bool:
        if self.target.exists():
            # Never clobber an earlier take.
            log(f"overwriting existing recording {self.target}")
        ffmpeg = shutil.which("ffmpeg")
        display = os.environ.get("DISPLAY")

        if display and ffmpeg:
            size = x11_screen_size() or "1920x1080"
            command = [
                ffmpeg,
                "-y",
                "-loglevel", "error",
                "-f", "x11grab",
                "-draw_mouse", "0",
                "-framerate", str(self.fps),
                "-video_size", size,
                "-i", display,
                "-c:v", "libx264",
                "-preset", "veryfast",
                "-crf", "17",
                "-pix_fmt", "yuv420p",
                "-movflags", "+faststart",
                str(self.target),
            ]
            self.proc = subprocess.Popen(command, stdin=subprocess.PIPE)
            self.label = f"ffmpeg x11grab ({size} @ {self.fps} fps)"
            return True

        wf_recorder = shutil.which("wf-recorder") if os.environ.get("WAYLAND_DISPLAY") else None
        if wf_recorder:
            command = [
                wf_recorder,
                "--file", str(self.target),
                "--framerate", str(self.fps),
            ]
            self.proc = subprocess.Popen(command, stdin=subprocess.PIPE)
            self.label = f"wf-recorder ({self.fps} fps)"
            return True

        return False

    def stop(self) -> None:
        proc = self.proc
        if not proc or proc.poll() is not None:
            return
        try:
            if proc.stdin:
                proc.stdin.write(b"q")
                proc.stdin.flush()
        except Exception:
            pass
        try:
            proc.wait(timeout=8)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Launch the EYES ASCII field in a fullscreen kiosk window.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "examples:\n"
            "  python3 launch.py\n"
            "  python3 launch.py --terminal\n"
            "  python3 launch.py --terminal --loop\n"
            "  python3 launch.py --terminal --record takes/take1.mp4 --loop --duration 75\n"
            "  python3 launch.py --loop --record takes/take2.mp4 --duration 75\n"
            "  python3 launch.py --terminal --windowed --muted --pace 5000\n"
            "  python3 launch.py --terminal --rotate 180\n"
        ),
    )
    parser.add_argument(
        "-t", "--terminal", action="store_true",
        help="play the local ASCII render in this terminal first, then open the page "
             "already at the particle scatter/assemble hand-off (needs ffmpeg)",
    )
    parser.add_argument("--build", action="store_true", help="force an npm build first")
    parser.add_argument("--no-build", action="store_true", help="never run npm; serve dist/ as-is")
    parser.add_argument("--windowed", action="store_true", help="normal window instead of fullscreen kiosk")
    parser.add_argument("--browser", help="browser executable to use (default: first Chrome/Chromium found)")
    parser.add_argument("--port", type=int, default=0, help="local port (default: pick a free one)")
    parser.add_argument("--muted", action="store_true", help="start with sound off (default: on)")
    parser.add_argument(
        "--loop", action="store_true",
        help="repeat full cycles hands-free (page reloads itself; with --terminal the "
             "launcher alternates terminal render and page)",
    )
    parser.add_argument(
        "--pace", type=int,
        help=f"scan prelude length in ms (default {TERMINAL_PACE_MS} with --terminal, "
             f"{WEB_SCAN_PACE_MS} for the in-page scan)",
    )
    parser.add_argument(
        "--rotate", choices=ROTATIONS,
        help="orientation of the clip in degrees counter-clockwise: auto (portrait clips "
             "turn 90° CCW into landscape, the rest stay as-is), 0, 90, 180 or 270 (= 90° CW). "
             "Default: the orientation saved in kit-config.json, else auto",
    )
    parser.add_argument("--drift", type=int, help=f"override the full-intro drift time in ms (default {DRIFT_MS})")
    parser.add_argument("--assemble", type=int, help=f"override the full-intro assembly time in ms (default {ASSEMBLE_MS})")
    parser.add_argument("--record", metavar="FILE", help="record the screen to FILE (.mp4) with ffmpeg")
    parser.add_argument("--fps", type=int, default=60, help="recording frame rate (default 60)")
    parser.add_argument("--record-delay", type=float, default=1.5, help="seconds to wait before recording starts")
    parser.add_argument(
        "--duration", type=float, default=0,
        help="stop automatically after N seconds (browser time; with --loop it is the "
             "total session length; 0 = run until closed)",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()

    if not (DIST / "index.html").exists() and args.no_build:
        die("dist/ does not exist yet; run without --no-build (or run `npm run build`).")

    if not args.no_build:
        build_site(force=args.build)
    if not (DIST / "index.html").exists():
        die("dist/index.html is missing; run `npm run build`.")

    clip = find_clip()
    # The page loads the clip next to index.html using its file name (dist/eyes.*).
    clip_name = clip.name if clip and clip.parent == DIST else None

    # --terminal needs ffmpeg and the clip; otherwise fall back to the in-page scan.
    use_terminal = bool(args.terminal)
    if use_terminal:
        missing = []
        if not shutil.which("ffmpeg"):
            missing.append("ffmpeg")
        if not clip:
            missing.append("a clip (dist/eyes.mp4 or public/eyes.mp4)")
        if missing:
            log(f"--terminal needs {', '.join(missing)}; using the in-page scan instead")
            use_terminal = False

    if not clip and not args.terminal:
        log(
            "no clip found next to the page — it will open on its upload screen; "
            "drop eyes.mp4 into public/ (or dist/) to preload one"
        )

    rotation = args.rotate or kit_rotation()
    log(f"orientation: {rotation} · {rotation_words(rotation)}")

    terminal_pace = args.pace if args.pace is not None else TERMINAL_PACE_MS
    port = args.port or free_port()
    server = start_server(port)
    base_url = f"http://127.0.0.1:{port}/"
    browser = find_browser(args.browser)
    log(f"serving {DIST} at {base_url}")

    def make_url(handoff: bool) -> str:
        params: list[str] = []
        if clip_name:
            # Skip the page's upload screen and preload the clip served from dist/.
            params.append(f"clip={quote(clip_name)}")
        params.append(f"rotate={quote(rotation)}")
        if not args.muted:
            params.append("sound=1")
        if handoff:
            # Launcher drives the cycles; the page skips its scan and enters the field.
            params.append("handoff=1")
        else:
            if args.loop:
                params.append("loop=1")
            if args.pace is not None:
                params.append(f"pace={int(args.pace)}")
        for name in ("drift", "assemble"):
            value = getattr(args, name)
            if value is not None:
                params.append(f"{name}={int(value)}")
        return base_url + ("?" + "&".join(params) if params else "")

    profile_root = Path(tempfile.mkdtemp(prefix="ascii-eyes-chrome-"))
    profile_counter = 0
    recorder: ScreenRecorder | None = None
    record_started = False
    browser_proc: subprocess.Popen | None = None
    record_timer: threading.Timer | None = None

    def fresh_profile() -> Path:
        nonlocal profile_counter
        profile_counter += 1
        path = profile_root / f"profile-{profile_counter}"
        path.mkdir(parents=True, exist_ok=True)
        return path

    def start_recording(*_ignored: object) -> None:
        nonlocal record_started
        if recorder is None or record_started:
            return
        record_started = True
        if recorder.start():
            log(f"recording screen → {recorder.target} via {recorder.label}")
        else:
            log("could not start a screen recorder (needs ffmpeg + DISPLAY, or wf-recorder on Wayland)")
            log("the page is still running — record it with your phone or OBS instead")

    def stop_browser(timeout: float = 6.0) -> None:
        nonlocal browser_proc
        proc = browser_proc
        browser_proc = None
        if proc and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=timeout)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    pass

    def shutdown() -> None:
        nonlocal record_timer
        if record_timer:
            record_timer.cancel()
        if recorder:
            recorder.stop()
        stop_browser()
        server.shutdown()
        server.server_close()
        shutil.rmtree(profile_root, ignore_errors=True)

    def handle_signal(_signum: int, _frame: object) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGINT, handle_signal)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, handle_signal)

    def warn_no_browser() -> None:
        log("no Chrome/Chromium found — opening in the default browser (fullscreen not guaranteed)")

    try:
        if args.record:
            target = Path(args.record).expanduser().resolve()
            target.parent.mkdir(parents=True, exist_ok=True)
            recorder = ScreenRecorder(target, max(15, min(args.fps, 120)))

        if use_terminal:
            # --terminal: terminal prelude first, then the browser at the hand-off.
            if recorder:
                if args.record_delay > 0:
                    time.sleep(args.record_delay)
                start_recording()

            drift = args.drift if args.drift is not None else DRIFT_MS
            assemble = args.assemble if args.assemble is not None else ASSEMBLE_MS
            # decode headroom + intro + clip + quick loop + margin
            cycle_seconds = (drift + assemble) / 1000.0 + clip_duration(clip) + 0.85 + 2.5 + 2.5
            session_start = time.monotonic()
            first_cycle = True

            while True:
                remaining: float | None = None
                if args.loop and args.duration > 0:
                    remaining = args.duration - (time.monotonic() - session_start)
                    if remaining <= 1.0:
                        break

                if first_cycle:
                    log(f"terminal render pass · {terminal_pace / 1000.0:.1f}s · ctrl+c to abort")
                else:
                    log(f"terminal render pass · {terminal_pace / 1000.0:.1f}s")
                played = run_terminal_render(clip, terminal_pace, hold_s=0.65, rotation=rotation)
                if not played:
                    log("terminal prelude could not run; the page will show its own scan instead")

                url = make_url(handoff=played)
                first_cycle = False

                if not browser:
                    warn_no_browser()
                    log("press Ctrl+C here when you are done")
                    webbrowser.open(url)
                    while True:
                        time.sleep(0.5)

                command = browser_command(browser, url, fresh_profile(), args)
                log("opening fullscreen kiosk" if not args.windowed else "opening window")
                log("controls: S re-render · R replay · Space pause · I invert · M sound · Alt+F4 close")
                browser_proc = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

                if args.loop:
                    wait_for = cycle_seconds
                    if remaining is not None:
                        wait_for = min(wait_for, max(0.5, remaining))
                    try:
                        browser_proc.wait(timeout=wait_for)
                        log("browser closed; stopping the loop")
                        break
                    except subprocess.TimeoutExpired:
                        stop_browser()
                        log("cycle finished")
                else:
                    if args.duration > 0:
                        try:
                            browser_proc.wait(timeout=args.duration)
                            log("browser closed")
                        except subprocess.TimeoutExpired:
                            log(f"duration reached ({args.duration:g}s); closing the browser")
                    else:
                        browser_proc.wait()
                        log("browser closed")
                    break
        else:
            # Browser-only mode: the page shows its own render terminal.
            url = make_url(handoff=False)
            if not browser:
                warn_no_browser()
                log("press Ctrl+C here when you are done")
                webbrowser.open(url)
                while True:
                    time.sleep(0.5)

            log("opening fullscreen kiosk" if not args.windowed else "opening window")
            log("controls: S re-render · R replay · Space pause · I invert · M sound · Alt+F4 close")
            browser_proc = subprocess.Popen(
                browser_command(browser, url, fresh_profile(), args),
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            if recorder:
                record_timer = threading.Timer(max(0.0, args.record_delay), start_recording)
                record_timer.daemon = True
                record_timer.start()

            try:
                browser_proc.wait(timeout=args.duration if args.duration > 0 else None)
                log("browser closed")
            except subprocess.TimeoutExpired:
                log(f"duration reached ({args.duration:g}s); closing the browser")
    except KeyboardInterrupt:
        log("stopping…")
    finally:
        shutdown()
        if recorder:
            if recorder.target.exists() and recorder.target.stat().st_size > 0:
                size_mb = recorder.target.stat().st_size / (1024 * 1024)
                log(f"saved {recorder.target} ({size_mb:.1f} MB)")
            else:
                log("no recording file was produced")

    return 0


if __name__ == "__main__":
    sys.exit(main())
