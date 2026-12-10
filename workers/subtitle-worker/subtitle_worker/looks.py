"""The three delivered subtitle looks, drawn with Poppins Bold to the sizes measured on delivered finals.

Every size below is for a 1080x1080 final and scales with the frame height. A look turns one cue into a full-width RGBA strip;
all strips of one look have the same size and position (`region`), so ffmpeg can lay them over the video as a single image stream.

- solid:  black text on a solid white box, up to 2 centred lines. Text 48.5 px, line pitch 58, box 46 px above the first baseline
          and 22 below the last, 11.5 px side padding, box bottom at y=1047, lines at most 620 px wide.
- yellow: yellow (250,224,7) text, thin dark outline and a soft shadow, no box, up to 2 lines. Text 47.5 px, line pitch 83,
          last baseline at y=1026, lines at most 780 px wide.
- house:  one line of black text on a 50% white box hugging the letters. Text 35.9 px, box 914-992 (48 px above the baseline,
          29.5 below), 8 px side padding, line at most 70% of the frame width.
"""
from __future__ import annotations

import os

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

FONT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fonts", "Poppins-Bold.ttf")
STYLES = ("yellow", "solid", "house")
YELLOW = (250, 224, 7)


class Look:
    name = ""
    max_lines = 2
    max_words = 8

    def __init__(self, w: int = 1080, h: int = 1080):
        self.w, self.h, self.r = w, h, h / 1080

    def font(self, px: float) -> ImageFont.FreeTypeFont:
        return ImageFont.truetype(FONT, px)

    def width(self, text: str) -> float:
        return self.f.getlength(text)

    def lines(self, text: str) -> list[str]:
        """One line when it fits, otherwise the two-line split with the shortest longer line."""
        text = " ".join(text.split())
        words = text.split()
        if self.max_lines < 2 or len(words) < 2 or self.width(text) <= self.max_w:
            return [text]
        best = None
        for i in range(1, len(words)):
            a, b = " ".join(words[:i]), " ".join(words[i:])
            score = max(self.width(a), self.width(b))
            if best is None or score < best[0]:
                best = (score, [a, b])
        return best[1]

    def fits(self, text: str) -> bool:
        return all(self.width(l) <= self.max_w for l in self.lines(text))

    def _ink(self, line: str, font=None) -> tuple[float, float]:
        x0, _, x1, _ = (font or self.f).getbbox(line, anchor="ls")
        return x0, x1

    def region(self) -> tuple[int, int]:
        """Top and bottom row (exclusive) that every strip of this look covers."""
        raise NotImplementedError

    def render(self, lines: list[str]) -> Image.Image:
        """Full-width RGBA strip covering region()."""
        raise NotImplementedError


class Solid(Look):
    name = "solid"

    def __init__(self, w: int = 1080, h: int = 1080):
        super().__init__(w, h)
        r = self.r
        self.f = self.font(48.5 * r)
        self.pitch, self.above, self.below, self.pad = 58 * r, 46 * r, 22 * r, 11.5 * r
        self.bottom = 1047 * r
        self.max_w = 620 * w / 1080

    def region(self) -> tuple[int, int]:
        top = self.bottom - self.below - (self.max_lines - 1) * self.pitch - self.above
        return int(np.floor(top)) - 1, min(self.h, int(np.ceil(self.bottom)) + 2)

    def render(self, lines: list[str]) -> Image.Image:
        y0, y1 = self.region()
        im = Image.new("RGBA", (self.w, y1 - y0), (0, 0, 0, 0))
        if not lines:
            return im
        d = ImageDraw.Draw(im)
        n, last = len(lines), self.bottom - self.below
        inks = [self._ink(l) for l in lines]
        bw = max(b - a for a, b in inks) + 2 * self.pad
        bx = round((self.w - bw) / 2)
        top = last - (n - 1) * self.pitch - self.above
        d.rectangle([bx, round(top) - y0, bx + round(bw) - 1, round(self.bottom) - y0], fill=(255, 255, 255, 255))
        for k, (line, (a, b)) in enumerate(zip(lines, inks)):
            base = last - (n - 1 - k) * self.pitch
            d.text(((self.w - (b - a)) / 2 - a, base - y0), line, font=self.f, fill=(0, 0, 0, 255), anchor="ls")
        return im


class Yellow(Look):
    name = "yellow"

    def __init__(self, w: int = 1080, h: int = 1080, rgb: tuple[int, int, int] = YELLOW):
        super().__init__(w, h)
        r = self.r
        self.f = self.font(47.5 * r)
        self.pitch, self.last = 83 * r, 1026 * r
        self.max_w = 780 * w / 1080
        self.stroke = max(1, round(2 * r))
        self.blur = 4 * r
        self.rgb = rgb

    def region(self) -> tuple[int, int]:
        top = self.last - (self.max_lines - 1) * self.pitch - 64 * self.r
        return max(0, int(top)), min(self.h, int(self.last + 32 * self.r))

    def render(self, lines: list[str]) -> Image.Image:
        y0, y1 = self.region()
        H = y1 - y0
        if not lines:
            return Image.new("RGBA", (self.w, H), (0, 0, 0, 0))
        text, edge = Image.new("L", (self.w, H), 0), Image.new("L", (self.w, H), 0)
        dt, de = ImageDraw.Draw(text), ImageDraw.Draw(edge)
        n = len(lines)
        for k, line in enumerate(lines):
            base = self.last - (n - 1 - k) * self.pitch - y0
            a, b = self._ink(line)
            x = (self.w - (b - a)) / 2 - a
            dt.text((x, base), line, font=self.f, fill=255, anchor="ls")
            de.text((x, base), line, font=self.f, fill=255, anchor="ls", stroke_width=self.stroke, stroke_fill=255)
        shadow = np.asarray(edge.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.GaussianBlur(self.blur)), np.float32) / 255 * 0.85
        outline = np.asarray(edge, np.float32) / 255
        t = np.asarray(text, np.float32) / 255
        dark = np.maximum(shadow, outline)          # black outline and shadow under the letters
        alpha = t + dark * (1 - t)
        safe = np.where(alpha > 0, alpha, 1)[..., None]
        rgb = np.array(self.rgb, np.float32) * t[..., None] / safe
        return Image.fromarray(np.dstack([np.clip(rgb, 0, 255), alpha * 255]).astype(np.uint8), "RGBA")


