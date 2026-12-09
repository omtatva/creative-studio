"""Give each word of the script a time, using the words a speech model heard.

The script supplies the words (so spelling and punctuation are right); the speech pass supplies the timing. Words heard but not in the script are
ignored. Script words with no matching heard word get a share of the time between their neighbours. A long script passage that was never spoken
(cut from the audio) is reported as 'unheard' and left out instead of being squeezed into a gap.
"""
from __future__ import annotations

import difflib
import re
from dataclasses import dataclass, field


@dataclass
class Heard:
    start: float
    end: float
    text: str


@dataclass
class Timed:
    start: float
    end: float
    text: str  # the script's own word, with its punctuation


@dataclass
class AlignStats:
    script_words: int = 0
    matched: int = 0
    match_pct: float = 0.0
    unheard: list[str] = field(default_factory=list)
    unscripted: list[str] = field(default_factory=list)


def norm(word: str) -> str:
    w = word.lower().replace("\u2019", "'")
    w = re.sub(r"[^a-z0-9']", "", w)
    return w.strip("'")


def align(script: str, heard: list[Heard], min_gap_per_word: float = 0.08, unheard_run: int = 10) -> tuple[list[Timed], AlignStats]:
    words = script.split()
    keys = [norm(w) for w in words]
    hkeys = [norm(h.text) for h in heard]
    stats = AlignStats(script_words=len(words))
    if not words or not heard:
        return [], stats

    sm = difflib.SequenceMatcher(None, keys, hkeys, autojunk=False)
    anchor: dict[int, int] = {}  # script index -> heard index
    for blk in sm.get_matching_blocks():
        for k in range(blk.size):
            anchor[blk.a + k] = blk.b + k
    stats.matched = len(anchor)
    stats.match_pct = round(100 * stats.matched / len(words), 1)

    # heard words in no matching block, in runs of 3+: speech that is not in the script
    used = set(anchor.values())
    run: list[str] = []
    for j, h in enumerate(heard):
        if j in used:
            if len(run) >= 3:
                stats.unscripted.append(" ".join(run))
            run = []
        else:
            run.append(h.text.strip())
    if len(run) >= 3:
        stats.unscripted.append(" ".join(run))

    out: list[Timed] = []
    i = 0
    prev_end = heard[0].start
    n = len(words)
    while i < n:
        if i in anchor:
            h = heard[anchor[i]]
            out.append(Timed(h.start, h.end, words[i]))
            prev_end = h.end
            i += 1
            continue
        j = i
        while j < n and j not in anchor:
            j += 1  # words[i:j] have no matching heard word
        next_start = heard[anchor[j]].start if j < n else heard[-1].end
        span = max(0.0, next_start - prev_end)
        count = j - i
        if count >= unheard_run and span < count * min_gap_per_word:
            stats.unheard.append(" ".join(words[i:j]))  # a passage the audio does not contain
        else:
            weights = [max(1, len(w)) for w in words[i:j]]
            total = sum(weights)
            t = prev_end
            step_floor = min_gap_per_word if span >= count * min_gap_per_word else span / count
            for w, wt in zip(words[i:j], weights):
                d = max(step_floor, span * wt / total) if span > 0 else min_gap_per_word
                out.append(Timed(t, t + d, w))
                t += d
            prev_end = max(prev_end, t)
        i = j
    return out, stats
