"""One Cloud Run task of a subtitle job: read the sheet and folder, register the episodes (task 0), then claim episodes one at a time and deliver them."""
from __future__ import annotations

import os
import re
import tempfile
import threading
import time
import traceback
from dataclasses import dataclass, field
from typing import Callable

from . import episodes as ep
from . import pipeline as default_pipeline
from .sheet import TrackerRow, parse_tracker
from .store import DriveItem, Store

HEARTBEAT_S = 120


@dataclass
class Index:
    """Everything one task needs to know about the show, read once: the tracker rows, the videos and the finals already delivered."""
    root_id: str
    rows: dict[int, TrackerRow] = field(default_factory=dict)
    videos: list[DriveItem] = field(default_factory=list)
    finals: list[DriveItem] = field(default_factory=list)
    final_dir_id: str | None = None


def in_scope(cfg: dict, n: int) -> bool:
    if cfg.get("episodes"):
        return n in cfg["episodes"]
    return cfg.get("episodeFrom") is not None and cfg["episodeFrom"] <= n <= cfg["episodeTo"]


def episode_name(pattern: str, n: int) -> str:
    return pattern.replace("{ep:02d}", f"{n:02d}").replace("{ep}", str(n))


def build_index(store: Store, cfg: dict, final_dir_name: str = ep.DEFAULT_FINAL_DIR) -> Index:
    idx = Index(root_id=cfg["folderId"])
    rows = None
    for tab in store.sheet_tabs(cfg["sheetId"]):
        rows = parse_tracker(store.sheet_values(cfg["sheetId"], tab), cfg["showName"])
        if rows is not None:
            break
    if rows is None:
        raise RuntimeError("The sheet has no tab with 'Show Name' and 'Episode No.' columns.")
    idx.rows = {r.episode: r for r in rows if in_scope(cfg, r.episode)}
    fd = ep.find_final_dir(store, idx.root_id, final_dir_name)
    idx.final_dir_id = fd.id if fd else None
    idx.videos = ep.walk(store, idx.root_id, {fd.id} if fd else set())
    idx.finals = [it for it in store.list_children(fd.id) if not it.is_folder] if fd else []
    return idx


def register_all(feedo, job_id: str, cfg: dict, idx: Index, name_pattern: str) -> dict:
    items = []
    for n, row in sorted(idx.rows.items()):
        name = episode_name(name_pattern, n)
        if ep.final_exists(idx.finals, n, name) and not cfg.get("redo"):
            status, reasons = "ok", ["Already has a final; left untouched."]
        elif ep.pick_video(idx.videos, n) is None:
            status, reasons = "no_video", ["No video found in the folder yet."]
        else:
            status, reasons = "waiting", []
        items.append({"episode": n, "name": name, "status": status, "reasons": reasons, "seconds": row.seconds})
    return feedo.register(job_id, items) if items else {"ok": True, "created": 0, "skipped": 0}


class Heartbeat:
    """Keeps the claim alive while an episode is being worked on (a worker that goes quiet loses it)."""

    def __init__(self, feedo, job_id: str, episode_id: str, claim_id: str, every: float = HEARTBEAT_S):
        self.stop = threading.Event()
        self.cancelled = False

        def beat():
            while not self.stop.wait(every):
                try:
                    if feedo.heartbeat(job_id, episode_id, claim_id).get("cancelled"):
                        self.cancelled = True
                except Exception:
                    pass  # the next beat tries again; the lease is long

        self.t = threading.Thread(target=beat, daemon=True)

    def __enter__(self):
        self.t.start()
        return self

    def __exit__(self, *a):
        self.stop.set()


MIME = {"video": "video/mp4", "srt": "application/x-subrip"}


