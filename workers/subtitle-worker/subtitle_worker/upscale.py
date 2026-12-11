"""Upscale and Upscale + SRT: the client's UpscaleKit run, done inside Feedo with our own AI enhance instead of the Vmake website.

upscale:       one final - the AI-enhanced 1080x1080 video (about 480 MB, under 500 MB, the original audio at AAC 192k)
upscale_show:  three files - that clean video (for the "Upscaled" folder), the same picture with the subtitles burned in plus the .srt
               (for the "Upscaled + SRT" folder)

Grades, as in the kit:  GREEN deliver  ·  AMBER deliver, no script so the subtitles come from the audio (names may be misspelled)  ·
RED do not deliver (the SRT checks failed, or the script does not match what is said). Subtitles are made BEFORE the GPU work, so a wrong
script costs a minute of speech recognition, not an episode of GPU time.
"""
from __future__ import annotations

import base64
import os
import tempfile
import threading
import time

from . import asr, media
from .align import Timed, align
from .ass import rules_for
from .cues import Cue, make_cues_fit, to_srt
from .looks import FONT, look_for, write_overlay
from .script_text import clean_script, read_script

UPSCALE_MODES = ("upscale", "upscale_show")
PROOF_FRAMES = 8


def check_cues(cues: list[Cue], seconds: float, lines_of=None, max_lines: int = 1) -> tuple[list[str], list[str]]:
    """The kit's SRT checks. Problems (RED): out of order, overlapping, past the end of the video, more lines than the look allows,
    empty. Warnings: long silences without a subtitle."""
    probs, warns = [], []
    if not cues:
        return ["the subtitles are empty"], warns
    prev = None
    for i, c in enumerate(cues, 1):
        text = " ".join(c.words).strip()
        if not text:
            probs.append(f"subtitle {i} is empty")
        if c.end <= c.start:
            probs.append(f"subtitle {i} ends before it starts")
        if c.end > seconds + 0.5:
            probs.append(f"subtitle {i} runs past the end of the video")
        if lines_of is not None and len(lines_of(text)) > max_lines:
            probs.append(f"subtitle {i} needs {len(lines_of(text))} lines")
        if prev is not None:
            if c.start < prev.start:
                probs.append(f"subtitle {i} is out of order")
            elif c.start < prev.end - 0.01:
                probs.append(f"subtitles {i - 1} and {i} overlap")
            elif c.start - prev.end > 20:
                warns.append(f"{c.start - prev.end:.0f}s with no subtitle before subtitle {i}")
        prev = c
    return probs[:5], warns[:5]


def heard_words(heard) -> list[Timed]:
    """No script: the words as heard become the subtitles (AMBER)."""
    return [Timed(h.start, h.end, h.text.strip()) for h in heard if h.text.strip()]


