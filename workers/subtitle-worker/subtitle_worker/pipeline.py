"""One episode, start to finish. Returns a plain dict: status ok | flagged, the reasons, the numbers and the files made."""
from __future__ import annotations

import os
import tempfile
import time

from . import asr, media
from .align import align
from .ass import to_ass, rules_for
from .cues import make_cues, to_srt
from .script_text import clean_script, read_script

MODES = ("srt", "resize", "burn")


def should_retry(match_pct: float, retry_below: float, retry_floor: float, fallback: str | None, model: str) -> bool:
    """A second, heavier speech pass only helps a script that is close but not quite there. Below the floor the script is for another
    episode or the video is the wrong one: say so at once instead of spending minutes on a second pass."""
    return bool(fallback) and fallback != model and retry_floor <= match_pct < retry_below


def _checks(p: media.Probe, mode: str, expect_seconds: float | None, dur_tol: float, av_tol: float) -> list[str]:
    reasons = []
    if mode in ("resize", "burn") and not p.square:
        reasons.append(f"not 1:1 (picture is {p.width}x{p.height})")
    if p.audio_seconds is not None and abs(p.audio_seconds - p.video_seconds) > av_tol:
        reasons.append(f"audio ({p.audio_seconds:.1f}s) is not the same length as the picture ({p.video_seconds:.1f}s)")
    if expect_seconds is not None and abs(p.video_seconds - expect_seconds) > dur_tol:
        reasons.append(f"length {p.video_seconds:.1f}s differs from the expected {expect_seconds:.1f}s")
    return reasons


def run(video: str, script: str | None, mode: str, out_dir: str, name: str, style: str = "yellow", expect_seconds: float | None = None,
        model: str = "small", fallback_model: str | None = "large-v3-turbo", ok_pct: float = 85.0, retry_below: float = 90.0, retry_floor: float = 50.0,
        threads: int = 4, size: int = 1080, kbps: int = 1800, dur_tol: float = 3.0, av_tol: float = 1.0, also_srt: bool = False,
        font: str = "Arial", fontsdir: str | None = None) -> dict:
    if mode not in MODES:
        raise ValueError(f"mode must be one of {MODES}")
    os.makedirs(out_dir, exist_ok=True)
    res: dict = {"name": name, "mode": mode, "style": style if mode == "burn" else None, "status": "ok", "reasons": [], "files": [], "timings": {}}
    t0 = time.time()

    src = media.probe(video)
    res["source"] = {"width": src.width, "height": src.height, "seconds": round(src.video_seconds, 1), "bytes": src.size_bytes}
    reasons = _checks(src, mode, expect_seconds, dur_tol, av_tol)
    if reasons:
        res.update(status="flagged", reasons=reasons)  # nothing more is spent on a video that fails its checks
        res["timings"]["total_s"] = round(time.time() - t0, 1)
        return res

    with tempfile.TemporaryDirectory(prefix="subw-") as work:
        if mode in ("srt", "burn"):
            if not script:
                raise ValueError("a script is required for srt and burn")
            text = clean_script(read_script(script))
            wav = os.path.join(work, "audio.wav")
            t = time.time(); media.extract_audio(video, wav); res["timings"]["audio_s"] = round(time.time() - t, 1)
            t = time.time()
            heard = asr.transcribe(wav, model, threads)
            words, stats = align(text, heard)
            used = model
            if should_retry(stats.match_pct, retry_below, retry_floor, fallback_model, model):
                heard2 = asr.transcribe(wav, fallback_model, threads)
                words2, stats2 = align(text, heard2)
                if stats2.match_pct > stats.match_pct:
                    words, stats, used = words2, stats2, fallback_model
            res["timings"]["speech_s"] = round(time.time() - t, 1)
            res["speech_model"] = used
            res["script"] = {"words": stats.script_words, "match_pct": stats.match_pct, "unheard_passages": len(stats.unheard), "unscripted_passages": len(stats.unscripted)}
            cues = make_cues(words, rules_for(style) if mode == "burn" else rules_for("solid"))
            res["cues"] = len(cues)
            if stats.match_pct < ok_pct:
                draft = os.path.join(out_dir, f"{name}.draft.srt")
                with open(draft, "w", encoding="utf-8") as f:
                    f.write(to_srt(cues, rules_for("solid")))
                res.update(status="flagged", reasons=[f"script matches only {stats.match_pct}% of what is said (needs {ok_pct}%) - wrong video or wrong script?"])
                res["files"].append(draft)
                res["timings"]["total_s"] = round(time.time() - t0, 1)
                return res
            if mode == "srt" or also_srt:
                path = os.path.join(out_dir, f"{name}.srt")
                with open(path, "w", encoding="utf-8") as f:
                    f.write(to_srt(cues, rules_for(style) if mode == "burn" else rules_for("solid")))
                res["files"].append(path)

        if mode in ("resize", "burn"):
            ass_name = None
            if mode == "burn":
                ass_name = "subs.ass"
                with open(os.path.join(work, ass_name), "w", encoding="utf-8") as f:
                    f.write(to_ass(cues, style, size, size, font))
            out = os.path.join(out_dir, f"{name}.mp4")
            t = time.time(); media.encode(video, out, work, ass_name, size, kbps, threads, fontsdir); res["timings"]["encode_s"] = round(time.time() - t, 1)
            o = media.probe(out)
            bad = []
            if (o.width, o.height) != (size, size) or not o.square:
                bad.append(f"output is {o.width}x{o.height}, not {size}x{size} square")
            if abs(o.video_seconds - src.video_seconds) > 0.5:
                bad.append(f"output length {o.video_seconds:.1f}s differs from the source {src.video_seconds:.1f}s")
            res["output"] = {"width": o.width, "height": o.height, "seconds": round(o.video_seconds, 1), "bytes": o.size_bytes}
            res["files"].append(out)
            if bad:
                res.update(status="flagged", reasons=bad)
    res["timings"]["total_s"] = round(time.time() - t0, 1)
    return res
