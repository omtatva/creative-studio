import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from subtitle_worker import episodes as ep
from subtitle_worker import runner, sheet
from subtitle_worker.google import GoogleError, GoogleStore, _item, person_token
from subtitle_worker.store import DriveItem

FOLDER = "application/vnd.google-apps.folder"


def item(id, name, mime="video/mp4", size=100, modified="2026-12-01T00:00:00Z", parent=None):
    return DriveItem(id, name, mime, size, modified, parent)


class FakeStore:
    """A tiny in-memory Drive + Sheets. Records every upload; never deletes."""

    def __init__(self):
        self.children: dict[str, list[DriveItem]] = {}
        self.files: dict[str, bytes] = {}
        self.docs: dict[str, str] = {}
        self.tabs = {"S1": {"Tracker": []}}
        self.uploads: list[tuple[str, str, str | None]] = []
        self.next = 0
        self.downloads: list[str] = []

    def list_children(self, folder_id):
        return list(self.children.get(folder_id, []))

    def download(self, file_id, dest):
        self.downloads.append(file_id)
        with open(dest, "wb") as f:
            f.write(self.files.get(file_id, b"video-bytes"))

    def export_text(self, file_id):
        return self.docs[file_id]

    def ensure_folder(self, parent_id, name):
        for part in name.split("/"):
            found = next((it.id for it in self.children.get(parent_id, []) if it.is_folder and it.name.lower() == part.lower()), None)
            if found is None:
                self.next += 1
                found = f"folder{self.next}"
                self.children.setdefault(parent_id, []).append(item(found, part, FOLDER, 0))
            parent_id = found
        return parent_id

    def upload(self, parent_id, path, name, mime, replace_id=None):
        self.next += 1
        self.uploads.append((parent_id, name, replace_id))
        up = item(replace_id or f"up{self.next}", name, mime, os.path.getsize(path))
        if not replace_id:
            self.children.setdefault(parent_id, []).append(up)
        return up

    def sheet_tabs(self, sheet_id):
        if sheet_id in getattr(self, "refuse", ()):
            raise GoogleError(403, f"Google GET ['spreadsheets', '{sheet_id}'] answered 403: PERMISSION_DENIED")
        return list(self.tabs[sheet_id])

    def sheet_values(self, sheet_id, tab):
        return self.tabs[sheet_id][tab]


