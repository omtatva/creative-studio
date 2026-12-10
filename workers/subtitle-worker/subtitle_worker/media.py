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
        return Probe(v.codec_context.width, v.codec_context.height, sar, vsec, asec, float(v.average_rate or 0), os.path.getsize(path))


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


def encode(video: str, out: str, workdir: str, overlay: tuple[str, int] | None = None, size: int = 1080, kbps: int = 1800, threads: int = 4, crop: bool = False) -> None:
    """size x size H.264/AAC at the delivery bitrate. `overlay` = (ffconcat list in workdir, strip y): the subtitle strips are laid over
    the picture at their times."""
    base = square_filter(size, crop)
    args = ["-i", os.path.abspath(video)]
    if overlay:
        lst, y = overlay
        args += ["-f", "concat", "-safe", "0", "-i", os.path.basename(lst)]
        graph = f"[0:v]{base}[b];[1:v]format=rgba[s];[b][s]overlay=0:{y}:eof_action=pass:format=auto,format=yuv420p[v]"
        args += ["-filter_complex", graph, "-map", "[v]", "-map", "0:a?"]
    else:
        args += ["-vf", base + ",format=yuv420p", "-map", "0:v:0", "-map", "0:a?"]
    args += ["-c:v", "libx264", "-preset", "veryfast", "-b:v", f"{kbps}k", "-maxrate", f"{int(kbps * 1.3)}k", "-bufsize", f"{kbps * 2}k",
             "-threads", str(threads), "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", os.path.abspath(out)]
    run_ffmpeg(args, cwd=workdir)


def frame_at(video: str, seconds: float, out_png: str, size: int = 1080, crop: bool = False) -> None:
    """One frame of the video at `seconds`, made square the same way the final is."""
    run_ffmpeg(["-ss", f"{max(0.0, seconds):.2f}", "-i", os.path.abspath(video), "-frames:v", "1", "-vf", square_filter(size, crop), os.path.abspath(out_png)])