def process_episode(store: Store, cfg: dict, idx: Index, claim: dict, name_pattern: str, final_dir_name: str, threads: int = 4, pipeline=default_pipeline) -> dict:
    """Download, make, upload one episode. Returns the result to report (status ok | flagged). Raises for a real failure (the caller reports it)."""
    n = claim["episode"]
    row = idx.rows.get(n)
    video = ep.pick_video(idx.videos, n)
    if row is None or video is None:
        raise RuntimeError(f"Episode {n}: the video or its sheet row is gone.")
    name = episode_name(name_pattern, n)
    mode = cfg["mode"]
    with tempfile.TemporaryDirectory(prefix="subw-ep-") as work:
        src = os.path.join(work, "source" + (os.path.splitext(video.name)[1] or ".mp4"))
        store.download(video.id, src)
        script = None
        if mode in ("srt", "burn"):
            if not row.script_file_id:
                return {"status": "flagged", "reasons": ["No script link in the sheet for this episode."], "outputs": [], "seconds": row.seconds}
            script = os.path.join(work, "script.txt")
            with open(script, "w", encoding="utf-8") as f:
                f.write(store.export_text(row.script_file_id))
        out_dir = os.path.join(work, "out")
        res = pipeline.run(src, script, mode, out_dir, name, style=cfg.get("style", "yellow"), expect_seconds=row.seconds, threads=threads, also_srt=bool(cfg.get("alsoSrt")))
        report = {"status": res["status"], "reasons": res.get("reasons", []), "matchPct": (res.get("script") or {}).get("match_pct"), "seconds": res["source"]["seconds"], "timings": res.get("timings"), "outputs": []}
        if res["status"] != "ok":
            report["outputs"] = [{"kind": "draft_srt", "name": os.path.basename(p), "driveFileId": None, "bytes": os.path.getsize(p)} for p in res["files"] if p.endswith(".draft.srt")]
            return report
        final_id = idx.final_dir_id or store.ensure_folder(idx.root_id, final_dir_name)
        existing = {it.name: it for it in store.list_children(final_id) if not it.is_folder}
        for path in res["files"]:
            fname = os.path.basename(path)
            kind = "srt" if fname.endswith(".srt") else "video"
            old = existing.get(fname)
            if old is not None and not cfg.get("redo"):
                report["reasons"].append(f"{fname} already exists in the finals folder; left untouched.")
                report["outputs"].append({"kind": kind, "name": fname, "driveFileId": old.id, "bytes": old.size})
                continue
            up = store.upload(final_id, path, fname, MIME[kind], replace_id=old.id if old is not None else None)
            report["outputs"].append({"kind": kind, "name": fname, "driveFileId": up.id, "bytes": up.size})
        return report


def work_loop(store: Store, feedo, job_id: str, cfg: dict, idx: Index, worker_id: str, name_pattern: str, final_dir_name: str, sleep: Callable[[float], None] = time.sleep, wait_registration_s: float = 600, pipeline=default_pipeline, heartbeat_every: float = HEARTBEAT_S, threads: int = 4) -> int:
    """Claim and deliver episodes until none are left. Returns how many this task handled."""
    done, waited = 0, 0.0
    while True:
        r = feedo.claim(job_id, worker_id)
        if r.get("cancelled"):
            break
        claim = r.get("claim")
        if not claim:
            if r.get("waitingForRegistration") and waited < wait_registration_s:
                sleep(10)
                waited += 10
                continue
            break
        try:
            with Heartbeat(feedo, job_id, claim["episodeId"], claim["claimId"], heartbeat_every):
                result = process_episode(store, cfg, idx, claim, name_pattern, final_dir_name, threads=threads, pipeline=pipeline)
            feedo.complete(job_id, claim["episodeId"], claim["claimId"], result)
        except Exception as e:  # noqa: BLE001 - whatever went wrong is reported, then the next episode is taken
            traceback.print_exc()
            feedo.fail(job_id, claim["episodeId"], claim["claimId"], f"{type(e).__name__}: {e}")
        done += 1
    return done


def run_task(store: Store, feedo, job_id: str, task_index: int, worker_id: str, name_pattern: str = ep.DEFAULT_NAME, final_dir_name: str = ep.DEFAULT_FINAL_DIR, **kw) -> int:
    cfg = feedo.config(job_id)
    if cfg.get("status") == "cancelled":
        return 0
    idx = build_index(store, cfg, final_dir_name)
    if task_index == 0:
        register_all(feedo, job_id, cfg, idx, name_pattern)
    return work_loop(store, feedo, job_id, cfg, idx, worker_id, name_pattern, final_dir_name, **kw)
