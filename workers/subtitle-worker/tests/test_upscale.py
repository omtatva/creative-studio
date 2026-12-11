import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from subtitle_worker import media, runner, upscale
from subtitle_worker.align import Heard
from subtitle_worker.cues import Cue

from test_runner import FOLDER, FakeFeedo, FakeStore, item, make_world


class FakeUpscalePipeline:
    """What upscale.run returns for each mode: the clean video for the upscaled folder, the subtitled one and the .srt for the finals folder."""

    def __init__(self, grade_of=None):
        self.calls, self.grade_of = [], grade_of or {}

    def run(self, video, script, mode, out_dir, name, style="yellow", expect_seconds=None, threads=4, also_srt=False, **kw):
        self.calls.append(dict(mode=mode, name=name, style=style, script=script))
        os.makedirs(os.path.join(out_dir, "upscaled"), exist_ok=True)
        targets = []

        def write(path):
            with open(path, "wb") as fh:
                fh.write(b"x" * 32)
            return path

        if mode == "upscale":
            targets.append((write(os.path.join(out_dir, f"{name}.mp4")), "final"))
        else:
            targets += [(write(os.path.join(out_dir, "upscaled", f"{name}.mp4")), "upscaled"), (write(os.path.join(out_dir, f"{name}.mp4")), "final"),
                        (write(os.path.join(out_dir, f"{name}.srt")), "final")]
        proof = write(os.path.join(out_dir, f"{name}.proof.jpg")) if mode == "upscale_show" else None
        grade = self.grade_of.get(name, "GREEN" if script or mode == "upscale" else "AMBER")
        return {"name": name, "mode": mode, "status": "ok", "grade": grade, "warnings": [], "reasons": [], "files": [p for p, _ in targets],
                "targets": targets, "proof": proof, "timings": {"total_s": 1.0}, "source": {"seconds": 528.5}, "script": {"match_pct": 97.0} if script else None}


def upscale_world(mode="upscale_show", episodes=(1, 3), old_upscaled=True):
    st, cfg = make_world(mode=mode, episodes=episodes)
    cfg.update(style="house", nameFormat="Ep_{ep}", finalDir="Upscaled + SRT" if mode == "upscale_show" else "Upscaled")
    # an earlier upscaled EP 1 sits in the show folder: it must never be taken as the source
    st.children["ROOT"].append(item("upf", "Upscaled", FOLDER, 0))
    st.children["upf"] = [item("old_up1", "Ep_1.mp4", modified="2026-12-09T00:00:00Z")] if old_upscaled else []
    return st, cfg