def make_proof(video: str, cues: list[Cue], out_jpg: str, title: str, verdict: str, size: int = 280) -> str:
    """One sheet: 8 frames of the subtitled video, each with the subtitle line that should be on it. A mismatch = the timing is off."""
    from PIL import Image, ImageDraw, ImageFont
    picks = [cues[round(i * (len(cues) - 1) / (PROOF_FRAMES - 1))] for i in range(PROOF_FRAMES)] if len(cues) >= PROOF_FRAMES else list(cues)
    line_h, head = 52, 64
    rows = max(1, (len(picks) + 3) // 4)
    sheet = Image.new("RGB", (size * 4, head + rows * (size + line_h)), "white")
    d = ImageDraw.Draw(sheet)
    big, small = ImageFont.truetype(FONT, 18), ImageFont.truetype(FONT, 12)
    d.text((10, 8), f"{title} - {len(cues)} subtitles - {verdict}", fill="black", font=big)
    d.text((10, 38), "Each frame should show the line printed under it.", fill=(90, 90, 90), font=small)
    with tempfile.TemporaryDirectory(prefix="subw-proof-") as tmp:
        for n, c in enumerate(picks):
            at = (c.start + c.end) / 2
            png = os.path.join(tmp, f"{n}.png")
            media.run_ffmpeg(["-ss", f"{at:.2f}", "-i", os.path.abspath(video), "-frames:v", "1", "-vf", f"scale={size}:{size}", png])
            x, y = (n % 4) * size, head + (n // 4) * (size + line_h)
            with Image.open(png) as im:
                sheet.paste(im.convert("RGB"), (x, y))
            text = " ".join(" ".join(c.words).split())
            d.text((x + 6, y + size + 4), f"{int(at // 60)}:{at % 60:04.1f}  #{cues.index(c) + 1}", fill=(90, 90, 90), font=small)
            d.text((x + 6, y + size + 22), text if len(text) <= 40 else text[:38] + "...", fill="black", font=small)
    sheet.save(out_jpg, quality=72)
    return out_jpg


def run(video: str, script: str | None, mode: str, out_dir: str, name: str, style: str = "house", expect_seconds: float | None = None,
        model: str = "small", fallback_model: str | None = "large-v3-turbo", ok_pct: float = 85.0, retry_below: float = 90.0, retry_floor: float = 50.0,
        threads: int = 4, size: int = 1080, dur_tol: float = 3.0, av_tol: float = 1.0, crop16x9: bool = False, alt_scripts=None,
        enhancer=None, enhance_fn=None) -> dict:
    """Returns the same shape as pipeline.run, plus grade, proof (JPEG path) and targets [(path, "upscaled" | "final")]."""
    from . import pipeline as P
    if mode not in UPSCALE_MODES:
        raise ValueError(f"mode must be one of {UPSCALE_MODES}")
    os.makedirs(out_dir, exist_ok=True)
    burned = mode == "upscale_show"
    res: dict = {"name": name, "mode": mode, "style": style if burned else None, "status": "ok", "grade": "GREEN", "reasons": [], "warnings": [],
                 "files": [], "targets": [], "proof": None, "timings": {}}
    t0 = time.time()
    src = media.probe(video)
    res["source"] = {"width": src.width, "height": src.height, "seconds": round(src.video_seconds, 1), "bytes": src.size_bytes}
    reasons = P._checks(src, mode, expect_seconds, dur_tol, av_tol, crop16x9)
    crop = crop16x9 and not src.square and media.is_wide(src)
    if reasons:
        res.update(status="flagged", grade="RED", reasons=reasons)
        res["timings"]["total_s"] = round(time.time() - t0, 1)
        return res

    with tempfile.TemporaryDirectory(prefix="subw-up-") as work:
        # The GPU starts at once and the subtitles are made meanwhile on the CPU (about 3 minutes saved per episode). If the subtitles turn
        # the episode RED (wrong script, failed checks), the GPU is stopped right away, so a wrong episode costs only those minutes.
        inter = os.path.join(work, "enhanced.mkv")
        stop, gpu = threading.Event(), {}

        def do_enhance():
            t = time.time()
            try:
                if enhance_fn is not None:  # tests
                    gpu["info"] = enhance_fn(video, inter, crop, size)
                else:
                    from .enhance import enhance_video
                    gpu["info"] = enhance_video(video, inter, media.ffmpeg_path(), crop=crop, size=size, enhancer=enhancer, stop=stop)
            except BaseException as e:  # noqa: BLE001 - re-raised in the main thread
                gpu["error"] = e
            gpu["s"] = round(time.time() - t, 1)

        gth = threading.Thread(target=do_enhance, daemon=True)
        gth.start()

        def red(**kw):
            stop.set()
            gth.join()
            res.update(status="flagged", grade="RED", **kw)
            res["timings"]["total_s"] = round(time.time() - t0, 1)
            return res

        try:
            cues, look = None, None
            if burned:
                look = look_for(style, size, size)
                wav = os.path.join(work, "audio.wav")
                t = time.time(); media.extract_audio(video, wav); res["timings"]["audio_s"] = round(time.time() - t, 1)
                t = time.time()
                heard = asr.transcribe(wav, model, threads)
                if script:
                    text = clean_script(read_script(script))
                    words, stats = align(text, heard)
                    used = model
                    if P.should_retry(stats.match_pct, retry_below, retry_floor, fallback_model, model):
                        heard2 = asr.transcribe(wav, fallback_model, threads)
                        words2, stats2 = align(text, heard2)
                        if stats2.match_pct > stats.match_pct:
                            words, stats, used, heard = words2, stats2, fallback_model, heard2
                    res["speech_model"] = used
                    res["script"] = {"words": stats.script_words, "match_pct": stats.match_pct, "unheard_passages": len(stats.unheard), "unscripted_passages": len(stats.unscripted)}
                    if stats.match_pct < ok_pct:
                        why = f"script matches only {stats.match_pct}% of what is said (needs {ok_pct}%) - wrong video or wrong script?"
                        hint = P.looks_like(heard, alt_scripts, ok_pct)
                        if hint:
                            why += f" It looks like EP {hint[0]} ({hint[1]}%)."
                        res["timings"]["speech_s"] = round(time.time() - t, 1)
                        return red(reasons=[why])
                else:
                    words = heard_words(heard)
                    res["speech_model"] = model
                    res["grade"] = "AMBER"
                    res["warnings"].append("No script in the sheet: subtitles are from the audio, so names may be misspelled.")
                res["timings"]["speech_s"] = round(time.time() - t, 1)
                cues = make_cues_fit(words, look.fits, look.max_words, 4.0 if look.max_lines == 1 else 4.5)
                res["cues"] = len(cues)
                probs, warns = check_cues(cues, src.video_seconds, look.lines, look.max_lines)
                res["warnings"] += warns
                if probs:
                    return red(reasons=["Subtitle checks failed: " + "; ".join(probs)])
        except BaseException:  # a crash or a platform stop while making subtitles: stop the GPU too
            stop.set()
            gth.join(timeout=60)
            raise

        # ---- wait for the GPU part: every frame enhanced once into a high-quality intermediate ------------------------------
        gth.join()
        if "error" in gpu:
            raise gpu["error"]
        res["timings"]["enhance_s"] = gpu["s"]
        res["enhance"] = gpu["info"]

        # ---- the finals, encoded side by side --------------------------------------------------------------------------------
        up_dir = os.path.join(out_dir, "upscaled")
        if burned:  # the clean video has the same name as the subtitled one
            os.makedirs(up_dir, exist_ok=True)
        clean = os.path.join(up_dir if burned else out_dir, f"{name}.mp4")
        jobs = [(clean, None)]
        subbed = None
        if burned:
            subbed = os.path.join(out_dir, f"{name}.mp4")
            jobs.append((subbed, write_overlay(cues, look, work, src.video_seconds)))
        errors: list[BaseException] = []
        t = time.time()

        def enc(out, overlay):
            try:
                media.encode_to_size(inter, video, out, work, src.video_seconds, overlay, max(2, threads // len(jobs)))
            except BaseException as e:  # noqa: BLE001 - re-raised below
                errors.append(e)

        ths = [threading.Thread(target=enc, args=j) for j in jobs]
        for th in ths:
            th.start()
        for th in ths:
            th.join()
        if errors:
            raise errors[0]
        res["timings"]["encode_s"] = round(time.time() - t, 1)

        bad, outs = [], []
        for path in [p for p, _ in jobs]:
            o = media.probe(path)
            outs.append({"name": os.path.basename(path), "width": o.width, "height": o.height, "seconds": round(o.video_seconds, 1), "bytes": o.size_bytes})
            if (o.width, o.height) != (size, size) or not o.square:
                bad.append(f"{os.path.basename(path)} is {o.width}x{o.height}, not {size}x{size} square")
            if abs(o.video_seconds - src.video_seconds) > 0.5:
                bad.append(f"{os.path.basename(path)} is {o.video_seconds:.1f}s long, the source is {src.video_seconds:.1f}s")
            if o.size_bytes >= media.FINAL_LIMIT:
                bad.append(f"{os.path.basename(path)} is {o.size_bytes / 1e6:.0f} MB (must be under 500 MB)")
        res["outputs"] = outs
        res["targets"].append((clean, "upscaled" if burned else "final"))
        if burned:
            res["targets"].append((subbed, "final"))
            srt = os.path.join(out_dir, f"{name}.srt")
            with open(srt, "w", encoding="utf-8") as f:
                f.write(to_srt(cues, rules_for("solid"), look.lines))
            res["targets"].append((srt, "final"))
            t = time.time()
            res["proof"] = make_proof(subbed, cues, os.path.join(out_dir, f"{name}.proof.jpg"), name, res["grade"])
            res["timings"]["proof_s"] = round(time.time() - t, 1)
        res["files"] = [p for p, _ in res["targets"]]
        if bad:
            res.update(status="flagged", grade="RED", reasons=bad)
    res["timings"]["total_s"] = round(time.time() - t0, 1)
    return res


def proof_b64(path: str | None, limit: int = 240_000) -> str | None:
    """The proof sheet as base64 for Feedo (None when there is none or it is too big)."""
    if not path or not os.path.exists(path):
        return None
    with open(path, "rb") as f:
        b = base64.b64encode(f.read()).decode("ascii")
    return b if len(b) <= limit else None
