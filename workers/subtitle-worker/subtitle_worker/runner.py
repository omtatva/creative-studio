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
from .sheet import TrackerRow, parse_tracker, show_names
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
    upscale_dir_id: str | None = None
    save_project_id: str | None = None  # the finals go into <this project folder>/<saveTo dir> instead of the show's finals folder


def in_scope(cfg: dict, n: int) -> bool:
    if cfg.get("episodes"):
        return n in cfg["episodes"]
    return cfg.get("episodeFrom") is not None and cfg["episodeFrom"] <= n <= cfg["episodeTo"]


def episode_name(pattern: str, n: int) -> str:
    return ep.episode_name(pattern, n)


def show_settings(cfg: dict, name_pattern: str, final_dir_name: str) -> tuple[str, str]:
    """The show's own file naming and finals folder when the job carries them, else the worker defaults."""
    fmt = cfg.get("nameFormat") or name_pattern
    if not ep.valid_name_format(fmt):
        raise ValueError(f"The file name format {fmt!r} is not usable (it needs exactly one {{ep}} or {{ep:02d}}).")
    return fmt, (cfg.get("finalDir") or final_dir_name).strip().strip("/")


DEFAULT_UPSCALE_DIR = "Upscaled"


def upscale_dir(cfg: dict) -> str | None:
    """Upscale + SRT also delivers the clean upscaled video, into its own folder (the kit's "Upscaled")."""
    if cfg.get("mode") != "upscale_show":
        return None
    return (cfg.get("upscaleDir") or DEFAULT_UPSCALE_DIR).strip().strip("/")


PERMANENT = (400, 401, 403, 404)


def is_permanent(e: BaseException) -> bool:
    """Trying again cannot help: Google refused access to the file or folder, or it is gone."""
    return getattr(e, "status", None) in PERMANENT


def plain(name: str) -> str:
    return " ".join(name.split()).lower()


def child_folder(store: Store, parent_id: str, name: str) -> DriveItem | None:
    return next((it for it in store.list_children(parent_id) if it.is_folder and plain(it.name) == plain(name)), None)


def save_project(store: Store, cfg: dict, make: bool = False, wait_s: float = 0, sleep: Callable[[float], None] = time.sleep) -> str | None:
    """The project folder the finals go into (<folder>/<project>/<dir>): the one with that name, made if there is none. Only one task makes it
    (make); the others wait for it, so a job never ends up with two."""
    to = cfg.get("saveTo")
    if not to:
        return None
    can_add = getattr(store, "can_add", None)
    if can_add is not None and not can_add(to["folderId"]):  # before any work: an upload there would be refused after it
        raise RuntimeError(f"Feedo cannot save into that folder: it must be in a Shared drive shared with {SA_HINT} as Content manager.")
    if not to.get("project"):  # the folder for the finals is made directly in the upload folder
        return to["folderId"]
    found = child_folder(store, to["folderId"], to["project"])
    if found is None and make:
        return store.ensure_folder(to["folderId"], to["project"])
    waited = 0.0
    while found is None and waited < wait_s:
        sleep(10)
        waited += 10
        found = child_folder(store, to["folderId"], to["project"])
    if found is None:
        raise RuntimeError(f'No folder named "{to["project"]}" in the folder to save in.')
    return found.id


def check_can_write(store: Store, cfg: dict, idx: Index) -> None:
    """The show folder may be readable only through the person's own Drive: the finals are written by the worker's account, so find out before any work."""
    can_add = getattr(store, "can_add", None)
    if can_add is None or idx.save_project_id:
        return
    targets = [idx.final_dir_id or idx.root_id] + ([idx.upscale_dir_id or idx.root_id] if upscale_dir(cfg) else [])
    if not all(can_add(t) for t in dict.fromkeys(targets)):
        raise RuntimeError(f'Feedo cannot save into the show folder (it must be in a Shared drive shared with {SA_HINT} as Content manager). Switch on "Save the finished files in another Drive folder instead".')


