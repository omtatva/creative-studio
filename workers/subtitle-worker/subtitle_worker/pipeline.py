"""One episode, start to finish. Returns a plain dict: status ok | flagged, the reasons, the numbers and the files made."""
from __future__ import annotations

import os
import re
import tempfile
import time

from . import asr, media
from .align import align
from .ass import rules_for
from .cues import make_cues, make_cues_fit, to_srt
from .looks import STYLES, look_for, write_overlay
from .script_text import clean_script, read_script

# show:   the client's SRT run - subtitles burned at 1080 in the show's look, in the show's finals folder (the .srt only when asked)
# burn:   the same picture, generic finals folder and naming
# resize: 1080 copy, no subtitles
# srt:    the .srt file only (older jobs)
# upscale, upscale_show: AI-enhanced finals (GPU worker) - see upscale.py
MODES = ("srt", "resize", "burn", "show", "upscale", "upscale_show")
BURNED = ("burn", "show")


def should_retry(match_pct: float, retry_below: float, retry_floor: float, fallback: str | None, model: str) -> bool:
    """A second, heavier speech pass only helps a script that is close but not quite there. Below the floor the script is for another
    episode or the video is the wrong one: say so at once instead of spending minutes on a second pass."""
    return bool(fallback) and fallback != model and retry_floor <= match_pct < retry_below


def _checks(p: media.Probe, mode: str, expect_seconds: float | None, dur_tol: float, av_tol: float, crop16x9: bool = False) -> list[str]:
    reasons = []
    if mode != "srt" and not p.square and not (crop16x9 and media.is_wide(p)):
        reasons.append(f"not 1:1 (picture is {p.width}x{p.height})" + ("" if crop16x9 else "; turn on 16:9 crop in the show settings if it should be cut to square"))
    if p.audio_seconds is not None and abs(p.audio_seconds - p.video_seconds) > av_tol:
        reasons.append(f"audio ({p.audio_seconds:.1f}s) is not the same length as the picture ({p.video_seconds:.1f}s)")
    if expect_seconds is not None and abs(p.video_seconds - expect_seconds) > dur_tol:
        reasons.append(f"length {p.video_seconds:.1f}s differs from the expected {expect_seconds:.1f}s")
    return reasons


def run(video: str, script: str | None, mode: str, out_dir: str, name: str, style: str = "yellow", expect_seconds: float | None = None,
        model: str = "small", fallback_model: str | None = "large-v3-turbo", ok_pct: float = 85.0, retry_below: float = 90.0, retry_floor: float = 50.0,
        threads: int = 4, size: int = 1080, kbps: int = 1800, dur_tol: float = 3.0, av_tol: float = 1.0, also_srt: bool = False,
        crop16x9: bool = False, alt_scripts=None) -> dict:
    """alt_scripts: optional callable -> {episode: script text} of the neighbouring episodes, tried when the script does not match."""
    if mode not in MODES:
        raise ValueError(f"mode must be one of {MODES}")
    if mode in ("upscale", "upscale_show"):
        from . import upscale
        return upscale.run(video, script, mode, out_dir, name, style, expect_seconds, model, fallback_model, ok_pct, retry_below, retry_floor,
                           threads, size, dur_tol, av_tol, crop16x9, alt_scripts)
    os.makedirs(out_dir, exist_ok=True)
    res: dict = {"name": name, "mode": mode, "style": style if mode in BURNED else None, "status": "ok", "reasons": [], "files": [], "timings": {}}
    t0 = time.time()

    src = media.probe(video)
    res["source"] = {"width": src.width, "height": src.height, "seconds": round(src.video_seconds, 1), "bytes": src.size_bytes}
    reasons = _checks(src, mode, expect_seconds, dur_tol, av_tol, crop16x9)
    crop = crop16x9 and not src.square and media.is_wide(src)
    if reasons:
        res.update(status="flagged", reasons=reasons)  # nothing more is spent on a video that fails its checks
        res["timings"]["total_s"] = round(time.time() - t0, 1)
        return res

    with tempfile.TemporaryDirectory(prefix="subw-") as work:
        look = look_for(style) if mode in BURNED else None
        if mode != "resize":
            if not script:
                raise ValueError("a script is required to make subtitles")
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
            if look:
                cues = make_cues_fit(words, look.fits, look.max_words, 4.0 if look.max_lines == 1 else 4.5)
                lines_of = look.lines
            else:
                cues, lines_of = make_cues(words, rules_for("solid")), None
            res["cues"] = len(cues)
            if stats.match_pct < ok_pct:
                draft = os.path.join(out_dir, f"{name}.draft.srt")
                with open(draft, "w", encoding="utf-8") as f:
                    f.write(to_srt(cues, rules_for("solid"), lines_of))
                why = f"script matches only {stats.match_pct}% of what is said (needs {ok_pct}%) - wrong video or wrong script?"
                hint = looks_like(heard, alt_scripts, ok_pct)
                if hint:
                    why += f" It looks like EP {hint[0]} ({hint[1]}%)."
                res.update(status="flagged", reasons=[why])
                res["files"].append(draft)
                res["timings"]["total_s"] = round(time.time() - t0, 1)
                return res
            if mode == "srt" or also_srt:
                path = os.path.join(out_dir, f"{name}.srt")
                with open(path, "w", encoding="utf-8") as f:
                    f.write(to_srt(cues, rules_for("solid"), lines_of))
                res["files"].append(path)

        if mode != "srt":
            overlay = None
            if look:
                look = look_for(style, size, size)
                overlay = write_overlay(cues, look, work, src.video_seconds)
            out = os.path.join(out_dir, f"{name}.mp4")
            t = time.time(); media.encode(video, out, work, overlay, size, kbps, threads, crop); res["timings"]["encode_s"] = round(time.time() - t, 1)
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