class FakeFeedo:
    """The few server behaviours the runner depends on, in memory."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.eps: dict[int, dict] = {}
        self.calls: list[str] = []
        self.cancelled = False

    def config(self, job_id):
        return self.cfg

    def register(self, job_id, items):
        self.calls.append("register")
        for i in items:
            self.eps.setdefault(i["episode"], {**i, "claimId": None, "attempts": 0, "result": None})
        return {"ok": True}

    def claim(self, job_id, worker_id):
        if self.cancelled:
            return {"ok": True, "claim": None, "cancelled": True}
        for n in sorted(self.eps):
            e = self.eps[n]
            if e["status"] == "waiting":
                e["status"], e["attempts"], e["claimId"] = "running", e["attempts"] + 1, f"c{n}x" + "a" * 16
                return {"ok": True, "claim": {"episodeId": f"ep_{n}", "episode": n, "name": e["name"], "claimId": e["claimId"], "attempts": e["attempts"]}}
        return {"ok": True, "claim": None, "waitingForRegistration": not self.eps}

    def heartbeat(self, job_id, episode_id, claim_id):
        return {"ok": True, "cancelled": self.cancelled}

    def complete(self, job_id, episode_id, claim_id, result):
        e = self.eps[int(episode_id[3:])]
        e["status"], e["result"] = result["status"], result
        return {"ok": True}

    def fail(self, job_id, episode_id, claim_id, reason, permanent=False):
        e = self.eps[int(episode_id[3:])]
        e["status"], e["reason"] = ("failed" if permanent or e["attempts"] >= 3 else "waiting"), reason
        return {"ok": True}

    def job_error(self, job_id, message):
        self.calls.append("job_error")
        self.job_message = message
        return {"ok": True}

    def preview_config(self, preview_id):
        return self.cfg

    def preview_done(self, preview_id, result):
        self.preview = result
        return {"ok": True}


class FakePipeline:
    """Stands in for the heavy speech + ffmpeg pipeline: writes the files it would, and returns what it would."""

    def __init__(self, outcomes=None, boom=()):
        self.outcomes, self.boom, self.calls = outcomes or {}, set(boom), []

    def run(self, video, script, mode, out_dir, name, style="yellow", expect_seconds=None, threads=4, also_srt=False, **kw):
        self.calls.append(dict(mode=mode, name=name, style=style, expect=expect_seconds, script=script, also_srt=also_srt, threads=threads, kbps=kw.get("kbps"), crop=kw.get("crop16x9")))
        if name in self.boom:
            raise RuntimeError("ffmpeg exploded")
        os.makedirs(out_dir, exist_ok=True)
        status = self.outcomes.get(name, "ok")
        base = {"name": name, "mode": mode, "status": status, "reasons": [], "files": [], "timings": {"total_s": 12.5}, "source": {"seconds": 528.5}}
        if status == "flagged":
            draft = os.path.join(out_dir, f"{name}.draft.srt")
            with open(draft, "w") as fh:
                fh.write("1\n00:00:00,000 --> 00:00:01,000\nx\n")
            return {**base, "reasons": ["script matches only 4.9% of what is said"], "script": {"match_pct": 4.9}, "files": [draft]}
        files = []
        if mode in ("srt", "burn", "show") and (mode == "srt" or also_srt):
            p = os.path.join(out_dir, f"{name}.srt")
            with open(p, "w") as fh:
                fh.write("1\n00:00:00,000 --> 00:00:01,000\nhi\n")
            files.append(p)
        if mode in ("resize", "burn", "show"):
            p = os.path.join(out_dir, f"{name}.mp4")
            with open(p, "wb") as fh:
                fh.write(b"v" * 64)
            files.append(p)
        return {**base, "script": {"match_pct": 98.8}, "files": files}


SHEET_ROWS = [
    ["Some notes"], [],
    ["Show Name", "Episode No.", "Script Link", "Episode Duration"],
    ["Heir in Hiding", "1", "https://docs.google.com/document/d/DOC1aaaaaaaaaaaaaaaa/edit", "8:48"],
    ["Heir in Hiding", "2", "https://docs.google.com/document/d/DOC2aaaaaaaaaaaaaaaa/edit", "528"],
    ["Heir in Hiding", "3", "", "9:10"],
    ["Heir in Hiding", "4", "https://docs.google.com/document/d/DOC4aaaaaaaaaaaaaaaa/edit", "9:00"],
    ["Heir in Hiding", "5", "https://docs.google.com/document/d/DOC5aaaaaaaaaaaaaaaa/edit", "9:00"],
    ["Another Show (DC)", "1", "https://docs.google.com/document/d/OTHERaaaaaaaaaaaaaaaaa/edit", "9:00"],
]


def make_world(redo=False, mode="burn", episodes=(1, 5), also_srt=False):
    st = FakeStore()
    st.tabs["S1"] = {"Notes": [["nothing here"]], "Tracker": SHEET_ROWS}
    st.children["ROOT"] = [
        item("v1", "EP 1.mp4", modified="2026-12-01T10:00:00Z"),
        item("v1old", "EP 1 (old).mp4", modified="2026-11-01T10:00:00Z"),
        item("v2", "Ep_02.mov", "video/quicktime"),
        item("v3", "EP 3 raw.mp4"),
        item("v10", "EP 10.mp4"),               # not episode 1
        item("sub", "raw", FOLDER, 0),
        item("fin", "Finals", FOLDER, 0),
        item("n", "notes.txt", "text/plain"),
    ]
    st.children["sub"] = [item("v5", "5.mp4")]   # a video one level down
    st.children["fin"] = [item("f2", "EP 2.mp4")]  # episode 2 already delivered
    for n in range(1, 6):
        st.docs[f"DOC{n}aaaaaaaaaaaaaaaa"] = "script text"
    cfg = {"status": "running", "showName": "Heir in Hiding", "sheetId": "S1", "folderId": "ROOT", "mode": mode, "style": "yellow",
           "episodeFrom": episodes[0], "episodeTo": episodes[1], "episodes": None, "alsoSrt": also_srt, "redo": redo, "parallel": 4}
    return st, cfg


class Sheet(unittest.TestCase):
    def test_parse(self):
        rows = sheet.parse_tracker(SHEET_ROWS, "Heir in Hiding")
        self.assertEqual([r.episode for r in rows], [1, 2, 3, 4, 5])
        self.assertEqual([r.seconds for r in rows][:3], [528.0, 528.0, 550.0])
        self.assertEqual(rows[0].script_file_id, "DOC1aaaaaaaaaaaaaaaa")
        self.assertIsNone(rows[2].script_file_id)
        self.assertIsNone(sheet.parse_tracker([["a", "b"], ["1", "2"]], "x"))
        self.assertEqual(len(sheet.parse_tracker(SHEET_ROWS, "Another Show")), 1)  # a bracketed part of the name is ignored

    def test_a_plain_script_sheet_without_show_or_duration_columns(self):
        rows = [["Episode", "Script Link"], ["EP 210", "https://docs.google.com/document/d/DOC210aaaaaaaaaaaaaaa/edit"], ["211", "https://drive.google.com/file/d/DOC211aaaaaaaaaaaaaaa/view"], ["", "x"], ["notes", ""]]
        out = sheet.parse_tracker(rows, "anything")
        self.assertEqual([(r.episode, r.script_file_id, r.seconds) for r in out], [(210, "DOC210aaaaaaaaaaaaaaa", None), (211, "DOC211aaaaaaaaaaaaaaa", None)])

    def test_other_heading_spellings(self):
        for ep_head, script_head in (("EP", "Script"), ("Episode Number", "Script URL"), ("Ep No.", "SCRIPT LINK"), ("Chapter", "Script doc")):
            out = sheet.parse_tracker([["x"], [ep_head, "Status", script_head], ["7", "done", "https://docs.google.com/document/d/DOC7aaaaaaaaaaaaaaaa/edit"]], "s")
            self.assertEqual([(r.episode, r.script_file_id) for r in out], [(7, "DOC7aaaaaaaaaaaaaaaa")], (ep_head, script_head))

    def test_a_tab_without_a_script_column_is_not_used(self):
        self.assertIsNone(sheet.parse_tracker([["Episode", "Status"], ["1", "done"]], "s"))

    def test_durations(self):
        self.assertEqual([sheet.parse_duration(x) for x in ("8:48", "00:08:48", "528", 528, "", None, "abc")], [528.0, 528.0, 528.0, 528.0, None, None, None])
        self.assertEqual([sheet.parse_duration(x) for x in ("9.6", 9.6, "10", "9.5")], [576.0, 576.0, 600.0, 570.0])


class Episodes(unittest.TestCase):
    def test_pick_video_by_name(self):
        st, _ = make_world()
        files = ep.walk(st, "ROOT", {"fin"})
        self.assertEqual(ep.pick_video(files, 1).id, "v1")      # newest of the two EP 1 files
        self.assertEqual(ep.pick_video(files, 2).id, "v2")      # 'Ep_02.mov'
        self.assertEqual(ep.pick_video(files, 5).id, "v5")      # '5.mp4' in a sub folder
        self.assertEqual(ep.pick_video(files, 10).id, "v10")
        self.assertIsNone(ep.pick_video(files, 4))               # no video for it
        self.assertIsNone(ep.pick_video(files, 100))             # 'EP 10' is not episode 100... and 1 is not 10
        self.assertNotIn("f2", [f.id for f in files])            # the finals folder is not searched for sources

    def test_final_detection(self):
        fin = [item("f2", "EP 2.mp4"), item("x", "EP 12.mp4")]
        self.assertTrue(ep.final_exists(fin, 2, "EP 2"))
        self.assertFalse(ep.final_exists(fin, 1, "EP 1"))
        self.assertFalse(ep.final_exists(fin, 1, "EP 1"))
        self.assertTrue(ep.final_exists(fin, 12, "EP 12"))


class SaveTo(unittest.TestCase):
    """The finals saved in <folder>/<project>/<dir> instead of the show's finals folder."""

    def world(self, **kw):
        kw.setdefault("episodes", (1, 1))
        st, cfg = make_world(mode="show", also_srt=True, **kw)
        st.children["SHOWS"] = [item("proj", "Heir in  Hiding", FOLDER, 0)]
        st.children["proj"] = [item("anim", "01_Animation_Raw", FOLDER, 0)]
        cfg["saveTo"] = {"folderId": "SHOWS", "project": "heir in hiding", "dir": "SRT"}
        cfg["finalDir"] = "Finals"
        return st, cfg

    def run_job(self, st, cfg, pipeline=None):
        f = FakeFeedo(cfg)
        errors = []
        f.job_error = lambda job_id, message: errors.append(message)
        try:
            runner.run_task(st, f, "J", 0, "w1", pipeline=pipeline or FakePipeline())
        except Exception:  # noqa: BLE001
            pass
        return f, errors

    def made(self, st, parent):
        return {it.name: it.id for it in st.children.get(parent, [])}

    def test_video_and_srt_go_only_into_the_new_folder_of_the_project(self):
        st, cfg = self.world()
        f, errors = self.run_job(st, cfg)
        self.assertEqual(errors, [])
        folder = self.made(st, "proj")["SRT"]
        self.assertEqual(sorted(self.made(st, folder)), ["EP 1.mp4", "EP 1.srt"])
        self.assertEqual(sorted(self.made(st, "fin")), ["EP 2.mp4"])  # nothing new in the show's finals folder
        self.assertEqual({parent for parent, _, _ in st.uploads}, {folder})  # uploaded once, to one place
        self.assertIn("Saved in heir in hiding/SRT.", f.eps[1]["result"]["reasons"])
        self.assertEqual(list(self.made(st, "SHOWS")), ["Heir in  Hiding"])  # no second project folder

    def test_without_a_project_level_the_folder_is_made_in_the_upload_folder(self):
        st, cfg = self.world()
        cfg["saveTo"] = {"folderId": "SHOWS", "project": "", "dir": "SRT"}
        f, errors = self.run_job(st, cfg)
        self.assertEqual(errors, [])
        folder = self.made(st, "SHOWS")["SRT"]
        self.assertEqual(sorted(self.made(st, folder)), ["EP 1.mp4", "EP 1.srt"])
        self.assertIn("Saved in SRT.", f.eps[1]["result"]["reasons"])

    def test_done_means_done_in_that_folder(self):
        st, cfg = self.world(episodes=(1, 2))  # EP 2 is in the show's old finals folder, EP 1 is in the project's folder
        st.children["proj"].append(item("srtdir", "SRT", FOLDER, 0))
        st.children["srtdir"] = [item("done1", "EP 1.mp4")]
        f = FakeFeedo(cfg)
        runner.register_all(f, "J", cfg, runner.build_index(st, cfg), "EP {ep}")
        self.assertEqual({n: e["status"] for n, e in f.eps.items()}, {1: "ok", 2: "waiting"})

    def test_a_missing_project_folder_is_made_once(self):
        st, cfg = self.world()
        cfg["saveTo"]["project"] = "New Show"
        f, errors = self.run_job(st, cfg)
        self.assertEqual(errors, [])
        project = self.made(st, "SHOWS")["New Show"]
        self.assertEqual(sorted(self.made(st, self.made(st, project)["SRT"])), ["EP 1.mp4", "EP 1.srt"])
        self.run_job(st, cfg)  # a second job finds it, and makes no other
        self.assertEqual(sorted(self.made(st, "SHOWS")), ["Heir in  Hiding", "New Show"])

    def test_the_other_tasks_wait_for_the_project_folder_instead_of_making_it(self):
        st, cfg = self.world()
        cfg["saveTo"]["project"] = "New Show"
        waits = []

        def appears(seconds):
            waits.append(seconds)
            st.children["SHOWS"].append(item("new", "New Show", FOLDER, 0))

        self.assertEqual(runner.save_project(st, cfg, make=False, wait_s=600, sleep=appears), "new")
        self.assertEqual((len(waits), [i.name for i in st.children["SHOWS"]]), (1, ["Heir in  Hiding", "New Show"]))

    def test_a_folder_the_worker_cannot_save_into_stops_the_job_before_any_work(self):
        st, cfg = self.world()
        st.can_add = lambda folder_id: False
        pipe = FakePipeline()
        f, errors = self.run_job(st, cfg, pipe)
        self.assertEqual((pipe.calls, st.uploads, f.eps), ([], [], {}))
        self.assertIn("cannot save into that folder", errors[0])

    def test_finals_are_never_taken_for_source_videos(self):
        st, cfg = self.world()
        st.children["ROOT"].append(item("srtdir", "SRT", FOLDER, 0))
        st.children["srtdir"] = [item("done1", "EP 1.mp4", modified="2027-01-01T00:00:00Z")]
        st.children["SHOWS2"] = [item("ROOT", "heir in hiding", FOLDER, 0)]  # the show folder IS the project folder
        cfg["saveTo"]["folderId"] = "SHOWS2"
        idx = runner.build_index(st, cfg)
        self.assertEqual(ep.pick_video(idx.videos, 1).id, "v1")
        self.assertNotIn("f2", [v.id for v in idx.videos])  # the old finals folder is still not a source
    def test_upscale_writes_nothing_into_the_show_folder(self):
        class Upscaled(FakePipeline):
            def run(self, video, script, mode, out_dir, name, **kw):
                files = []
                for sub, fname in (("clean", f"{name}.mp4"), ("srt", f"{name}.mp4"), ("srt", f"{name}.srt")):
                    os.makedirs(os.path.join(out_dir, sub), exist_ok=True)
                    files.append(os.path.join(out_dir, sub, fname))
                    with open(files[-1], "wb") as fh:
                        fh.write(b"v" * 64)
                return {"name": name, "mode": mode, "status": "ok", "reasons": [], "source": {"seconds": 528.0},
                        "files": files, "targets": [(files[0], "upscaled"), (files[1], "final"), (files[2], "final")]}

        st, cfg = self.world()
        cfg.update(mode="upscale_show", upscaleDir="Upscaled")
        before = self.made(st, "ROOT")
        f, errors = self.run_job(st, cfg, Upscaled())
        self.assertEqual(errors, [])
        project = self.made(st, "proj")
        self.assertEqual(sorted(self.made(st, project["SRT"])), ["EP 1.mp4", "EP 1.srt"])
        self.assertEqual(sorted(self.made(st, project["Upscaled"])), ["EP 1.mp4"])
        self.assertEqual(self.made(st, "ROOT"), before)
        self.assertEqual(sorted(self.made(st, "fin")), ["EP 2.mp4"])