def build_index(store: Store, cfg: dict, final_dir_name: str = ep.DEFAULT_FINAL_DIR, make_project: bool = False, wait_project_s: float = 0) -> Index:
    idx = Index(root_id=cfg["folderId"])
    rows = None
    named: list[str] = []
    for tab in store.sheet_tabs(cfg["sheetId"]):
        values = store.sheet_values(cfg["sheetId"], tab)
        found = parse_tracker(values, cfg["showName"])
        if found is None:
            continue
        rows = found
        if rows:  # a tab without this show is not the end: it may be on a later one
            break
        named += show_names(values)
    if rows is None:
        raise RuntimeError("The sheet has no tab with an episode column and a script link column in its first rows.")
    idx.rows = {r.episode: r for r in rows if in_scope(cfg, r.episode)}
    if not idx.rows:  # say so now: with nothing to register the job would sit "queued" for ever
        if not rows and named:
            has = ", ".join(list(dict.fromkeys(named))[:6])
            raise RuntimeError(f'No row in the sheet has "{cfg["showName"]}" in the Show Name column. The sheet has: {has}.')
        raise RuntimeError(f'The sheet has no row for the episode numbers asked for ({cfg["showName"]}). Check the Episode column.')
    fd = ep.find_final_dir(store, idx.root_id, final_dir_name)
    idx.final_dir_id = fd.id if fd else None
    ud_name = upscale_dir(cfg)
    ud = ep.find_final_dir(store, idx.root_id, ud_name) if ud_name else None
    idx.upscale_dir_id = ud.id if ud else None
    # Our outputs are never taken for source videos: an upscaled Ep_7.mp4, or a subtitled final, would otherwise be the newest "EP 7" (a subtitled
    # final taken as the source got a second set of subtitles on top, 2026-12-11). Feedo lists every output folder of this show folder (skipDirs).
    skip = {d.id for d in (fd, ud) if d}
    idx.save_project_id = save_project(store, cfg, make_project, wait_project_s)
    if idx.save_project_id:  # the finals live there, not in the show's finals folder (which stays skipped: older finals are not sources)
        made = child_folder(store, idx.save_project_id, cfg["saveTo"]["dir"])
        idx.final_dir_id = made.id if made else None
        if made:  # if the show folder is that project folder, the finals must not be taken for source videos
            skip.add(made.id)
        # the clean upscaled video goes into the project folder too, so nothing is written into the show folder
        clean = ep.find_final_dir(store, idx.save_project_id, ud_name) if ud_name else None
        idx.upscale_dir_id = clean.id if clean else None
        if clean:
            skip.add(clean.id)
    for name in {ep.DEFAULT_FINAL_DIR, *[n for n in cfg.get("skipDirs") or [] if isinstance(n, str) and n.strip()]}:
        d = ep.find_final_dir(store, idx.root_id, name)
        if d:
            skip.add(d.id)
    idx.videos = ep.walk(store, idx.root_id, skip)
    idx.finals = [it for it in store.list_children(idx.final_dir_id) if not it.is_folder] if idx.final_dir_id else []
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