class UpscaleRunner(unittest.TestCase):
    def test_upscale_srt_delivers_three_files_into_two_folders(self):
        st, cfg = upscale_world(episodes=(1, 1), old_upscaled=False)
        st.children["upf"] = [item("vup", "EP 1 upscaled test.mp4", modified="2026-12-09T00:00:00Z")]  # newer, but inside Upscaled
        f, p = FakeFeedo(cfg), FakeUpscalePipeline()
        runner.run_task(st, f, "J", 0, "w", pipeline=p)
        self.assertEqual(st.downloads, ["v1"])                    # not Upscaled/Ep_1.mp4
        srt_dir = next(it for it in st.children["ROOT"] if it.name == "Upscaled + SRT")
        self.assertEqual([(u[0], u[1]) for u in st.uploads], [("upf", "Ep_1.mp4"), (srt_dir.id, "Ep_1.mp4"), (srt_dir.id, "Ep_1.srt")])
        r = f.eps[1]["result"]
        self.assertEqual((r["status"], r["grade"]), ("ok", "GREEN"))
        self.assertTrue(r["proof"])                               # the proof sheet goes to Feedo, not to Drive
        self.assertNotIn("Ep_1.proof.jpg", [u[1] for u in st.uploads])
        self.assertEqual(p.calls[0]["style"], "house")

    def test_a_subtitled_final_is_never_taken_as_the_source(self):
        st, cfg = upscale_world(episodes=(1, 1), old_upscaled=False)
        # newer subtitled EP 1 copies from earlier runs: the default Finals folder and the show's own SRT folder (listed by Feedo)
        st.children.setdefault("fin", []).append(item("burned1", "EP 1.mp4", modified="2026-12-10T00:00:00Z"))
        st.children["ROOT"].append(item("fv", "Final Video", FOLDER, 0))
        st.children["fv"] = [item("fvs", "SRT", FOLDER, 0)]
        st.children["fvs"] = [item("srt1", "Ep 01.mp4", modified="2026-12-11T00:00:00Z")]
        cfg["skipDirs"] = ["Finals", "Final Video/SRT", "Upscaled", "Upscaled + SRT"]
        f = FakeFeedo(cfg)
        runner.run_task(st, f, "J", 0, "w", pipeline=FakeUpscalePipeline())
        self.assertEqual(st.downloads, ["v1"])                    # the raw episode, not a subtitled copy

    def test_an_existing_upscaled_file_is_left_alone_without_redo(self):
        st, cfg = upscale_world(episodes=(1, 1))
        f = FakeFeedo(cfg)
        runner.run_task(st, f, "J", 0, "w", pipeline=FakeUpscalePipeline())
        self.assertNotIn(("upf", "Ep_1.mp4"), [(u[0], u[1]) for u in st.uploads])
        self.assertIn("Ep_1.mp4 already exists in the upscaled folder; left untouched.", f.eps[1]["result"]["reasons"])

    def test_no_script_is_amber_and_still_delivered(self):
        st, cfg = upscale_world(episodes=(3, 3))                  # EP 3 has no script link
        f, p = FakeFeedo(cfg), FakeUpscalePipeline()
        runner.run_task(st, f, "J", 0, "w", pipeline=p)
        self.assertIsNone(p.calls[0]["script"])
        r = f.eps[3]["result"]
        self.assertEqual((r["status"], r["grade"]), ("ok", "AMBER"))
        self.assertEqual(len(r["outputs"]), 3)

    def test_upscale_only_needs_no_script_and_uses_one_folder(self):
        st, cfg = upscale_world(mode="upscale", episodes=(2, 3))  # EP 2 already has a final in "Finals" - not this job's folder
        f, p = FakeFeedo(cfg), FakeUpscalePipeline()
        runner.run_task(st, f, "J", 0, "w", pipeline=p)
        self.assertEqual([c["script"] for c in p.calls], [None, None])
        self.assertEqual(sorted((u[0], u[1]) for u in st.uploads), [("upf", "Ep_2.mp4"), ("upf", "Ep_3.mp4")])
        self.assertEqual(f.eps[2]["result"]["grade"], "GREEN")


class Checks(unittest.TestCase):
    def test_srt_checks(self):
        ok = [Cue(0.0, 1.0, ["Hi", "there."]), Cue(1.2, 2.0, ["Bye."])]
        self.assertEqual(upscale.check_cues(ok, 10.0), ([], []))
        bad = [Cue(0.0, 1.5, ["a"]), Cue(1.0, 2.0, ["b"]), Cue(3.0, 2.5, ["c"]), Cue(9.0, 11.0, ["d"])]
        probs, _ = upscale.check_cues(bad, 10.0)
        self.assertTrue(any("overlap" in p for p in probs))
        self.assertTrue(any("ends before it starts" in p for p in probs))
        self.assertTrue(any("past the end" in p for p in probs))
        self.assertEqual(upscale.check_cues([], 5.0)[0], ["the subtitles are empty"])
        two = lambda text: [text, text]
        self.assertTrue(upscale.check_cues(ok, 10.0, two, 1)[0])
        self.assertTrue(upscale.check_cues([Cue(0, 1, ["a"]), Cue(30, 31, ["b"])], 40.0)[1])  # a long silence is only a warning

    def test_heard_words_become_the_subtitles(self):
        w = upscale.heard_words([Heard(0.0, 0.3, " Hello"), Heard(0.3, 0.5, " "), Heard(0.5, 0.9, " world.")])
        self.assertEqual([x.text for x in w], ["Hello", "world."])

    def test_target_bitrate_lands_near_480_mb(self):
        k = media.target_kbps(572.2)
        self.assertTrue(6300 <= k <= 6500, k)                    # ~6.4 Mbps video + 192k audio for a 9:32 episode
        self.assertEqual(media.target_kbps(5.0), 40000)          # very short clips are capped, not 480 MB


