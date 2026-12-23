"""Terminal prelude for launch.py.

Decodes eyes.mp4 with ffmpeg, maps each frame to the same 17-step glyph ramp and
tone curve the web page uses, and plays the result inside the terminal as a
hacky little "local render engine": raw feed, sweeping beam, block-digit frame
counter, scrolling log and progress bar. When the pass hits 100% the caller
opens the browser, which then skips its own scan screen and drops straight into
the particle scatter / assembly.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import time
from pathlib import Path

# Keep these in sync with src/ascii.js.
RAMP = " .',:;~=+*x#%&@"
TONE_LO, TONE_HI, TONE_GAMMA = 0.22, 0.88, 1.15
FPS = 30
CELL_ASPECT = 0.52  # terminal cell width / height

ESC = "\x1b["
RESET = f"{ESC}0m"


def _fg(r: int, g: int, b: int) -> str:
    return f"{ESC}38;2;{r};{g};{b}m"


def _bg(r: int, g: int, b: int) -> str:
    return f"{ESC}48;2;{r};{g};{b}m"


INK = _fg(242, 239, 231)
BRIGHT = _fg(252, 250, 245)
MUTED = _fg(154, 151, 144)
FAINT = _fg(98, 96, 92)
RULE = _fg(60, 59, 56)
BIG = _fg(214, 210, 201)
BIG_COMPLETE = _fg(252, 250, 245)
BEAM_ON = _bg(242, 239, 231) + _fg(5, 5, 5)
BOLD = f"{ESC}1m"
BACKGROUND = _bg(5, 5, 5) + INK
HIDE_CURSOR = f"{ESC}?25l"
SHOW_CURSOR = f"{ESC}?25h"
ALT_ON = f"{ESC}?1049h"
ALT_OFF = f"{ESC}?1049l"
CLEAR = f"{ESC}2J{ESC}H"

# Dim glyphs while scattered, brighter ones as the tone gets denser.
TIER_CODES = (
    _fg(118, 116, 110),
    _fg(156, 153, 146),
    _fg(204, 200, 192),
    _fg(246, 243, 235),
)

# 4x5 block digits for the big frame counter; one blank column between chars.
_BIG = {
    "0": ("████", "█  █", "█  █", "█  █", "████"),
    "1": ("  █ ", " ██ ", "  █ ", "  █ ", "████"),
    "2": ("████", "   █", "████", "█   ", "████"),
    "3": ("████", "   █", "████", "   █", "████"),
    "4": ("█  █", "█  █", "████", "   █", "   █"),
    "5": ("████", "█   ", "████", "   █", "████"),
    "6": ("████", "█   ", "████", "█  █", "████"),
    "7": ("████", "   █", "  █ ", " █  ", " █  "),
    "8": ("████", "█  █", "████", "█  █", "████"),
    "9": ("████", "█  █", "████", "   █", "████"),
    "/": ("   █", "  █ ", " █  ", " █  ", "█   "),
}
_BIG_ASCII = {key: tuple(row.replace("█", "#") for row in rows) for key, rows in _BIG.items()}


class TerminalRender:
    """One terminal-only render pass over the clip."""

    OVERHEAD = 14  # lines on screen that are not part of the ASCII feed
    MIN_COLS = 24
    MAX_COLS = 184

    def __init__(self, clip: Path, rotation="auto", out=sys.stdout) -> None:
        self.clip = clip
        self.out = out
        # Orientation preference: "auto" (portrait -> 90° CCW, else as-is) or
        # 0/90/180/270 degrees counter-clockwise. Resolved once the clip is probed.
        self.requested_rotation = str(rotation).strip().lower() or "auto"
        self.rotation = 90
        self.unicode = "utf" in (getattr(out, "encoding", "") or "").lower()
        self.frames: list[bytes] = []
        self.cols = 120
        self.rows = 34
        self.width = 160
        self.height = 48
        self.total = 0
        self.src_w, self.src_h = 576, 1024
        self.disp_w, self.disp_h = self.src_h, self.src_w
        self.lookup = self._build_lookup()
        self.big = _BIG if self.unicode else _BIG_ASCII
        self.screen = ""

    # -- preparation -------------------------------------------------------

    @staticmethod
    def _probe(clip: Path) -> tuple[int, int]:
        ffprobe = shutil.which("ffprobe")
        if not ffprobe:
            return 576, 1024
        try:
            raw = subprocess.run(
                [
                    ffprobe, "-v", "error", "-select_streams", "v:0",
                    "-show_entries", "stream=width,height",
                    "-of", "json", str(clip),
                ],
                capture_output=True, text=True, timeout=15, check=False,
            ).stdout
            stream = json.loads(raw)["streams"][0]
            return int(stream["width"]), int(stream["height"])
        except Exception:
            return 576, 1024

    def _choose_grid(self) -> None:
        try:
            size = shutil.get_terminal_size(fallback=(170, 48))
            term_cols, term_lines = size.columns, size.lines
        except Exception:
            term_cols, term_lines = 170, 48
        self.width = max(60, term_cols)
        self.height = max(24, term_lines)

        content_width = self.width - 4
        avail_rows = max(12, self.height - self.OVERHEAD)
        # Rows per column for the *displayed* (rotated) frame in terminal cells.
        # Portrait orientations get a narrow, tall box; landscape a wide one.
        aspect = self.disp_h / self.disp_w
        cols = min(self.MAX_COLS, content_width - 2, int(avail_rows / (CELL_ASPECT * aspect)))
        cols = max(self.MIN_COLS, cols)
        rows = max(1, round(cols * CELL_ASPECT * aspect))
        if rows > avail_rows:
            rows = avail_rows
            cols = max(self.MIN_COLS, int(rows / (CELL_ASPECT * aspect)))
        self.cols, self.rows = cols, rows

    def _decode(self) -> bool:
        ffmpeg = shutil.which("ffmpeg")
        if not ffmpeg or not self.clip.exists():
            return False
        # Same orientation the web page uses: degrees counter-clockwise.
        rotate_filters = {
            0: [],
            90: ["transpose=2"],          # 90° CCW (portrait -> landscape)
            180: ["hflip", "vflip"],      # 180°
            270: ["transpose=1"],         # 90° CW
        }[self.rotation]
        vf = ",".join([*rotate_filters, f"scale={self.cols}:{self.rows}:flags=area", "format=gray"])
        cmd = [
            ffmpeg, "-v", "error", "-i", str(self.clip),
            "-vf", vf,
            "-f", "rawvideo", "pipe:1",
        ]
        try:
            result = subprocess.run(cmd, capture_output=True, timeout=90, check=False)
        except Exception:
            return False
        if result.returncode != 0 or not result.stdout:
            return False
        size = self.cols * self.rows
        count = len(result.stdout) // size
        self.frames = [result.stdout[i * size:(i + 1) * size] for i in range(count)]
        self.total = len(self.frames)
        return self.total > 0

    def _resolve_rotation(self) -> int:
        if self.requested_rotation in ("0", "90", "180", "270"):
            return int(self.requested_rotation)
        # auto: turn tall/portrait clips 90° CCW into landscape, keep the rest.
        return 90 if self.src_h > self.src_w else 0

    def prepare(self) -> bool:
        self.src_w, self.src_h = self._probe(self.clip)
        self.rotation = self._resolve_rotation()
        if self.rotation in (90, 270):
            self.disp_w, self.disp_h = self.src_h, self.src_w
        else:
            self.disp_w, self.disp_h = self.src_w, self.src_h
        self._choose_grid()
        return self._decode()

    # -- glyph mapping -----------------------------------------------------

    @staticmethod
    def _build_lookup() -> list[tuple[str, int]]:
        table: list[tuple[str, int]] = []
        span = TONE_HI - TONE_LO
        for value in range(256):
            t = (value / 255.0 - TONE_LO) / span
            t = 0.0 if t < 0.0 else 1.0 if t > 1.0 else t
            tone = t ** TONE_GAMMA
            index = min(len(RAMP) - 1, int(tone * len(RAMP)))
            table.append((RAMP[index], min(3, int(tone * 4))))
        return table

    def rotation_tag(self) -> str:
        if self.rotation == 90:
            text = " ROTATE 90° CCW "
        elif self.rotation == 180:
            text = " ROTATE 180° "
        elif self.rotation == 270:
            text = " ROTATE 90° CW "
        else:
            text = " NO ROTATION "
        return text if self.unicode else text.replace("°", "")

    def rotation_log(self) -> str:
        action = {
            90: "rotate 90° ccw",
            180: "rotate 180°",
            270: "rotate 90° cw",
            0: "keep orientation",
        }[self.rotation]
        shape = "landscape" if self.disp_w > self.disp_h else "portrait" if self.disp_h > self.disp_w else "square"
        return f"{action} → {self.disp_w}×{self.disp_h} {shape}"

    def _stamp_labels(self, cells: list[str], tiers: list[int] | None = None) -> None:
        cols = self.cols

        def stamp(text: str, start: int) -> None:
            for offset, ch in enumerate(text):
                x = start + offset
                if 0 <= x < cols:
                    cells[x] = ch
                    if tiers is not None:
                        tiers[x] = 3 if ch != " " else 0

        left = " RAW FEED "
        right = self.rotation_tag()
        if cols < len(left) + len(right) + 4:
            right = ""
        stamp(left, 2)
        if right:
            stamp(right, cols - 2 - len(right))

    def _row(self, data: bytes, y: int, scan_row: int, label_row: bool) -> str:
        lookup = self.lookup
        if y == scan_row:
            # The sweeping beam: dark glyphs on a bright bar.
            cells = [lookup[v][0] for v in data]
            if label_row:
                self._stamp_labels(cells)
            return BEAM_ON + "".join(cells) + RESET

        if label_row:
            cells: list[str] = [lookup[v][0] for v in data]
            tiers: list[int] = [lookup[v][1] for v in data]
            self._stamp_labels(cells, tiers)
        else:
            cells = []
            tiers = []

        parts: list[str] = []
        last_tier = -1
        if cells:
            for ch, tier in zip(cells, tiers):
                if tier != last_tier:
                    parts.append(TIER_CODES[tier])
                    last_tier = tier
                parts.append(ch)
        else:
            for value in data:
                ch, tier = lookup[value]
                if tier != last_tier:
                    parts.append(TIER_CODES[tier])
                    last_tier = tier
                parts.append(ch)
        return "".join(parts) + RESET

    # -- screen composition ------------------------------------------------

    def _header(self) -> tuple[str, str]:
        margin = "  "
        content = self.width - 4
        plain_left = " EYES  // LOCAL RENDER ENGINE"
        left = f"{margin}{BOLD}{INK} EYES {RESET}{FAINT} // {RESET}{MUTED}LOCAL RENDER ENGINE{RESET}"
        if self.unicode:
            candidates = ("H.264 → LUMA GRID → ASCII · ON-DEVICE", "H.264 → ASCII · ON-DEVICE", "ON-DEVICE")
        else:
            candidates = ("H.264 > LUMA > ASCII · ON-DEVICE", "ON-DEVICE")
        right = next(
            (text for text in candidates if len(plain_left) + len(text) + 3 <= content),
            "",
        )
        if right:
            gap = content - len(plain_left) - len(right)
            header = left + " " * gap + f"{FAINT}{right}{RESET}"
        else:
            header = left
        rule_char = "─" if self.unicode else "-"
        return header, f"{margin}{RULE}{rule_char * content}{RESET}"

    def _big_count(self, text: str) -> list[str]:
        rows = [""] * 5
        for ch in text:
            glyph = self.big.get(ch)
            if glyph is None:
                continue
            for i in range(5):
                rows[i] += glyph[i] + " "
        if rows[0]:
            rows = [row[:-1] for row in rows]
        return rows

    @staticmethod
    def _color_big(row: str, complete: bool) -> str:
        digit = BIG_COMPLETE if complete else BIG
        out: list[str] = []
        slash = False
        for ch in row:
            if ch == "/":
                out.append(f"{FAINT}/{digit}")
                slash = True
            elif slash:
                out.append(ch)
            else:
                out.append(ch)
        return digit + "".join(out) + RESET

    def _compose(self, index: int, elapsed: float, complete: bool, logs: list[str]) -> None:
        cols, rows, width = self.cols, self.rows, self.width
        content = width - 4
        margin = "  "
        frame_pad = " " * max(0, (content - (cols + 2)) // 2)
        u = self.unicode
        screen: list[str] = []

        header, rule = self._header()
        screen.append(header)
        screen.append(rule)
        screen.append("")

        # --- ASCII feed inside a box --------------------------------------
        horiz = ("─" if u else "-") * cols
        side = "│" if u else "|"
        screen.append(f"{margin}{frame_pad}{RULE}{'┌' if u else '+'}{horiz}{'┐' if u else '+'}{RESET}")
        frame = self.frames[index]
        scan_row = int(((elapsed / 1.0) % 1.0) * rows)
        for y in range(rows):
            row_data = frame[y * cols:(y + 1) * cols]
            row = self._row(row_data, y, scan_row, label_row=(y == 0))
            screen.append(f"{margin}{frame_pad}{RULE}{side}{RESET}{row}{RULE}{side}{RESET}")
        screen.append(f"{margin}{frame_pad}{RULE}{'└' if u else '+'}{horiz}{'┘' if u else '+'}{RESET}")

        # --- meta line ------------------------------------------------------
        clip_name = self.clip.name.upper()
        if len(clip_name) > 18:
            clip_name = clip_name[:17] + "…"
        dims = f"{self.src_w}×{self.src_h}"
        if (self.disp_w, self.disp_h) != (self.src_w, self.src_h):
            dims += f" → {self.disp_w}×{self.disp_h}"
        shape = "LANDSCAPE" if self.disp_w > self.disp_h else "PORTRAIT" if self.disp_h > self.disp_w else "SQUARE"
        left_meta = f"{clip_name} · {dims} · {FPS} FPS · {shape}"
        right_meta = f"GRID {cols} × {rows} · {cols * rows:,} CELLS"
        if u and len(left_meta) + len(right_meta) + 4 <= content:
            gap = content - len(left_meta) - len(right_meta)
            screen.append(f"{margin}{FAINT}{left_meta}{' ' * gap}{right_meta}{RESET}")
        else:
            screen.append(f"{margin}{FAINT}{left_meta[:content]}{RESET}")

        # --- progress line --------------------------------------------------
        shown = index + 1
        ratio = 1.0 if complete else min(1.0, shown / self.total)
        bar_width = max(18, min(44, content - 46))
        filled = int(round(ratio * bar_width))
        if u:
            bar = f"{BRIGHT}{'█' * filled}{RESET}{FAINT}{'░' * (bar_width - filled)}{RESET}"
        else:
            bar = f"{BRIGHT}{'#' * filled}{RESET}{FAINT}{'.' * (bar_width - filled)}{RESET}"
        status = (
            f"{BRIGHT}COMPLETE{RESET}" if complete
            else f"{MUTED}{'MAPPING' if ratio > 0 else 'READING'}{RESET}"
        )
        screen.append(
            f"{margin}{bar}  {INK}{shown:03d} / {self.total:03d}{RESET}"
            f"  {BOLD}{BRIGHT}{ratio * 100:5.1f}%{RESET}"
            f"  {FAINT}{max(0.0, elapsed):4.1f}s{RESET}  {status}"
        )
        screen.append("")

        # --- logs (left) + block-digit frame counter (right) ----------------
        marker = "›" if u else ">"
        count_text = f"{shown:03d}/{self.total:03d}"
        big_rows = self._big_count(count_text) if content >= len(count_text) * 5 + 46 else []
        if big_rows:
            block_width = len(big_rows[0])
            left_width = content - block_width - 4
            recent = logs[-5:]
            for i in range(5):
                big_line = self._color_big(big_rows[i], complete)
                if i < len(recent):
                    is_latest = i == len(recent) - 1
                    text = recent[i][:left_width]
                    gap = max(1, content - (4 + len(text)) - block_width)
                    screen.append(
                        f"{margin}{BRIGHT if is_latest else FAINT}{marker} {text}{RESET}"
                        f"{' ' * gap}{big_line}"
                    )
                else:
                    screen.append(" " * (content - block_width) + big_line)
        else:
            recent = logs[-4:]
            for i, text in enumerate(recent):
                is_latest = i == len(recent) - 1
                screen.append(
                    f"{margin}{BRIGHT if is_latest else FAINT}{marker} {text[:content - 3]}{RESET}"
                )

        # Never write more lines than the terminal can show, or the screen scrolls.
        self.screen = CLEAR + BACKGROUND + "\r\n".join(screen[: self.height]) + RESET


def run_terminal_render(clip: Path, pace_ms: int, hold_s: float = 0.7, rotation="auto", out=sys.stdout) -> bool:
    """Play the terminal render pass. Returns False if it could not run."""
    renderer = TerminalRender(clip, rotation=rotation, out=out)
    if not renderer.prepare():
        return False
    total = renderer.total
    cols, rows = renderer.cols, renderer.rows

    if not getattr(out, "isatty", lambda: False)():
        # Piped output: no cursor games, just a short plain-text summary.
        out.write(
            f"EYES local render: {total} frames, {cols}x{rows} grid · {renderer.rotation_log()}\n"
            "render complete\n"
        )
        out.flush()
        return True

    pace = max(0.6, pace_ms / 1000.0)
    chunk = 36
    logs: list[str] = [
        f"open {clip.name} · {total} frames · {FPS} fps · {renderer.src_w}×{renderer.src_h}",
        renderer.rotation_log(),
        f"decode h.264 · {total} frames buffered · ok",
        f"tone lo {TONE_LO:.2f} · hi {TONE_HI:.2f} · γ {TONE_GAMMA:.2f}",
    ]
    last_bucket = 0
    buffer_logged = False
    glyph_logged = False
    # The last chunk boundary is the end of the pass; earlier ones log as they land.

    def add_log(line: str) -> None:
        logs.append(line)
        if len(logs) > 8:
            del logs[0]

    start = time.perf_counter()
    last_draw = -1.0
    tick = 1.0 / FPS

    try:
        out.write(HIDE_CURSOR + ALT_ON)
        out.flush()

        while True:
            now = time.perf_counter()
            elapsed = now - start
            frame_index = min(total - 1, int(elapsed / pace * total))
            shown = frame_index + 1

            # Logging beats, mirroring the web scan terminal.
            bucket = shown // chunk
            if bucket > last_bucket:
                last_bucket = bucket
                first = (bucket - 1) * chunk + 1
                last = min(bucket * chunk, total)
                add_log(f"map cells {first:03d}–{last:03d} · {last / total * 100:.1f}% · ok")
            if shown >= total:
                if not buffer_logged:
                    buffer_logged = True
                    add_log(f"frame buffer full · {total} frames · ok")
                if not glyph_logged:
                    glyph_logged = True
                    add_log(f"glyph atlas · {cols * rows:,} instances · ok")

            if now - last_draw >= tick or shown >= total:
                last_draw = now
                complete_pass = shown >= total
                renderer._compose(frame_index, elapsed, complete=complete_pass, logs=logs)
                out.write(renderer.screen)
                out.flush()

            if elapsed >= pace:
                break
            time.sleep(min(0.004, max(0.0, pace - elapsed)))

        add_log("render complete · launching particle field")
        renderer._compose(total - 1, time.perf_counter() - start, complete=True, logs=logs)
        out.write(renderer.screen)
        out.flush()
        time.sleep(max(0.0, hold_s))
        return True
    finally:
        # Always hand the terminal back, including on Ctrl+C (KeyboardInterrupt).
        try:
            out.write(RESET + SHOW_CURSOR + ALT_OFF)
            out.flush()
        except Exception:
            pass