def saved_in(cfg: dict) -> str | None:
    """"<project>/<dir>" (or "<dir>") when the finals go to another Drive folder."""
    to = cfg.get("saveTo")
    return "/".join(p for p in (to.get("project"), to["dir"]) if p) if to else None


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
        if mode == "upscale_show" and not row.script_file_id:
            pass  # AMBER: subtitles from the audio
        elif mode not in ("resize", "upscale"):
            if not row.script_file_id:
                return {"status": "flagged", "reasons": ["No script link in the sheet for this episode."], "outputs": [], "seconds": row.seconds}
            script = os.path.join(work, "script.txt")
            with open(script, "w", encoding="utf-8") as f:
                f.write(store.export_text(row.script_file_id))
        out_dir = os.path.join(work, "out")
        def neighbours() -> dict[int, str]:
            out = {}
            for m in (n - 1, n + 1, n - 2, n + 2):
                r = idx.rows.get(m)
                if r is not None and r.script_file_id:
                    out[m] = store.export_text(r.script_file_id)
            return out

        res = pipeline.run(src, script, mode, out_dir, name, style=cfg.get("style") or "yellow", expect_seconds=row.seconds, threads=threads,
                           also_srt=bool(cfg.get("alsoSrt")), kbps=int(cfg.get("kbps") or 1800), crop16x9=bool(cfg.get("crop16x9")), alt_scripts=neighbours)
        report = {"status": res["status"], "reasons": res.get("reasons", []), "matchPct": (res.get("script") or {}).get("match_pct"), "seconds": res["source"]["seconds"], "timings": res.get("timings"), "outputs": []}
        if "grade" in res:
            from .upscale import proof_b64
            report["grade"] = res["grade"]
            report["warnings"] = res.get("warnings", [])
            report["proof"] = proof_b64(res.get("proof"))
        if res["status"] != "ok":
            report["outputs"] = [{"kind": "draft_srt", "name": os.path.basename(p), "driveFileId": None, "bytes": os.path.getsize(p)} for p in res["files"] if p.endswith(".draft.srt")]
            return report
        targets = res.get("targets") or [(p, "final") for p in res["files"]]
        folders: dict[str, str] = {}
        existing: dict[str, dict[str, DriveItem]] = {}

        def folder(where: str) -> str:
            if where not in folders:
                if where == "upscaled":
                    fid = idx.upscale_dir_id or store.ensure_folder(idx.save_project_id or idx.root_id, upscale_dir(cfg) or DEFAULT_UPSCALE_DIR)
                else:
                    fid = idx.final_dir_id or (store.ensure_folder(idx.save_project_id, cfg["saveTo"]["dir"]) if idx.save_project_id else store.ensure_folder(idx.root_id, final_dir_name))
                folders[where] = fid
                existing[where] = {it.name: it for it in store.list_children(fid) if not it.is_folder}
            return folders[where]

        for path, where in targets:
            final_id = folder(where)
            fname = os.path.basename(path)
            kind = "srt" if fname.endswith(".srt") else "video"
            old = existing[where].get(fname)
            if old is not None and not cfg.get("redo"):
                there = "the upscaled folder" if where == "upscaled" else saved_in(cfg) or "the finals folder"
                report["reasons"].append(f"{fname} already exists in {there}; left untouched.")
                report["outputs"].append({"kind": kind, "name": fname, "driveFileId": old.id, "bytes": old.size, "folder": where})
                continue
            up = store.upload(final_id, path, fname, MIME[kind], replace_id=old.id if old is not None else None)
            report["outputs"].append({"kind": kind, "name": fname, "driveFileId": up.id, "bytes": up.size, "folder": where})
        if idx.save_project_id:
            clean = "/".join(p for p in (cfg["saveTo"].get("project"), upscale_dir(cfg)) if p)
            also = f" (the upscaled video without subtitles in {clean})" if upscale_dir(cfg) else ""
            report["reasons"].append(f"Saved in {saved_in(cfg)}{also}.")
        return report


class Stopping(BaseException):  # not an Exception, so no "except Exception" on the way can swallow it
    """The platform is taking this task's machine away (SIGTERM; for a GPU, a maintenance event): give the episode back and stop."""


def work_loop(store: Store, feedo, job_id: str, cfg: dict, idx: Index, worker_id: str, name_pattern: str, final_dir_name: str, sleep: Callable[[float], None] = time.sleep, wait_registration_s: float = 600, pipeline=default_pipeline, heartbeat_every: float = HEARTBEAT_S, threads: int = 4, max_episodes: int = 0) -> int:
    """Claim and deliver episodes until none are left, or until `max_episodes` (0 = no limit) are handled: the GPU job runs one episode per task,
    so a task stays short and Cloud Run (parallelism) decides how many run at once. Returns how many this task handled."""
    done, waited = 0, 0.0
    while not max_episodes or done < max_episodes:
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
        except Stopping:
            feedo.fail(job_id, claim["episodeId"], claim["claimId"], "The cloud machine was taken back before the episode finished; it goes back in the queue.")
            raise
        except Exception as e:  # noqa: BLE001 - whatever went wrong is reported, then the next episode is taken
            traceback.print_exc()
            feedo.fail(job_id, claim["episodeId"], claim["claimId"], explain(e), permanent=is_permanent(e))
        done += 1
    return done


SA_HINT = "feedo-subtitle-worker@creative-studio-176c0.iam.gserviceaccount.com"