def ff(*args):
    subprocess.run([media.ffmpeg_path(), "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


class RealEncode(unittest.TestCase):
    """upscale.run end to end with ffmpeg; the GPU step is replaced by a plain copy so this runs anywhere."""

    def test_upscale_mode_makes_a_square_final_with_the_original_audio(self):
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "src.mp4")
            ff("-f", "lavfi", "-i", "testsrc2=size=720x720:rate=24", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "3",
               "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", src)

            def fake_enhance(video, out, crop, size):
                ff("-i", video, "-an", "-vf", media.square_filter(size, crop), "-c:v", "libx264", "-crf", "14", out)
                return {"frames": 72, "fps": 0}

            res = upscale.run(src, None, "upscale", os.path.join(d, "out"), "Ep_1", enhance_fn=fake_enhance)
            self.assertEqual((res["status"], res["grade"]), ("ok", "GREEN"), res["reasons"])
            out = res["files"][0]
            p = media.probe(out)
            self.assertEqual((p.width, p.height, p.square), (1080, 1080, True))
            self.assertAlmostEqual(p.video_seconds, 3.0, delta=0.2)
            self.assertIsNotNone(p.audio_seconds)
            self.assertLess(p.size_bytes, media.FINAL_LIMIT)
            self.assertEqual(res["targets"], [(out, "final")])

    def test_a_wide_video_is_red_without_any_gpu_work(self):
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "wide.mp4")
            ff("-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24", "-t", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", src)
            called = []
            res = upscale.run(src, None, "upscale", os.path.join(d, "out"), "Ep_1", enhance_fn=lambda *a: called.append(a))
            self.assertEqual((res["status"], res["grade"], called), ("flagged", "RED", []))

    def test_a_wrong_script_stops_the_gpu_that_started_meanwhile(self):
        from subtitle_worker import asr
        from subtitle_worker.align import Heard as T
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "src.mp4")
            ff("-f", "lavfi", "-i", "testsrc2=size=720x720:rate=24", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "2",
               "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", src)
            script = os.path.join(d, "s.txt")
            with open(script, "w", encoding="utf-8") as f:
                f.write("completely different words that nobody says in this video at all")
            started = []

            def fake_enhance(video, out, crop, size):
                started.append(True)
                return {"frames": 1, "fps": 0}
            old = asr.transcribe
            asr.transcribe = lambda wav, model, threads: [T(0.0, 1.0, "hello there my friend")]
            try:
                res = upscale.run(src, script, "upscale_show", os.path.join(d, "out"), "Ep_1", enhance_fn=fake_enhance, fallback_model=None)
            finally:
                asr.transcribe = old
            self.assertEqual((res["status"], res["grade"]), ("flagged", "RED"))
            self.assertEqual(started, [True])                         # the GPU had started meanwhile ...
            self.assertNotIn("enhance_s", res["timings"])             # ... and was stopped, no finals made
            self.assertFalse(os.path.exists(os.path.join(d, "out", "Ep_1.mp4")))


class StopEnhance(unittest.TestCase):
    def test_enhance_video_stops_at_once_without_hanging(self):
        import threading
        from subtitle_worker import enhance as E

        class Copy:  # stands in for the GPU: returns the frame as it is, and asks to stop after 5 frames
            def __init__(self, stop):
                self.stop, self.n, self._faces, self._last_small = stop, 0, None, None

            def frame_u8(self, rgb):
                self.n += 1
                if self.n == 5:
                    self.stop.set()
                return rgb
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "src.mp4")
            ff("-f", "lavfi", "-i", "testsrc2=size=360x360:rate=24", "-t", "10", "-c:v", "libx264", "-pix_fmt", "yuv420p", src)
            stop = threading.Event()
            old = E._rate
            E._rate = lambda ff_, s: "24"
            try:
                info = E.enhance_video(src, os.path.join(d, "x.mkv"), media.ffmpeg_path(), size=360, enhancer=Copy(stop), stop=stop)
            finally:
                E._rate = old
            self.assertTrue(info["stopped"])
            self.assertLess(info["frames"], 240)


if __name__ == "__main__":
    unittest.main()