class Runner(unittest.TestCase):
    def test_register_statuses(self):
        st, cfg = make_world(episodes=(1, 5))
        f = FakeFeedo(cfg)
        runner.register_all(f, "J", cfg, runner.build_index(st, cfg), "EP {ep}")
        self.assertEqual({n: e["status"] for n, e in f.eps.items()}, {1: "waiting", 2: "ok", 3: "waiting", 4: "no_video", 5: "waiting"})
        self.assertIn("left untouched", f.eps[2]["reasons"][0])

    def test_redo_makes_a_delivered_episode_waiting_again(self):
        st, cfg = make_world(redo=True, episodes=(2, 2))
        f = FakeFeedo(cfg)
        runner.register_all(f, "J", cfg, runner.build_index(st, cfg), "EP {ep}")
        self.assertEqual(f.eps[2]["status"], "waiting")

    def test_a_range_limits_which_episodes_are_registered(self):
        st, cfg = make_world(episodes=(4, 5))
        f = FakeFeedo(cfg)
        runner.register_all(f, "J", cfg, runner.build_index(st, cfg), "EP {ep}")
        self.assertEqual(sorted(f.eps), [4, 5])

    def test_burn_delivers_to_finals_and_reports(self):
        st, cfg = make_world(episodes=(1, 1), also_srt=True)
        f, p = FakeFeedo(cfg), FakePipeline()
        n = runner.run_task(st, f, "J", 0, "w", pipeline=p)
        self.assertEqual(n, 1)
        self.assertEqual([(u[0], u[1]) for u in st.uploads], [("fin", "EP 1.srt"), ("fin", "EP 1.mp4")])
        r = f.eps[1]["result"]
        self.assertEqual((r["status"], r["matchPct"], r["seconds"]), ("ok", 98.8, 528.5))
        self.assertEqual([(o["kind"], o["name"]) for o in r["outputs"]], [("srt", "EP 1.srt"), ("video", "EP 1.mp4")])
        self.assertTrue(all(o["driveFileId"] for o in r["outputs"]))
        self.assertEqual(p.calls[0]["expect"], 528.0)             # the sheet's length is passed to the checks
        self.assertEqual(st.downloads, ["v1"])                    # the NEWEST EP 1 file was the source

    def test_nothing_is_ever_overwritten_unless_redo(self):
        st, cfg = make_world(episodes=(2, 2))
        st.children["fin"] = []                       # no final yet, so episode 2 is waiting ...
        f = FakeFeedo(cfg)
        runner.run_task(st, f, "J", 0, "w", pipeline=FakePipeline())
        st.children["fin"] = [item("late", "EP 2.mp4")]  # ... and one appears while it is being worked on
        f2 = FakeFeedo(cfg); idx = runner.build_index(st, {**cfg, "episodes": [2]}); idx.finals = []
        res = runner.process_episode(st, cfg, idx, {"episode": 2}, "EP {ep}", "Finals", pipeline=FakePipeline())
        self.assertEqual([u for u in st.uploads if u[2] is not None], [])  # no replace
        self.assertTrue(any("left untouched" in x for x in res["reasons"]))

    def test_redo_replaces_in_place_keeping_the_drive_id(self):
        st, cfg = make_world(redo=True, episodes=(2, 2))
        f = FakeFeedo(cfg)
        runner.run_task(st, f, "J", 0, "w", pipeline=FakePipeline())
        self.assertEqual(st.uploads, [("fin", "EP 2.mp4", "f2")])

    def test_flagged_episode_uploads_nothing_and_keeps_the_reason(self):
        st, cfg = make_world(episodes=(1, 1))
        f = FakeFeedo(cfg)
        runner.run_task(st, f, "J", 0, "w", pipeline=FakePipeline({"EP 1": "flagged"}))
        r = f.eps[1]["result"]
        self.assertEqual((r["status"], st.uploads), ("flagged", []))
        self.assertIn("4.9%", r["reasons"][0])
        self.assertEqual([(o["kind"], o["driveFileId"]) for o in r["outputs"]], [("draft_srt", None)])

    def test_no_script_link_is_flagged_not_failed(self):
        st, cfg = make_world(episodes=(3, 3))
        f, p = FakeFeedo(cfg), FakePipeline()
        runner.run_task(st, f, "J", 0, "w", pipeline=p)
        self.assertEqual(f.eps[3]["result"]["status"], "flagged")
        self.assertIn("No script link", f.eps[3]["result"]["reasons"][0])
        self.assertEqual(p.calls, [])

    def test_resize_needs_no_script(self):
        st, cfg = make_world(mode="resize", episodes=(3, 3))
        f, p = FakeFeedo(cfg), FakePipeline()
        runner.run_task(st, f, "J", 0, "w", pipeline=p)
        self.assertEqual((f.eps[3]["result"]["status"], p.calls[0]["script"]), ("ok", None))
        self.assertEqual(st.uploads[0][1], "EP 3.mp4")

    def test_a_crash_is_reported_and_the_next_episode_still_runs(self):
        st, cfg = make_world(episodes=(1, 5))
        f = FakeFeedo(cfg)
        runner.run_task(st, f, "J", 0, "w", pipeline=FakePipeline(boom={"EP 1"}))
        self.assertIn("ffmpeg exploded", f.eps[1]["reason"])
        self.assertEqual(f.eps[1]["status"], "failed" if f.eps[1]["attempts"] >= 3 else f.eps[1]["status"])
        self.assertEqual(f.eps[3]["status"], "flagged")          # 3 has no script link
        self.assertEqual(f.eps[5]["status"], "ok")               # and 5 was still delivered

    def test_one_episode_per_task_leaves_the_rest_for_the_next_task(self):
        st, cfg = make_world(mode="resize", episodes=(1, 5))
        f, p = FakeFeedo(cfg), FakePipeline()
        self.assertEqual(runner.run_task(st, f, "J", 0, "w", pipeline=p, max_episodes=1), 1)
        self.assertEqual(len(p.calls), 1)
        waiting = [n for n, e in f.eps.items() if e["status"] == "waiting"]
        self.assertTrue(waiting)                                   # the others are still in the queue
        self.assertEqual(runner.run_task(st, f, "J", 1, "w2", pipeline=p, max_episodes=1), 1)
        self.assertEqual(len(p.calls), 2)

    def test_a_platform_stop_gives_the_episode_back_and_stops_the_task(self):
        st, cfg = make_world(mode="resize", episodes=(1, 5))
        f = FakeFeedo(cfg)

        class Taken(FakePipeline):
            def run(self, *a, **kw):
                raise runner.Stopping("SIGTERM")
        with self.assertRaises(runner.Stopping):
            runner.run_task(st, f, "J", 0, "w", pipeline=Taken())
        first = min(f.eps)
        self.assertEqual(f.eps[first]["status"], "waiting")       # back in the queue for another task
        self.assertIn("taken back", f.eps[first]["reason"])
        self.assertEqual(sum(e["attempts"] for e in f.eps.values()), 1)  # no other episode was started
        self.assertEqual(st.uploads, [])

    def test_finals_folder_is_created_when_missing(self):
        st, cfg = make_world(episodes=(1, 1))
        st.children["ROOT"] = [it for it in st.children["ROOT"] if it.id != "fin"]
        f = FakeFeedo(cfg)
        runner.run_task(st, f, "J", 0, "w", pipeline=FakePipeline())
        self.assertTrue(any(it.is_folder and it.name == "Finals" for it in st.children["ROOT"]))

    def test_cancelled_job_stops_taking_work(self):
        st, cfg = make_world(episodes=(1, 5))
        f = FakeFeedo(cfg); f.cancelled = True
        self.assertEqual(runner.run_task(st, f, "J", 0, "w", pipeline=FakePipeline()), 0)
        self.assertEqual(st.uploads, [])
        self.assertEqual(runner.run_task(st, FakeFeedo({**cfg, "status": "cancelled"}), "J", 0, "w", pipeline=FakePipeline()), 0)

    def test_other_tasks_do_not_register(self):
        st, cfg = make_world(episodes=(1, 1))
        f = FakeFeedo(cfg)
        slept = []
        runner.run_task(st, f, "J", 3, "w", pipeline=FakePipeline(), sleep=slept.append, wait_registration_s=20)
        self.assertNotIn("register", f.calls)
        self.assertEqual(slept, [10, 10])                         # waited for task 0 to register, then gave up

    def test_the_thread_count_reaches_the_engine(self):
        st, cfg = make_world(episodes=(1, 1))
        p = FakePipeline()
        runner.run_task(st, FakeFeedo(cfg), "J", 0, "w", pipeline=p, threads=2)  # the cloud entry point passes this
        self.assertEqual(p.calls[0]["threads"], 2)

    def test_names_follow_the_pattern(self):
        self.assertEqual([runner.episode_name(p, 7) for p in ("EP {ep}", "Ep {ep:02d}", "{ep}", "Ep_{ep}")], ["EP 7", "Ep 07", "7", "Ep_7"])
        with self.assertRaises(ValueError):
            runner.episode_name("{ep.__class__}", 7)

    def test_show_mode_uses_the_show_settings(self):
        st, cfg = make_world(mode="show", episodes=(1, 1), also_srt=True)
        cfg.update(nameFormat="Ep {ep:02d}", finalDir="Final Video/SRT", kbps=6400, crop16x9=True, style="house")
        p = FakePipeline()
        runner.run_task(st, FakeFeedo(cfg), "J", 0, "w", pipeline=p)
        self.assertEqual(p.calls[0]["name"], "Ep 01")
        self.assertEqual((p.calls[0]["mode"], p.calls[0]["style"], p.calls[0]["kbps"], p.calls[0]["crop"]), ("show", "house", 6400, True))
        top = next(it for it in st.children["ROOT"] if it.name == "Final Video")
        inner = next(it for it in st.children[top.id] if it.name == "SRT")
        self.assertEqual(sorted(n for parent, n, _ in st.uploads if parent == inner.id), ["Ep 01.mp4", "Ep 01.srt"])

    def test_an_existing_nested_finals_folder_is_found_and_skipped_when_looking_for_videos(self):
        st, cfg = make_world(mode="show", episodes=(1, 2))
        st.children["ROOT"].append(item("fv", "Final Video", FOLDER, 0))
        st.children["fv"] = [item("fvs", "SRT", FOLDER, 0)]
        st.children["fvs"] = [item("old1", "EP 1.mp4")]
        cfg.update(finalDir="Final Video/SRT")
        f = FakeFeedo(cfg)
        runner.run_task(st, f, "J", 0, "w", pipeline=FakePipeline())
        self.assertEqual(f.eps[1]["status"], "ok")                 # EP 1 already delivered there
        self.assertNotIn("old1", st.downloads)

    def test_a_bad_name_format_stops_the_job_with_a_reason(self):
        st, cfg = make_world(episodes=(1, 1))
        cfg["nameFormat"] = "EP {ep} {ep}"
        f = FakeFeedo(cfg)
        with self.assertRaises(ValueError):
            runner.run_task(st, f, "J", 0, "w", pipeline=FakePipeline())
        self.assertIn("file name format", f.job_message)

    def test_an_unshared_sheet_is_shown_on_the_job(self):
        st, cfg = make_world(episodes=(1, 1))
        st.refuse = {"S1"}
        f = FakeFeedo(cfg)
        with self.assertRaises(GoogleError):
            runner.run_task(st, f, "J", 0, "w", pipeline=FakePipeline())
        self.assertIn("share it (Viewer) with feedo-subtitle-worker@", f.job_message)
        g = FakeFeedo(cfg)
        with self.assertRaises(GoogleError):
            runner.run_task(st, g, "J", 2, "w", pipeline=FakePipeline())
        self.assertNotIn("job_error", g.calls)                    # only task 0 reports it

    def test_no_access_fails_at_once_without_retrying(self):
        st, cfg = make_world(episodes=(1, 1))

        class Refusing(FakePipeline):
            def run(self, *a, **kw):
                self.calls.append(1)
                raise GoogleError(403, "Google PUT ['v3', 'files'] answered 403: Service Accounts do not have storage quota.")

        f, p = FakeFeedo(cfg), Refusing()
        runner.run_task(st, f, "J", 0, "w", pipeline=p)
        self.assertEqual(len(p.calls), 1)
        self.assertEqual(f.eps[1]["status"], "failed")
        self.assertIn("Shared drive", f.eps[1]["reason"])

    def test_preview_sends_back_one_image_per_look_and_writes_nothing_to_drive(self):
        st, cfg = make_world(mode="show", episodes=(3, 5))
        cfg.update(crop16x9=True)

        class Pv(FakePipeline):
            def preview(self, video, out_dir, script, crop16x9=False):
                os.makedirs(out_dir, exist_ok=True)
                self.pv = (script, crop16x9)
                files = {}
                for s in ("yellow", "solid", "house"):
                    files[s] = os.path.join(out_dir, s + ".jpg")
                    with open(files[s], "wb") as fh:
                        fh.write(b"jpg-" + s.encode())
                return {"line": "A real line.", "seconds": 60.0, "source": {"width": 1080, "height": 1080}, "files": files}

        f, p = FakeFeedo(cfg), Pv()
        r = runner.run_preview(st, f, "P1", pipeline=p)
        self.assertTrue(r["ok"])
        self.assertEqual(r["episode"], 3)                       # the first episode in range with a video (EP 3 has no script link)
        self.assertEqual(p.pv, (None, True))
        self.assertEqual(sorted(r["images"]), ["house", "solid", "yellow"])
        self.assertEqual(st.uploads, [])
        self.assertIs(f.preview, r)

    def test_preview_for_episodes_the_sheet_does_not_have_says_so(self):
        st, cfg = make_world(mode="show", episodes=(40, 41))
        f = FakeFeedo(cfg)
        r = runner.run_preview(st, f, "P1", pipeline=FakePipeline())
        self.assertFalse(r["ok"])
        self.assertIn("no row for the episode numbers asked for", f.preview["error"])


