"""AI enhance ("Vmake-like"): a 1080x1080 picture made clearer frame by frame on the GPU.

The look was measured against the client's Vmake Quality 2K output on a real episode:
- everywhere in focus: Real-ESRGAN general (denoise 0.5) on a 540 copy, merged with the original's own fine detail, then a
  focus-gated detail boost (grass, leaves and cloth match Vmake's texture); blurred background stays blurred;
- on in-focus faces: Real-ESRGAN general (denoise 1.0) on an 810 copy, sharpened only on edges (brows, lashes, eyes, lips) with
  the skin smoothed, a little extra on the eyes;
- every pixel is kept near the original's local range (soft knee) so edges get no bright or dark rims;
- a fixed tone curve: blacks a touch deeper, saturation +3%.

Models (all commercial-use licences): Real-ESRGAN realesr-general-x4v3 + wdn (BSD-3-Clause), RetinaFace from facexlib (MIT).
torch and facexlib are only needed here; the CPU subtitle image never imports this module.
"""
from __future__ import annotations

import os
import subprocess
import threading
import queue
from dataclasses import dataclass

WEIGHTS = os.environ.get("ENHANCE_WEIGHTS", "/models/enhance")
GENERAL = "realesr-general-x4v3.pth"
GENERAL_WDN = "realesr-general-wdn-x4v3.pth"
FACE_DET = "detection_Resnet50_Final.pth"

# The look, as finalised with the user (2026-12-10): "Vmake jaisa" with a little extra on the eyes.
BG_FINE, BG_MID = 1.4, 0.6
EDGE_FINE, EDGE_MID, SKIN_SMOOTH, EYE_BOOST = 2.0, 0.8, 0.6, 0.9
EDGE_T0, EDGE_T1 = 0.003, 0.012
FOCUS_LO, FOCUS_HI = 0.0012, 0.004
SATURATION = 1.03
# Tone curve (input -> output, all channels): Vmake's blacks are about two levels deeper, the rest is unchanged.
TONE_X = (0.0, 0.03, 0.06, 0.10, 0.20, 0.40, 0.80, 1.0)
TONE_Y = (0.0, 0.022, 0.052, 0.092, 0.194, 0.398, 0.797, 0.995)
FACE_EVERY = 6          # faces are looked for every N frames (and on a cut); boxes are reused in between
FACE_MARGIN = 48        # px of picture kept around the face masks when only that part goes through the face model
FACE_GRID = 64          # the face area is rounded out to this grid, so the GPU sees few different sizes
SIZE = 1080


def _torch():
    import torch
    import torch.nn as nn
    import torch.nn.functional as F
    return torch, nn, F


def build_srvgg():
    """Real-ESRGAN's SRVGGNetCompact (x4, 32 convs, PReLU), written out here so no basicsr / realesrgan package is needed."""
    torch, nn, F = _torch()

    class SRVGGNetCompact(nn.Module):
        def __init__(self, num_feat=64, num_conv=32, upscale=4):
            super().__init__()
            self.upscale = upscale
            self.body = nn.ModuleList([nn.Conv2d(3, num_feat, 3, 1, 1), nn.PReLU(num_feat)])
            for _ in range(num_conv):
                self.body.append(nn.Conv2d(num_feat, num_feat, 3, 1, 1))
                self.body.append(nn.PReLU(num_feat))
            self.body.append(nn.Conv2d(num_feat, 3 * upscale * upscale, 3, 1, 1))
            self.up = nn.PixelShuffle(upscale)

        def forward(self, x):
            out = x
            for layer in self.body:
                out = layer(out)
            return self.up(out) + F.interpolate(x, scale_factor=self.upscale, mode="nearest")

    return SRVGGNetCompact()


