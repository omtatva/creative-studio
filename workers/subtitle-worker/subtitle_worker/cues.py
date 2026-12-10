"""Group timed words into subtitle cues and format them as .srt."""
from __future__ import annotations

import re
from dataclasses import dataclass

from .align import Timed


@dataclass
class Cue:
    start: float
    end: float
    words: list[str]

    @property
    def text(self) -> str:
        return " ".join(self.words)


@dataclass
class CueRules:
    max_words: int = 7
    max_seconds: float = 4.0
    pause_gap: float = 0.5
    min_seconds: float = 0.6
    max_line_chars: int = 28  # a cue longer than this is wrapped onto a second line
    max_lines: int = 2


_END = re.compile(r"[.!?\u2026][\"')\]]*$")
_SOFT = re.compile(r"[,;:\u2014\u2013]$")


def make_cues(words: list[Timed], rules: CueRules | None = None) -> list[Cue]:
    r = rules or CueRules()
    cues: list[Cue] = []
    cur: list[Timed] = []

    def flush():
        nonlocal cur
        if cur:
            cues.append(Cue(cur[0].start, cur[-1].end, [w.text for w in cur]))
        cur = []

    for w in words:
        if cur:
            gap = w.start - cur[-1].end
            too_many = len(cur) >= r.max_words
            too_long = (w.end - cur[0].start) > r.max_seconds
            paused = gap >= r.pause_gap
            sentence_done = bool(_END.search(cur[-1].text)) and len(cur) >= 2
            soft_break = bool(_SOFT.search(cur[-1].text)) and len(cur) >= 4
            if too_many or too_long or paused or sentence_done or soft_break:
                flush()
        cur.append(w)
    flush()

    # never show a cue for less than min_seconds when the next cue allows it, and never overlap the next one
    for k, c in enumerate(cues):
        nxt = cues[k + 1].start if k + 1 < len(cues) else c.end + r.min_seconds
        if c.end - c.start < r.min_seconds:
            c.end = min(c.start + r.min_seconds, nxt)
        if c.end > nxt:
            c.end = nxt
    return [c for c in cues if c.end > c.start]


_CONJ = {"and", "but", "or", "so", "because", "when", "while", "that", "which", "who", "as", "if"}
_WEAK_END = {"a", "an", "the", "to", "of", "in", "on", "at", "my", "his", "her", "your", "and"}


def make_cues_fit(words: list[Timed], fits, max_words: int = 8, max_seconds: float = 4.5, pause_gap: float = 0.5, min_seconds: float = 0.6) -> list[Cue]:
    """Cues for burned subtitles: sentences (or stretches between pauses) are split only as much as the look needs - at most
    max_words words, max_seconds long, and fitting the look's lines (`fits(text)`). Each split goes where it reads best:
    after a sentence end or a comma, before a conjunction, at a small pause, never after 'the' / 'a' / 'to' ..., and evenly."""
    phrases: list[list[Timed]] = []
    cur: list[Timed] = []
    for w in words:
        if cur and (_END.search(cur[-1].text) or w.start - cur[-1].end > pause_gap):
            phrases.append(cur)
            cur = []
        cur.append(w)
    if cur:
        phrases.append(cur)

    def text(ws: list[Timed]) -> str:
        return " ".join(w.text for w in ws)

    def ok(ws: list[Timed]) -> bool:
        return len(ws) <= max_words and ws[-1].end - ws[0].start <= max_seconds and fits(text(ws))

    def split(ws: list[Timed]) -> list[list[Timed]]:
        if len(ws) < 2 or ok(ws):
            return [ws]
        best = None
        for i in range(1, len(ws)):
            left, right, prev = ws[:i], ws[i:], ws[i - 1].text
            score = abs(len(text(left)) - len(text(right)))
            if _SOFT.search(prev.rstrip("\"'”’")):
                score -= 25
            if _END.search(prev):
                score -= 40
            if ws[i].text.lower().strip(",.!?\"'") in _CONJ:
                score -= 8
            if prev.lower() in _WEAK_END:
                score += 30
            score += 60 * (len(left) < 2) + 60 * (len(right) < 2)
            if ws[i].start - ws[i - 1].end > 0.25:
                score -= 15
            if best is None or score < best[0]:
                best = (score, i)
        return split(ws[:best[1]]) + split(ws[best[1]:])

    cues = [Cue(c[0].start, c[-1].end, [w.text for w in c]) for p in phrases for c in split(p) if c]
    for k, c in enumerate(cues):
        nxt = cues[k + 1].start if k + 1 < len(cues) else c.end + min_seconds
        if c.end - c.start < min_seconds:
            c.end = min(c.start + min_seconds, nxt)
        if c.end > nxt:
            c.end = nxt
    return [c for c in cues if c.end > c.start]


def wrap_lines(text: str, max_chars: int, max_lines: int = 2) -> list[str]:
    """Split a cue into at most max_lines lines of similar length."""
    if len(text) <= max_chars or max_lines < 2:
        return [text]
    words = text.split()
    best, best_diff = [text], None
    for k in range(1, len(words)):
        a, b = " ".join(words[:k]), " ".join(words[k:])
        diff = abs(len(a) - len(b))
        if best_diff is None or diff < best_diff:
            best, best_diff = [a, b], diff
    return best


def _ts(t: float) -> str:
    ms = int(round(t * 1000))
    h, ms = divmod(ms, 3_600_000)
    m, ms = divmod(ms, 60_000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def to_srt(cues: list[Cue], rules: CueRules | None = None, lines_of=None) -> str:
    """lines_of(text) -> lines, when the .srt should break lines exactly as the burned look does."""
    r = rules or CueRules()
    blocks = []
    for n, c in enumerate(cues, 1):
        lines = lines_of(c.text) if lines_of else wrap_lines(c.text, r.max_line_chars, r.max_lines)
        blocks.append(f"{n}\n{_ts(c.start)} --> {_ts(c.end)}\n" + "\n".join(lines) + "\n")
    return "\n".join(blocks)