def looks_like(heard, alt_scripts, ok_pct: float) -> tuple[int, float] | None:
    """The neighbouring episode whose script matches what is said, if one does."""
    if not alt_scripts:
        return None
    try:
        alts = alt_scripts() or {}
    except Exception:  # noqa: BLE001 - a hint is optional
        return None
    best = None
    for n, text in alts.items():
        if not text:
            continue
        pct = align(clean_script(text), heard)[1].match_pct
        if pct >= ok_pct and (best is None or pct > best[1]):
            best = (n, pct)
    return best


def _sample_line(script_text: str | None) -> str:
    """A real line from the episode's script for the preview, or a stand-in."""
    if script_text:
        for sent in re.split(r"(?<=[.!?])\s+", clean_script(script_text)):
            words = sent.split()
            if 5 <= len(words) <= 9:
                return " ".join(words)
    return "I never asked you to come back here."


def preview(video: str, out_dir: str, script_text: str | None = None, at: float = 60.0, crop16x9: bool = False, size: int = 1080, width: int = 720,
            upscale: bool = False, enhancer=None) -> dict:
    """One frame of the episode with each look on it: {style: jpeg path}, plus the line used. Nothing is uploaded to Drive.
    upscale: the looks are drawn on the AI-enhanced frame, and an "upscale" image shows the centre of the frame before | after."""
    os.makedirs(out_dir, exist_ok=True)
    src = media.probe(video)
    crop = crop16x9 and not src.square and media.is_wide(src)
    t = at if src.video_seconds > at + 1 else src.video_seconds / 2
    frame = os.path.join(out_dir, "frame.png")
    media.frame_at(video, t, frame, size, crop)
    line = _sample_line(script_text)
    from PIL import Image
    base = Image.open(frame).convert("RGBA")
    if upscale:
        import numpy as np
        from .enhance import shared
        enh = enhancer or shared()
        rgb = np.asarray(base.convert("RGB"))
        after = Image.fromarray(enh.frame_u8(rgb))
        c = size // 4
        box = (c, c, size - c, size - c)
        pair = Image.new("RGB", (2 * (size - 2 * c) + 8, size - 2 * c), "white")
        pair.paste(base.convert("RGB").crop(box), (0, 0))
        pair.paste(after.crop(box), (size - 2 * c + 8, 0))
        up = os.path.join(out_dir, "upscale.jpg")
        pair.resize((width, round(width * pair.height / pair.width)), Image.LANCZOS).save(up, quality=85)
        base = after.convert("RGBA")
    out = {"line": line, "seconds": round(t, 1), "source": {"width": src.width, "height": src.height}, "files": {}}
    for st in STYLES:
        look = look_for(st, size, size)
        y0, _ = look.region()
        im = base.copy()
        im.alpha_composite(look.render(look.lines(line)), (0, y0))
        path = os.path.join(out_dir, f"{st}.jpg")
        im.convert("RGB").resize((width, width), Image.LANCZOS).save(path, quality=82)
        out["files"][st] = path
    if upscale:
        out["files"]["upscale"] = os.path.join(out_dir, "upscale.jpg")
    return out