class TwoAccounts:
    """Drive with two accounts: "me" (the person) and "sa" (the worker). `sees` says who can see each id."""

    def __init__(self, sees: dict, children: dict):
        self.sees, self.children, self.calls = sees, children, []

    def request(self, method, url, headers=None, params=None, **kw):
        who = headers["Authorization"].split()[1]
        self.calls.append((method, url.rsplit("/", 1)[-1], who))
        if method != "GET":
            return Answer(200, {"id": "made"})
        if url.endswith("/files"):
            folder = params["q"].split("'")[1]
            return Answer(200, {"files": [{"id": i, "name": i} for i in self.children.get(folder, []) if who in self.sees.get(i, ())]})
        fid = url.split("/files/")[-1].split("/")[0] if "/files/" in url else url.rsplit("/", 1)[-1]
        if who not in self.sees.get(fid, ()):
            return Answer(404, {})
        return Answer(200, {"sheets": [{"properties": {"title": who}}], "capabilities": {"canAddChildren": who == "sa"}, **({} if fid.startswith("mydrive") else {"driveId": "shared"})})


class Answer:
    def __init__(self, status, body):
        self.status_code, self.body, self.headers, self.text = status, body, {}, str(body)

    def json(self):
        return self.body


class PersonsDrive(unittest.TestCase):
    def store(self, sees, children=None, user="me"):
        session = TwoAccounts(sees, children or {})
        return GoogleStore(lambda: "sa", session=session, sleep=lambda s: None, user_token=lambda: user), session

    def test_reads_what_only_the_person_can_open(self):
        store, _ = self.store({"sheet": ("me",), "folder": ("me",), "v1": ("me",)}, {"folder": ["v1"]})
        self.assertEqual(store.sheet_tabs("sheet"), ["me"])
        self.assertEqual([i.id for i in store.list_children("folder")], ["v1"])

    def test_still_reads_what_is_shared_only_with_the_worker(self):
        store, _ = self.store({"sheet": ("sa",), "a": ("sa",), "b": ("me", "sa")}, {"folder": ["a", "b"]})
        self.assertEqual(store.sheet_tabs("sheet"), ["sa"])
        self.assertEqual(sorted(i.id for i in store.list_children("folder")), ["a", "b"])

    def test_without_a_connected_drive_only_the_worker_is_used(self):
        store, session = self.store({"sheet": ("sa",)}, user=None)
        store.sheet_tabs("sheet")
        store.list_children("folder")
        self.assertEqual({c[2] for c in session.calls}, {"sa"})

    def test_writes_and_the_write_check_never_use_the_persons_token(self):
        store, session = self.store({"f": ("me", "sa"), "mine": ("me",)})
        self.assertTrue(store.can_add("f"))
        self.assertFalse(store.can_add("mine"))
        store.ensure_folder("f", "SRT")
        self.assertEqual({c[2] for c in session.calls if c[0] != "GET"}, {"sa"})
        self.assertEqual([c[2] for c in session.calls if c[1] in ("f", "mine")], ["sa", "sa"])

    def test_a_my_drive_folder_cannot_take_uploads_even_when_the_worker_may_edit_it(self):
        store, _ = self.store({"mydrive-show": ("sa",)})
        self.assertFalse(store.can_add("mydrive-show"))

    def test_token_is_asked_for_once_and_again_after_it_expires(self):
        asked, now = [], [1000.0]

        class Feedo:
            def user_token(self, ref):
                asked.append(ref)
                return {"accessToken": f"t{len(asked)}", "expiresIn": 3600}

        get = person_token(Feedo(), {"jobId": "J"}, clock=lambda: now[0])
        self.assertEqual((get(), get()), ("t1", "t1"))
        now[0] += 3600
        self.assertEqual(get(), "t2")

    def test_a_feedo_that_cannot_answer_means_no_token_not_a_failed_job(self):
        class Feedo:
            def user_token(self, ref):
                raise RuntimeError("Feedo answered 400")

        self.assertIsNone(person_token(Feedo(), {"jobId": "J"})())

    def test_a_show_folder_the_worker_cannot_write_to_stops_the_job_before_any_work(self):
        class ReadOnly:
            def can_add(self, folder_id):
                return False

        idx = runner.Index(root_id="show")
        with self.assertRaisesRegex(RuntimeError, "cannot save into the show folder"):
            runner.check_can_write(ReadOnly(), {"mode": "show"}, idx)
        idx.save_project_id = "project"
        runner.check_can_write(ReadOnly(), {"mode": "show", "saveTo": {}}, idx)


