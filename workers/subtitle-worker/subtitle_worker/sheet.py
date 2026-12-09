"""The tracker sheet: which episodes exist for a show, how long each should be, and where its script is. Read-only."""
from __future__ import annotations

import re
from dataclasses import dataclass


@dataclass
class TrackerRow:
    episode: int
    seconds: float | None
    script_file_id: str | None


def _key(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", s.lower())


def show_key(name: str) -> str:
    """'Beast Protocol (Primal Partners DC)' and 'Beast Protocol' are the same show: a bracketed part is ignored."""
    return _key(re.sub(r"\([^)]*\)", "", name))


def parse_duration(v: object) -> float | None:
    """'8:48', '00:08:48', '528', 528 -> seconds."""
    if v is None:
        return None
    s = str(v).strip()
    if not s:
        return None
    if ":" in s:
        try:
            parts = [float(p) for p in s.split(":")]
        except ValueError:
            return None
        sec = 0.0
        for p in parts:
            sec = sec * 60 + p
        return sec
    try:
        return float(s)
    except ValueError:
        return None


def script_id(link: object) -> str | None:
    m = re.search(r"/d/([A-Za-z0-9_-]{15,})", str(link or "")) or re.search(r"[?&]id=([A-Za-z0-9_-]{15,})", str(link or ""))
    return m.group(1) if m else None


def parse_tracker(rows: list[list[object]], show_name: str) -> list[TrackerRow] | None:
    """Rows of one tab -> this show's episodes. Returns None when the tab is not a tracker (no 'Show Name' and 'Episode No.' header in its first rows)."""
    header_at, cols = None, {}
    for i, row in enumerate(rows[:12]):
        keys = {_key(str(c)): j for j, c in enumerate(row)}
        if "showname" in keys and any(k in keys for k in ("episodeno", "episode")):
            header_at, cols = i, keys
            break
    if header_at is None:
        return None
    c_show, c_ep = cols["showname"], cols.get("episodeno", cols.get("episode"))
    c_script = cols.get("scriptlink", cols.get("script"))
    c_dur = cols.get("episodeduration", cols.get("duration"))
    want = show_key(show_name)
    out: dict[int, TrackerRow] = {}
    for row in rows[header_at + 1:]:
        cell = lambda j: row[j] if j is not None and j < len(row) else None
        if show_key(str(cell(c_show) or "")) != want:
            continue
        m = re.search(r"\d+", str(cell(c_ep) or ""))
        if not m:
            continue
        ep = int(m.group())
        out[ep] = TrackerRow(ep, parse_duration(cell(c_dur)), script_id(cell(c_script)))
    return sorted(out.values(), key=lambda r: r.episode)
