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
    """'8:48', '00:08:48', '528', 528 -> seconds; a plain number under 60 is minutes ('9.6' -> 576)."""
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
        n = float(s)
    except ValueError:
        return None
    return n * 60 if 0 < n < 60 else n


def script_id(link: object) -> str | None:
    m = re.search(r"/d/([A-Za-z0-9_-]{15,})", str(link or "")) or re.search(r"[?&]id=([A-Za-z0-9_-]{15,})", str(link or ""))
    return m.group(1) if m else None


_EPISODE_KEYS = ("episodeno", "episodenumber", "episode", "epno", "epnumber", "ep", "chapter", "chapterno")


def _find(keys: dict[str, int], exact: tuple[str, ...], contains: str | None = None) -> int | None:
    for k in exact:
        if k in keys:
            return keys[k]
    if contains:
        for k, j in keys.items():
            if contains in k:
                return j
    return None


def _header(rows: list[list[object]]) -> tuple[int, dict[str, int]] | None:
    """The row with the episode and script headings, among the first ones."""
    for i, row in enumerate(rows[:12]):
        keys = {_key(str(c)): j for j, c in enumerate(row) if _key(str(c))}
        if _find(keys, _EPISODE_KEYS) is not None and _find(keys, ("scriptlink", "script"), "script") is not None:
            return i, keys
    return None


def show_names(rows: list[list[object]]) -> list[str]:
    """The names in the "Show Name" column of one tab, for telling a person what the sheet does have."""
    head = _header(rows)
    if head is None:
        return []
    c_show = _find(head[1], ("showname", "show"))
    if c_show is None:
        return []
    return list(dict.fromkeys(n for row in rows[head[0] + 1:] if c_show < len(row) and (n := str(row[c_show]).strip())))


def parse_tracker(rows: list[list[object]], show_name: str) -> list[TrackerRow] | None:
    """Rows of one tab -> this show's episodes, or None when the tab has no episode + script columns in its first rows.

    Only two columns are needed: the episode ("Episode", "Episode No.", "EP", "Chapter"...) and the script link (any heading containing "script").
    A "Show Name" column, when there is one, keeps only this show's rows; an "Episode Duration" column, when there is one, enables the length check."""
    head = _header(rows)
    if head is None:
        return None
    header_at, cols = head
    c_ep = _find(cols, _EPISODE_KEYS)
    c_script = _find(cols, ("scriptlink", "script"), "script")
    c_show = _find(cols, ("showname", "show"))
    c_dur = _find(cols, ("episodeduration", "duration", "length", "runtime"))
    want = show_key(show_name)
    out: dict[int, TrackerRow] = {}
    for row in rows[header_at + 1:]:
        cell = lambda j: row[j] if j is not None and j < len(row) else None
        if c_show is not None and show_key(str(cell(c_show) or "")) != want:
            continue
        m = re.search(r"\d+", str(cell(c_ep) or ""))
        if not m:
            continue
        ep = int(m.group())
        out[ep] = TrackerRow(ep, parse_duration(cell(c_dur)), script_id(cell(c_script)))
    return sorted(out.values(), key=lambda r: r.episode)
