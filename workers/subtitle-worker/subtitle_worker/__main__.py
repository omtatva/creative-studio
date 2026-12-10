"""python -m subtitle_worker --video V --script S --mode show|burn|resize|srt|upscale|upscale_show --style yellow|solid|house --out DIR --name "EP 210" [--expect-seconds N]"""
import argparse
import json
import sys

from . import pipeline


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="subtitle_worker")
    ap.add_argument("--video", required=True)
    ap.add_argument("--script")
    ap.add_argument("--mode", choices=pipeline.MODES, default="burn")
    ap.add_argument("--style", choices=["yellow", "solid", "house"], default="yellow")
    ap.add_argument("--out", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--expect-seconds", type=float)
    ap.add_argument("--model", default="small")
    ap.add_argument("--fallback-model", default="large-v3-turbo")
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--also-srt", action="store_true")
    ap.add_argument("--kbps", type=int, default=1800)
    ap.add_argument("--crop16x9", action="store_true", help="cut a 16:9 video to its centre square instead of flagging it")
    a = ap.parse_args(argv)
    res = pipeline.run(a.video, a.script, a.mode, a.out, a.name, a.style, a.expect_seconds, a.model, a.fallback_model or None, threads=a.threads, also_srt=a.also_srt, kbps=a.kbps, crop16x9=a.crop16x9)
    print(json.dumps(res, indent=1))
    return 0 if res["status"] == "ok" else 3


if __name__ == "__main__":
    sys.exit(main())