class SheetRows(unittest.TestCase):
    HEAD = ["Show Name", "Episode", "Script Link"]
    LINK = "https://docs.google.com/document/d/abcdefghijklmnopqrst/edit"

    def index(self, tabs, show="His Until Death", first=1, last=1):
        class Store:
            def sheet_tabs(_, sheet_id):
                return list(tabs)

            def sheet_values(_, sheet_id, tab):
                return tabs[tab]

            def list_children(_, folder_id):
                return []

        cfg = {"folderId": "f", "sheetId": "s", "showName": show, "episodeFrom": first, "episodeTo": last, "mode": "show"}
        return runner.build_index(Store(), cfg)

    def test_the_show_is_found_on_a_later_tab(self):
        idx = self.index({"A": [self.HEAD, ["Other", "1", self.LINK]], "B": [self.HEAD, ["His until death", "1", self.LINK]]})
        self.assertEqual(list(idx.rows), [1])

    def test_a_show_that_is_not_in_the_sheet_is_said_with_the_names_that_are(self):
        with self.assertRaisesRegex(RuntimeError, 'No row in the sheet has "His Until Death".*The sheet has: Other'):
            self.index({"A": [self.HEAD, ["Other", "1", self.LINK]]})

    def test_episodes_that_are_not_in_the_sheet_are_said(self):
        with self.assertRaisesRegex(RuntimeError, "no row for the episode numbers asked for"):
            self.index({"A": [self.HEAD, ["His Until Death", "1", self.LINK]]}, first=40, last=41)


