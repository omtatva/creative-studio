"""Probing, audio extraction and the ffmpeg encodes. The source file is only ever read."""
from __future__ import annotations

import os
import shutil
import subprocess
from dataclasses import dataclass
from fractions import Fraction


def ffmpeg_path() -> str:
    env = os.environ.get("FFMPEG")
    if env:
        return env
    found = shutil.which("ffmpeg")
    if found:
        return found
    import imageio_ffmpeg  # dev machines
    return imageio_ffmpeg.get_ffmpeg_exe()


@dataclass
class Probe:
    width: int
    height: int
    sar: float
    video_seconds: float
    audio_seconds: float | None
    fps: float
    size_bytes: int
    audio_codec: str | None = None

    @property
    def square(self) -> bool:
        return self.width == self.height and abs(self.sar - 1.0) < 0.01


def probe(path: str) -> Probe:
    import av
    with av.open(path) as c:
        v = c.streams.video[0]
        a = c.streams.audio[0] if c.streams.audio else None
        vsec = float(v.duration * v.time_base) if v.duration else float(c.duration) / 1_000_000
        asec = float(a.duration * a.time_base) if a is not None and a.duration else None
        sar = float(Fraction(v.sample_aspect_ratio)) if v.sample_aspect_ratio else 1.0
        return Probe(v.codec_context.width, v.codec_context.height, sar, vsec, asec, float(v.average_rate or 0), os.path.getsize(path),
                     a.codec_context.name if a is not None else None)