def explain(e: BaseException) -> str:
    """A reason a person can act on."""
    msg = f"{type(e).__name__}: {e}"
    status = getattr(e, "status", None)
    if status in (403, 404) and "spreadsheets" in str(e):
        return f"The sheet cannot be opened. Connect your Google Drive on the Subtitles page (with an account that can open it), or share it (Viewer) with {SA_HINT}. ({msg[:100]})"
    if status in (403, 404) and "storage quota" in str(e).lower():
        return f"Drive refused the upload: the show folder must be in a Shared drive where {SA_HINT} is a Content manager. ({msg[:120]})"
    if status in (403, 404):
        return f"No access to a file or folder. Connect your Google Drive on the Subtitles page (with an account that can open it), or share it with {SA_HINT}. ({msg[:100]})"
    return msg


def run_task(store: Store, feedo, job_id: str, task_index: int, worker_id: str, name_pattern: str = ep.DEFAULT_NAME, final_dir_name: str = ep.DEFAULT_FINAL_DIR, **kw) -> int:
    cfg = feedo.config(job_id)
    if cfg.get("status") == "cancelled":
        return 0
    try:
        name_pattern, final_dir_name = show_settings(cfg, name_pattern, final_dir_name)
        idx = build_index(store, cfg, final_dir_name, make_project=task_index == 0, wait_project_s=0 if task_index == 0 else 600)
        check_can_write(store, cfg, idx)
        if task_index == 0 and idx.save_project_id:
            idx.final_dir_id = store.ensure_folder(idx.save_project_id, cfg["saveTo"]["dir"])  # made once, up front: also shows that the worker may write there
            if upscale_dir(cfg):  # up front too: several GPU tasks finishing together must not each make one
                idx.upscale_dir_id = store.ensure_folder(idx.save_project_id, upscale_dir(cfg))
    except Exception as e:  # noqa: BLE001 - the job could not start: say why on the job, then stop this task
        if task_index == 0:
            try:
                feedo.job_error(job_id, explain(e))
            except Exception:  # noqa: BLE001
                traceback.print_exc()
        raise
    if task_index == 0:
        register_all(feedo, job_id, cfg, idx, name_pattern)
    return work_loop(store, feedo, job_id, cfg, idx, worker_id, name_pattern, final_dir_name, **kw)


def run_preview(store: Store, feedo, preview_id: str, pipeline=default_pipeline) -> dict:
    """Style preview: one frame of the first episode in range that has a video, with each look on it. Sent back to Feedo as small JPEGs;
    nothing is written to Drive."""
    import base64
    cfg = feedo.preview_config(preview_id)
    try:
        _, final_dir_name = show_settings({**cfg, "nameFormat": cfg.get("nameFormat") or ep.DEFAULT_NAME}, ep.DEFAULT_NAME, ep.DEFAULT_FINAL_DIR)
        idx = build_index(store, cfg, final_dir_name)
        pick = next(((n, v) for n in sorted(idx.rows) for v in [ep.pick_video(idx.videos, n)] if v is not None), None)
        if pick is None:
            raise RuntimeError("No episode in the range has a video in the folder yet.")
        n, video = pick
        row = idx.rows[n]
        with tempfile.TemporaryDirectory(prefix="subw-pv-") as work:
            src = os.path.join(work, "source" + (os.path.splitext(video.name)[1] or ".mp4"))
            store.download(video.id, src)
            script = store.export_text(row.script_file_id) if row.script_file_id else None
            extra = {"upscale": True} if cfg.get("upscale") else {}  # AI before | after, on the GPU worker only
            pv = pipeline.preview(src, os.path.join(work, "pv"), script, crop16x9=bool(cfg.get("crop16x9")), **extra)
            images = {}
            for st, path in pv["files"].items():
                with open(path, "rb") as f:
                    images[st] = base64.b64encode(f.read()).decode("ascii")
        result = {"ok": True, "episode": n, "videoName": video.name, "line": pv["line"], "seconds": pv["seconds"], "source": pv["source"], "images": images}
    except Exception as e:  # noqa: BLE001
        traceback.print_exc()
        result = {"ok": False, "error": explain(e)}
    feedo.preview_done(preview_id, result)
    return result