class FakeResponse:
    def __init__(self, status=200, body=None, headers=None, content=b"x"):
        self.status_code, self._b, self.headers, self.content, self.text = status, body or {}, headers or {}, content, str(body)

    def json(self):
        return self._b

    def iter_content(self, n):
        yield self.content


class FakeSession:
    def __init__(self, responses):
        self.responses, self.calls = list(responses), []

    def request(self, method, url, headers=None, timeout=None, **kw):
        self.calls.append((method, url, {**kw, "headers": headers}))
        return self.responses.pop(0)


class GoogleRest(unittest.TestCase):
    def store(self, *responses):
        s = FakeSession(responses)
        return GoogleStore(lambda: "TOKEN", s, sleep=lambda x: None), s

    def test_list_children_pages_and_asks_for_shared_drives(self):
        g, s = self.store(FakeResponse(200, {"files": [{"id": "a", "name": "EP 1.mp4", "mimeType": "video/mp4", "size": "5", "modifiedTime": "t"}], "nextPageToken": "p2"}), FakeResponse(200, {"files": [{"id": "b", "name": "d", "mimeType": FOLDER}]}))
        out = g.list_children("ROOT")
        self.assertEqual([(i.id, i.size, i.is_folder) for i in out], [("a", 5, False), ("b", 0, True)])
        self.assertEqual(s.calls[0][2]["params"]["supportsAllDrives"], "true")
        self.assertIn("'ROOT' in parents", s.calls[0][2]["params"]["q"])
        self.assertEqual(s.calls[1][2]["params"]["pageToken"], "p2")

    def test_retries_on_429_then_succeeds_and_gives_up_on_403(self):
        g, s = self.store(FakeResponse(429), FakeResponse(503), FakeResponse(200, {"files": []}))
        self.assertEqual(g.list_children("R"), [])
        self.assertEqual(len(s.calls), 3)
        g2, _ = self.store(FakeResponse(403, {"error": "no"}))
        with self.assertRaises(RuntimeError):
            g2.list_children("R")

    def test_upload_resumable_creates_new_or_replaces_in_place(self):
        with tempfile.NamedTemporaryFile(delete=False) as t:
            t.write(b"abc"); path = t.name
        try:
            g, s = self.store(FakeResponse(200, headers={"Location": "https://upload/session"}), FakeResponse(200, {"id": "NEW", "name": "EP 1.mp4", "size": "3"}))
            up = g.upload("FIN", path, "EP 1.mp4", "video/mp4")
            self.assertEqual((up.id, s.calls[0][0], s.calls[0][2]["json"]), ("NEW", "POST", {"name": "EP 1.mp4", "parents": ["FIN"]}))
            self.assertEqual(s.calls[1][2]["headers"]["Content-Range"], "bytes 0-2/3")
            g, s = self.store(FakeResponse(200, headers={"Location": "https://upload/s2"}), FakeResponse(200, {"id": "OLD", "name": "EP 1.mp4", "size": "3"}))
            up = g.upload("FIN", path, "EP 1.mp4", "video/mp4", replace_id="OLD")
            self.assertEqual((up.id, s.calls[0][0], s.calls[0][1].endswith("/files/OLD"), "parents" in s.calls[0][2]["json"]), ("OLD", "PATCH", True, False))
        finally:
            os.unlink(path)

    def test_sheet_range_is_quoted_and_read_only(self):
        g, s = self.store(FakeResponse(200, {"values": [["a"]]}), FakeResponse(200, {"sheets": [{"properties": {"title": "Tracker"}}]}))
        self.assertEqual(g.sheet_values("SID", "My Tab"), [["a"]])
        self.assertIn("%27My%20Tab%27%21A1%3AZ3000", s.calls[0][1])
        self.assertEqual(g.sheet_tabs("SID"), ["Tracker"])
        self.assertTrue(all(c[0] == "GET" for c in s.calls))


if __name__ == "__main__":
    unittest.main()