class House(Look):
    name = "house"
    max_lines = 1
    max_words = 7

    def __init__(self, w: int = 1080, h: int = 1080, opacity: float = 0.5):
        super().__init__(w, h)
        k = h / 1280                                 # measured on a 1280 frame; same proportions at 1080
        self.size = 42.5 * k
        self.f = self.font(self.size)
        self.pad, self.above, self.below = 9.5 * k, 57 * k, 35 * k
        self.base = round(h - 1 - 103 * k - self.below)
        self.max_w = 0.7 * w
        self.opacity = opacity

    def region(self) -> tuple[int, int]:
        return max(0, round(self.base - self.above)), min(self.h, round(self.base + self.below))

    def render(self, lines: list[str]) -> Image.Image:
        y0, y1 = self.region()
        H = y1 - y0
        out = np.zeros((H, self.w, 4), np.uint8)
        text = " ".join(" ".join(lines).split())
        if not text:
            return Image.fromarray(out, "RGBA")
        f, size = self.f, self.size
        while f.getlength(text) > self.w * 0.94 and size > 8:   # a line longer than the frame: shrink it
            size *= 0.95
            f = self.font(size)
        # the box hugs the drawn letters, not the font's advance box
        a, b = self._ink(text, f)
        probe = Image.new("L", (int(b - a) + 40, H + 40), 0)
        ImageDraw.Draw(probe).text((20 - a, self.base - y0 + 20), text, font=f, fill=255, anchor="ls")
        cols = np.where((np.asarray(probe) > 127).any(0))[0]
        ink_l, ink_r = (cols.min() - 20 + a, cols.max() + 1 - 20 + a) if len(cols) else (a, b)
        bw = (ink_r - ink_l) + 2 * self.pad
        bx0 = (self.w - bw) / 2
        x0, x1 = max(0, round(bx0)), min(self.w, round(bx0 + bw))
        mask = Image.new("L", (x1 - x0, H), 0)       # drawn in box coordinates, so the letters land on the same pixels every time
        ImageDraw.Draw(mask).text((bx0 + self.pad - ink_l - x0, self.base - y0), text, font=f, fill=255, anchor="ls")
        t = np.asarray(mask, np.float32) / 255
        op = self.opacity
        A = 1 - (1 - op) * (1 - t)                  # white box at `op`, black letters on top, as one RGBA layer
        c = 255 * op * (1 - t) / A
        out[:, x0:x1, 0] = out[:, x0:x1, 1] = out[:, x0:x1, 2] = np.clip(c, 0, 255).astype(np.uint8)
        out[:, x0:x1, 3] = np.clip(A * 255, 0, 255).astype(np.uint8)
        return Image.fromarray(out, "RGBA")


def look_for(style: str, w: int = 1080, h: int = 1080) -> Look:
    if style == "solid":
        return Solid(w, h)
    if style == "yellow":
        return Yellow(w, h)
    if style == "house":
        return House(w, h)
    raise ValueError(f"style must be one of {STYLES}")


def write_overlay(cues, look: Look, workdir: str, end_seconds: float) -> tuple[str, int]:
    """One PNG per cue plus an empty one for the gaps, and an ffconcat list that shows each for its time.
    Returns (list path, y of the strip in the frame)."""
    y0, _ = look.region()
    blank = os.path.join(workdir, "blank.png")
    look.render([]).save(blank, optimize=False, compress_level=1)
    entries, t = [], 0.0

    def add(path: str, until: float):
        nonlocal t
        if until - t > 0.0005:
            entries.append((path, until - t))
            t = until

    for i, c in enumerate(cues):
        add(blank, c.start)
        p = os.path.join(workdir, f"cue{i:05d}.png")
        look.render(look.lines(c.text)).save(p, optimize=False, compress_level=1)
        add(p, c.end)
    add(blank, max(end_seconds, t) + 1.0)
    lst = os.path.join(workdir, "overlay.txt")
    with open(lst, "w", encoding="utf-8") as f:
        f.write("ffconcat version 1.0\n")
        for path, dur in entries:
            f.write(f"file '{os.path.basename(path)}'\nduration {dur:.4f}\n")
        f.write(f"file '{os.path.basename(entries[-1][0])}'\n")   # the concat demuxer needs the last file twice to honour its duration
    return lst, y0