def run_ffmpeg(args: list[str], cwd: str | None = None) -> None:
    p = subprocess.run([ffmpeg_path(), "-hide_banner", "-loglevel", "error", "-y", *args], cwd=cwd, capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError("ffmpeg failed: " + (p.stderr or "")[-400:])


def extract_audio(video: str, wav: str) -> None:
    run_ffmpeg(["-i", video, "-vn", "-ac", "1", "-ar", "16000", wav])


def is_wide(p: Probe) -> bool:
    """A 16:9 (or close) landscape picture."""
    return p.height > 0 and abs(p.width * p.sar / p.height - 16 / 9) < 0.03


def square_filter(size: int, crop: bool) -> str:
    """Scale to size x size; a wide picture is first cut to its centre square when `crop` is set."""
    vf = "crop='min(iw,ih)':'min(iw,ih)'," if crop else ""
    return vf + f"scale={size}:{size}:flags=lanczos,setsar=1"


# ---- subtitled finals: encoded exactly like the client's kit ----
SRT_LIMIT = 495e6  # the kit's size limit for a final
KIT_SOUND_KBPS = 330  # what the kit sets aside for sound and container
COPY_AUDIO = ("aac", "mp3", "ac3", "eac3", "alac")  # sound that goes into an mp4 as it is


def kit_bitrate(seconds: float, source_bytes: int, video_kbps: int) -> tuple[int, float]:
    """(video kbps, target bytes), worked out the way the kit does it: the show's bitrate, never a file bigger than the source."""
    seconds = max(0.1, seconds)
    target = min(source_bytes, SRT_LIMIT * 0.95, seconds * (video_kbps + KIT_SOUND_KBPS) * 1000 / 8)
    return max(1200, int(target * 8 * 0.97 / seconds / 1000) - KIT_SOUND_KBPS), target


def encode(video: str, out: str, workdir: str, overlay: tuple[str, int] | None = None, size: int = 1080, kbps: int = 1800, threads: int = 4, crop: bool = False) -> None:
    """size x size H.264 with the source's own sound. `overlay` = (ffconcat list in workdir, strip y): the subtitle strips are laid over
    the picture at their times. `kbps` is the show's video bitrate. Like the kit, a file far from the target size is encoded again."""
    src = probe(video)
    base = square_filter(size, crop)
    args = ["-i", os.path.abspath(video)]
    if overlay:
        lst, y = overlay
        args += ["-f", "concat", "-safe", "0", "-i", os.path.basename(lst)]
        graph = f"[0:v]{base}[b];[1:v]format=rgba,setpts=PTS-STARTPTS[s];[b][s]overlay=0:{y}:eof_action=pass:format=auto,format=yuv420p[v]"
        args += ["-filter_complex", graph, "-map", "[v]", "-map", "0:a?"]
    else:
        args += ["-vf", base + ",format=yuv420p", "-map", "0:v:0", "-map", "0:a?"]
    codec = src.audio_codec or ""
    audio = ["-c:a", "copy"] if not codec or codec.startswith(COPY_AUDIO) else ["-c:a", "aac", "-b:a", "192k"]
    video_kbps, target = kit_bitrate(src.video_seconds, src.size_bytes, kbps)
    factor, written = 1.12, 0
    for _ in range(5):
        k = int(video_kbps * factor)
        run_ffmpeg([*args, "-c:v", "libx264", "-preset", "medium", "-profile:v", "high", "-b:v", f"{k}k", "-maxrate", f"{int(k * 1.3)}k",
                    "-bufsize", f"{k * 2}k", "-pix_fmt", "yuv420p", "-threads", str(threads), *audio, "-movflags", "+faststart",
                    os.path.abspath(out)], cwd=workdir)
        written = os.path.getsize(out)
        if 0.8 * target <= written <= SRT_LIMIT:
            break
        factor *= target / written
    if written > SRT_LIMIT:
        raise RuntimeError(f"could not get {os.path.basename(out)} under {SRT_LIMIT / 1e6:.0f} MB")


def frame_at(video: str, seconds: float, out_png: str, size: int = 1080, crop: bool = False) -> None:
    """One frame of the video at `seconds`, made square the same way the final is."""
    run_ffmpeg(["-ss", f"{max(0.0, seconds):.2f}", "-i", os.path.abspath(video), "-frames:v", "1", "-vf", square_filter(size, crop), os.path.abspath(out_png)])


# ---- upscale finals: like the client's kit - 1080x1080, about 480 MB and never 500 MB or more, the original's audio at AAC 192k ----
FINAL_TARGET = 480e6
FINAL_LIMIT = 500e6
AUDIO_KBPS = 192
SHARPEN = "unsharp=5:5:0.25:5:5:0"  # mild; applied to the picture only, before any subtitles


def target_kbps(seconds: float, target: float = FINAL_TARGET, audio_kbps: int = AUDIO_KBPS) -> int:
    """Video bitrate that lands the file at about `target` bytes (1.5% kept for the container)."""
    return max(400, min(40000, int(target * 8 * 0.985 / max(1.0, seconds) / 1000 - audio_kbps)))


def encode_final(picture: str, audio_src: str, out: str, workdir: str, kbps: int, overlay: tuple[str, int] | None = None, threads: int = 4) -> None:
    """picture: the enhanced 1080x1080 intermediate (no audio). The audio is the original's, re-encoded AAC 192k."""
    args = ["-i", os.path.abspath(picture), "-i", os.path.abspath(audio_src)]
    if overlay:
        lst, y = overlay
        args += ["-f", "concat", "-safe", "0", "-i", os.path.basename(lst),
                 "-filter_complex", f"[0:v]{SHARPEN}[p];[2:v]format=rgba[s];[p][s]overlay=0:{y}:eof_action=pass:format=auto,format=yuv420p[v]", "-map", "[v]"]
    else:
        args += ["-map", "0:v:0", "-vf", SHARPEN + ",format=yuv420p"]
    args += ["-map", "1:a:0?", "-c:v", "libx264", "-preset", "veryfast", "-tune", "grain", "-b:v", f"{kbps}k", "-maxrate", f"{int(kbps * 1.3)}k", "-bufsize", f"{kbps * 2}k",
             "-threads", str(threads), "-c:a", "aac", "-b:a", f"{AUDIO_KBPS}k", "-shortest", "-movflags", "+faststart", os.path.abspath(out)]
    run_ffmpeg(args, cwd=workdir)


def encode_to_size(picture: str, audio_src: str, out: str, workdir: str, seconds: float, overlay: tuple[str, int] | None = None, threads: int = 4,
                   target: float = FINAL_TARGET, limit: float = FINAL_LIMIT) -> int:
    """Encode, measure, and encode again a little lower if the file is not under `limit`. Returns the bytes written."""
    kbps = target_kbps(seconds, target)
    for factor in (1.0, 0.92, 0.84, 0.75):
        encode_final(picture, audio_src, out, workdir, int(kbps * factor), overlay, threads)
        size = os.path.getsize(out)
        if size < limit:
            return size
    raise RuntimeError(f"could not get {os.path.basename(out)} under {limit / 1e6:.0f} MB")