def load_general(denoise: float, device: str, weights: str = WEIGHTS):
    """realesr-general-x4v3 blended with its 'wdn' twin: denoise 0 = sharpest, 1 = cleanest (Real-ESRGAN's own -dn option)."""
    torch, _, _ = _torch()
    a = torch.load(os.path.join(weights, GENERAL), map_location="cpu", weights_only=True)["params"]
    if denoise > 0:
        b = torch.load(os.path.join(weights, GENERAL_WDN), map_location="cpu", weights_only=True)["params"]
        a = {k: (1 - denoise) * a[k] + denoise * b[k] for k in a}
    m = build_srvgg()
    m.load_state_dict(a)
    m = m.eval().to(device)
    return m.half() if device != "cpu" else m


@dataclass
class Faces:
    face: object   # 1x1xHxW soft mask of in-focus faces
    eyes: object   # 1x1xHxW soft mask of their eyes
    count: int


class Enhancer:
    def __init__(self, device: str | None = None, weights: str = WEIGHTS, tile: int = 540, detect_faces: bool = True):
        torch, _, _ = _torch()
        self.torch = torch
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        self.half = self.device != "cpu"
        self.tile = tile
        self.bg_model = load_general(0.5, self.device, weights)
        self.face_model = load_general(1.0, self.device, weights)
        # No cudnn.benchmark: the face crops change size from scene to scene and every new size would be re-tuned (slower over a whole episode).
        if self.device != "cpu":  # the NHWC layout the GPU prefers; same picture
            for m in (self.bg_model, self.face_model):
                m.to(memory_format=torch.channels_last)
        self.det = None
        if detect_faces:
            from facexlib.detection import init_detection_model
            self.det = init_detection_model("retinaface_resnet50", half=False, device=self.device, model_rootpath=weights)
        x = torch.tensor(TONE_X)
        y = torch.tensor(TONE_Y)
        self.tone_x, self.tone_y = x.to(self.device), y.to(self.device)
        self._faces: Faces | None = None
        self._since = 0
        self._last_small = None

    # ---- helpers ---------------------------------------------------------------------------------------------------
    def gauss(self, x, sigma: float):
        torch, _, F = _torch()
        r = max(1, int(3 * sigma))
        g = torch.exp(-((torch.arange(2 * r + 1, device=x.device) - r) ** 2) / (2 * sigma ** 2))
        g = (g / g.sum()).to(x.dtype)
        c = x.shape[1]
        x = F.pad(x, (r, r, r, r), mode="reflect")
        x = F.conv2d(x, g.view(1, 1, 1, -1).repeat(c, 1, 1, 1), groups=c)
        return F.conv2d(x, g.view(1, 1, -1, 1).repeat(c, 1, 1, 1), groups=c)

    @staticmethod
    def gray(x):
        return 0.299 * x[:, 0:1] + 0.587 * x[:, 1:2] + 0.114 * x[:, 2:3]

    def focus(self, x):
        """1 where the picture has real detail (in focus), 0 on flat or blurred (bokeh) areas."""
        g = self.gray(x)
        e = self.gauss((g - self.gauss(g, 1.0)).abs(), 4.0)
        return ((e - FOCUS_LO) / (FOCUS_HI - FOCUS_LO)).clamp(0, 1)

    def ai(self, model, x, pre: int):
        torch, _, F = _torch()
        y = F.interpolate(x, size=(pre, pre), mode="bicubic", antialias=True)
        y = self._tiles(model, y.half() if self.half else y).float()
        return F.interpolate(y, size=x.shape[-2:], mode="bicubic", antialias=True).clamp(0, 1)

    def _tiles(self, model, x, pad: int = 16):
        torch = self.torch
        _, _, h, w = x.shape
        t = self.tile
        if max(h, w) <= t:
            return model(x)
        out, s = None, None
        for y0 in range(0, h, t):
            for x0 in range(0, w, t):
                ya, yb, xa, xb = max(0, y0 - pad), min(h, y0 + t + pad), max(0, x0 - pad), min(w, x0 + t + pad)
                o = model(x[:, :, ya:yb, xa:xb])
                if s is None:
                    s = o.shape[2] // (yb - ya)
                    out = torch.empty((1, 3, h * s, w * s), dtype=o.dtype, device=o.device)
                ty, tx = (y0 - ya) * s, (x0 - xa) * s
                hh, ww = (min(h, y0 + t) - y0) * s, (min(w, x0 + t) - x0) * s
                out[:, :, y0 * s:y0 * s + hh, x0 * s:x0 * s + ww] = o[:, :, ty:ty + hh, tx:tx + ww]
        return out

    def face_box(self, mask) -> tuple[int, int, int, int] | None:
        """The part of the frame the face masks touch, plus a margin, on a coarse grid: (y0, y1, x0, x1)."""
        H, W = mask.shape[-2:]
        nz = (mask[0, 0] > 1e-3).nonzero()
        if nz.numel() == 0:
            return None
        (y0, x0), (y1, x1) = nz.min(0).values.tolist(), (nz.max(0).values + 1).tolist()
        g, m = FACE_GRID, FACE_MARGIN
        return max(0, (y0 - m) // g * g), min(H, -(-(y1 + m) // g) * g), max(0, (x0 - m) // g * g), min(W, -(-(x1 + m) // g) * g)

    def ai_box(self, model, x, pre: int, box, pad: int = 24):
        """The same as ai(model, x, pre) inside `box`, but the model only runs on that part (plus `pad` px of context at the model's size).
        The box is on a 64 px grid, so it maps to whole pixels at 3/4 size and at the model's x4."""
        _, _, F = _torch()
        H = x.shape[-2]
        y0, y1, x0, x1 = box
        small = F.interpolate(x, size=(pre, pre), mode="bicubic", antialias=True)
        r = pre / H                                    # 0.75
        a0, a1, b0, b1 = round(y0 * r), round(y1 * r), round(x0 * r), round(x1 * r)
        p0, p1, q0, q1 = max(0, a0 - pad), min(pre, a1 + pad), max(0, b0 - pad), min(pre, b1 + pad)
        crop = small[:, :, p0:p1, q0:q1]
        up = self._tiles(model, crop.half() if self.half else crop).float()
        big = F.interpolate(up, size=(round((p1 - p0) / r), round((q1 - q0) / r)), mode="bicubic", antialias=True)
        oy, ox = round((a0 - p0) / r), round((b0 - q0) / r)
        return big[:, :, oy:oy + (y1 - y0), ox:ox + (x1 - x0)].clamp(0, 1)

    def merge(self, a, o, sigma: float = 1.0):
        """AI picture, but the original's own fine detail wins wherever it was stronger (close-ups, irises)."""
        torch = self.torch
        ga = self.gauss(a, sigma)
        ha, ho = a - ga, o - self.gauss(o, sigma)
        return (ga + torch.where(ho.abs() > ha.abs(), ho, ha)).clamp(0, 1)

    def soft_clamp(self, y, o, slack, k: float = 0.03):
        """Keep each pixel near the original's 5x5 local min/max; overshoot is squeezed (soft knee), not cut flat."""
        torch, _, F = _torch()
        hi = F.max_pool2d(o, 5, 1, 2) + slack
        lo = -F.max_pool2d(-o, 5, 1, 2) - slack
        y = torch.where(y > hi, hi + k * torch.tanh((y - hi) / k), y)
        return torch.where(y < lo, lo - k * torch.tanh((lo - y) / k), y)

    def tone(self, x):
        torch = self.torch
        s, d = self.tone_x, self.tone_y
        v = x.clamp(0, 1).contiguous()
        i = torch.searchsorted(s, v).clamp(1, len(s) - 1)
        s0, s1, d0, d1 = s[i - 1], s[i], d[i - 1], d[i]
        out = d0 + (v - s0) * (d1 - d0) / (s1 - s0)
        g = self.gray(out)
        return (g + SATURATION * (out - g)).clamp(0, 1)

    # ---- faces -----------------------------------------------------------------------------------------------------
    def detect(self, o, focus) -> Faces:
        """Soft masks for in-focus faces and their eyes. Small faces next to a big one (background) and out-of-focus faces are
        left alone, like Vmake leaves them soft."""
        torch = self.torch
        H, W = o.shape[-2:]
        empty = Faces(None, None, 0)
        if self.det is None:
            return empty
        img = (o[0].permute(1, 2, 0).clamp(0, 1) * 255).round().byte().cpu().numpy()[..., ::-1].copy()
        with torch.no_grad():
            dets = self.det.detect_faces(img, 0.9)
        if dets is None or len(dets) == 0:
            return empty
        yy, xx = torch.meshgrid(torch.arange(H, device=o.device).float(), torch.arange(W, device=o.device).float(), indexing="ij")
        face = torch.zeros((H, W), device=o.device)
        eyes = torch.zeros((H, W), device=o.device)
        fm = focus[0, 0]
        big = max(float(d[2] - d[0]) for d in dets)
        n = 0
        for d in dets:
            x0, y0, x1, y1 = (float(v) for v in d[:4])
            if x1 - x0 < 0.4 * big:
                continue
            lm = [float(v) for v in d[5:15]]
            cx, cy, rx, ry = (x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2 * 1.15, (y1 - y0) / 2 * 1.2
            m = (1 - (((xx - cx) / rx) ** 2 + ((yy - cy) / ry) ** 2)).clamp(0, 1) ** 0.7
            if m.sum() < 1 or (fm * m).sum() / m.sum() < 0.25:
                continue
            n += 1
            face = torch.maximum(face, m)
            r = max(6.0, 0.42 * ((lm[2] - lm[0]) ** 2 + (lm[3] - lm[1]) ** 2) ** 0.5)
            for ex, ey in ((lm[0], lm[1]), (lm[2], lm[3])):
                q = (1 - (((xx - ex) / (r * 1.25)) ** 2 + ((yy - ey) / r) ** 2)).clamp(0, 1) ** 1.5
                eyes = torch.maximum(eyes, q)
        if not n:
            return empty
        return Faces(self.gauss(face[None, None], 6.0), self.gauss(eyes[None, None], 4.0), n)

    def _cut(self, o) -> bool:
        """A scene cut: the picture changed a lot since the last frame (faces must be looked for again)."""
        _, _, F = _torch()
        small = F.interpolate(self.gray(o), size=(64, 64), mode="area")
        prev, self._last_small = self._last_small, small
        return prev is None or float((small - prev).abs().mean()) > 0.08

    def faces_for(self, o, focus) -> Faces:
        cut = self._cut(o)
        if self._faces is None or cut or self._since >= FACE_EVERY:
            self._faces, self._since = self.detect(o, focus), 0
        self._since += 1
        return self._faces

    # ---- one frame -------------------------------------------------------------------------------------------------
    def frame(self, o):
        """o: 1x3xHxW float RGB in 0..1 on the device. Returns the enhanced frame, same size."""
        a = self.merge(self.ai(self.bg_model, o, SIZE // 2), o)
        gate = self.focus(o)
        b1, b3 = self.gauss(a, 1.0), self.gauss(a, 3.0)
        y = self.soft_clamp(a + gate * (BG_FINE * (a - b1) + BG_MID * (b1 - b3)), o, 0.02)
        f = self.faces_for(o, gate)
        box = self.face_box(f.face) if f.count else None
        if box:  # only the part of the frame around the faces goes through the face model
            y0, y1, x0, x1 = box
            oc, fc, ec = o[..., y0:y1, x0:x1], f.face[..., y0:y1, x0:x1], f.eyes[..., y0:y1, x0:x1]
            z = self.ai_box(self.face_model, o, o.shape[-2] * 3 // 4, box)
            c1, c3 = self.gauss(z, 1.0), self.gauss(z, 3.0)
            ed = self.gauss(self.gray((c1 - c3).abs()), 1.0)
            we = ((ed - EDGE_T0) / (EDGE_T1 - EDGE_T0)).clamp(0, 1)   # 0 on skin, 1 on brows / lashes / lips / eyes
            k = we * (1 + EYE_BOOST * ec)
            z = z + EDGE_FINE * k * (z - c1) + EDGE_MID * k * (c1 - c3) - SKIN_SMOOTH * (1 - we) * (z - c1)
            z = self.soft_clamp(z, oc, 0.012 + 0.03 * fc + 0.03 * ec)
            yc = y[..., y0:y1, x0:x1]
            y = y.clone()
            y[..., y0:y1, x0:x1] = yc + fc * (z - yc)
        return self.tone(y.clamp(0, 1))

    def frame_u8(self, rgb):
        """numpy HxWx3 uint8 RGB -> numpy HxWx3 uint8 RGB."""
        torch = self.torch
        with torch.inference_mode():
            o = torch.from_numpy(rgb).to(self.device).permute(2, 0, 1)[None].float() / 255
            y = self.frame(o)
            return (y[0].permute(1, 2, 0) * 255).round().byte().cpu().numpy()


_SHARED: "Enhancer | None" = None


def shared() -> "Enhancer":
    """One set of models per process: loaded for the first episode, reused for the next ones the task claims."""
    global _SHARED
    if _SHARED is None:
        _SHARED = Enhancer()
    return _SHARED


def enhance_video(src: str, out: str, ffmpeg: str, crop: bool = False, size: int = SIZE, enhancer: Enhancer | None = None,
                  encoder: list[str] | None = None, progress=None, stop: threading.Event | None = None) -> dict:
    """Decode src (made square at `size`), enhance every frame, write a high-quality picture-only intermediate `out`.
    Reading, the GPU and writing overlap (two threads). `stop` set = give up at once (the episode turned RED meanwhile).
    Returns {"frames": n, "fps": processing speed} (plus "stopped": True when stopped)."""
    import time

    import numpy as np
    from .media import square_filter

    enh = enhancer or shared()
    enh._faces, enh._last_small = None, None  # a new video: look for faces again on its first frame
    vf = square_filter(size, crop) + ",format=rgb24"
    dec = subprocess.Popen([ffmpeg, "-hide_banner", "-loglevel", "error", "-i", src, "-map", "0:v:0", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                           stdout=subprocess.PIPE)
    rate = _rate(ffmpeg, src)
    # -tune grain: without it x264 smooths away the fine detail the model has just made (16% of it, measured)
    enc_args = encoder or ["-c:v", "libx264", "-preset", "veryfast", "-tune", "grain", "-crf", "14", "-pix_fmt", "yuv420p"]
    enc = subprocess.Popen([ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{size}x{size}",
                            "-r", rate, "-i", "-", *enc_args, out], stdin=subprocess.PIPE)
    nbytes = size * size * 3
    q: queue.Queue = queue.Queue(maxsize=8)

    def reader():
        while True:
            buf = dec.stdout.read(nbytes)
            if len(buf) < nbytes:
                q.put(None)
                return
            q.put(buf)

    th = threading.Thread(target=reader, daemon=True)
    th.start()
    n, t0, stopped = 0, time.time(), False
    try:
        while True:
            if stop is not None and stop.is_set():
                stopped = True
                dec.kill()
                while q.get() is not None:  # let the reader see the end
                    pass
                break
            buf = q.get()
            if buf is None:
                break
            rgb = np.frombuffer(buf, np.uint8).reshape(size, size, 3)
            enc.stdin.write(enh.frame_u8(rgb).tobytes())
            n += 1
            if progress and n % 240 == 0:
                progress(n)
    finally:
        enc.stdin.close()
        enc.wait()
        dec.wait()
    if stopped:
        return {"frames": n, "fps": round(n / max(1e-6, time.time() - t0), 2), "stopped": True}
    if dec.returncode != 0 or enc.returncode != 0 or n == 0:
        raise RuntimeError(f"enhance failed (decoder {dec.returncode}, encoder {enc.returncode}, {n} frames)")
    return {"frames": n, "fps": round(n / max(1e-6, time.time() - t0), 2)}


def _rate(ffmpeg: str, src: str) -> str:
    """The source frame rate as ffmpeg wrote it (e.g. 24000/1001), so the intermediate keeps the exact timing."""
    import av
    with av.open(src) as c:
        r = c.streams.video[0].average_rate
        return f"{r.numerator}/{r.denominator}" if r else "25"
