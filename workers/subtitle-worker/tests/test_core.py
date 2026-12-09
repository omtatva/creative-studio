import os
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from subtitle_worker import ass, media, pipeline
from subtitle_worker.align import Heard, Timed, align, norm
from subtitle_worker.cues import Cue, CueRules, make_cues, to_srt, wrap_lines
from subtitle_worker.script_text import clean_script


def heard(text, t0=0.0, step=0.4):
    out, t = [], t0
    for w in text.split():
        out.append(Heard(t, t + step * 0.9, " " + w))
        t += step
    return out


class ScriptText(unittest.TestCase):
    def test_header_directions_and_quotes_removed(self):
        raw = "Ep 2 - Adding a Name\n\u201cHello there,\u201d she said. [SFX: door slams] He left (quietly).\nSecond line."
        self.assertEqual(clean_script(raw), "Hello there, she said. He left . Second line.".replace(" .", " ."))

    def test_apostrophes_inside_words_are_kept(self):
        out = clean_script("“I’m sure she’s here, it’s Stella’s,” said the Sterlings’ nurse. ‘Hello’ he said.")
        self.assertIn("I'm sure she's here, it's Stella's,", out)
        self.assertIn("Sterlings' nurse", out)
        self.assertIn("Hello he said", out)
        self.assertNotIn("“", out)

    def test_header_only_at_top(self):
        self.assertIn("Chapter 5 was long", clean_script("Title\nA\nB\nC\nChapter 5 was long"))


class Align(unittest.TestCase):
    def test_exact_match(self):
        s = "The quick brown fox jumps."
        words, st = align(s, heard("the quick brown fox jumps"))
        self.assertEqual([w.text for w in words], s.split())
        self.assertEqual(st.match_pct, 100.0)

    def test_script_spelling_and_punctuation_win(self):
        words, st = align("Keira smiled, softly.", heard("kira smiled softly"))
        self.assertEqual([w.text for w in words], ["Keira", "smiled,", "softly."])
        self.assertGreaterEqual(st.matched, 2)

    def test_missing_word_gets_time_between_neighbours(self):
        words, _ = align("one two three four five", heard("one two four five"))
        by = {w.text: w for w in words}
        self.assertLess(by["two"].end, by["three"].end + 1e-9)
        self.assertLess(by["three"].start, by["four"].start)
        self.assertEqual([w.text for w in words], "one two three four five".split())

    def test_unspoken_passage_is_reported_not_squeezed(self):
        long_cut = " ".join(f"cut{i}" for i in range(20))
        words, st = align(f"alpha beta {long_cut} gamma delta", [Heard(0, 0.3, "alpha"), Heard(0.4, 0.7, "beta"), Heard(0.75, 1.0, "gamma"), Heard(1.05, 1.3, "delta")])
        self.assertEqual(len(st.unheard), 1)
        self.assertEqual([w.text for w in words], ["alpha", "beta", "gamma", "delta"])

    def test_extra_speech_is_ignored(self):
        words, st = align("hello world", heard("hello oh wow what a world"))
        self.assertEqual([w.text for w in words], ["hello", "world"])
        self.assertTrue(st.unscripted)

    def test_times_never_go_backwards(self):
        text = "a b c d e f g h i j k l"
        words, _ = align(text, heard("a b d e g h j k l"))
        for x, y in zip(words, words[1:]):
            self.assertLessEqual(x.start, y.start + 1e-9)
        self.assertTrue(all(w.end >= w.start for w in words))

    def test_norm(self):
        self.assertEqual(norm("Don\u2019t,"), "don't")


class Cues(unittest.TestCase):
    def words(self, n, step=0.3, gap_at=None):
        out, t = [], 0.0
        for i in range(n):
            if gap_at and i == gap_at:
                t += 1.0
            out.append(Timed(t, t + step * 0.9, f"w{i}"))
            t += step
        return out

    def test_limits_respected(self):
        cues = make_cues(self.words(60))
        self.assertTrue(all(len(c.words) <= 7 for c in cues))
        self.assertTrue(all(c.end - c.start <= 4.0 + 0.6 for c in cues))
        self.assertEqual(sum(len(c.words) for c in cues), 60)

    def test_break_at_pause_and_sentence_end(self):
        cues = make_cues(self.words(10, gap_at=5))
        self.assertEqual(len(cues[0].words), 5)
        w = [Timed(0, 0.2, "Hello"), Timed(0.3, 0.5, "there."), Timed(0.6, 0.8, "My"), Timed(0.9, 1.1, "friend")]
        self.assertEqual([len(c.words) for c in make_cues(w)], [2, 2])  # a sentence end closes the cue
        lone = [Timed(0, 0.2, "Hi."), Timed(0.3, 0.5, "There"), Timed(0.6, 0.8, "friend")]
        self.assertEqual(len(make_cues(lone)), 1)  # but a one-word cue is not split off

    def test_no_overlap_and_min_duration(self):
        cues = make_cues(self.words(30))
        for a, b in zip(cues, cues[1:]):
            self.assertLessEqual(a.end, b.start + 1e-9)
        self.assertTrue(all(c.end > c.start for c in cues))

    def test_wrap_two_balanced_lines(self):
        lines = wrap_lines("this is a rather long subtitle line to wrap", 28)
        self.assertEqual(len(lines), 2)
        self.assertLess(abs(len(lines[0]) - len(lines[1])), 10)
        self.assertEqual(wrap_lines("short", 28), ["short"])
        self.assertEqual(len(wrap_lines("this is a rather long subtitle line to wrap", 28, 1)), 1)

    def test_srt_format(self):
        srt = to_srt([Cue(0.0, 1.5, ["Hello", "there"]), Cue(3661.25, 3662.0, ["Late"])])
        self.assertIn("1\n00:00:00,000 --> 00:00:01,500\nHello there\n", srt)
        self.assertIn("2\n01:01:01,250 --> 01:01:02,000\nLate\n", srt)


class Looks(unittest.TestCase):
    def test_three_looks(self):
        cues = [Cue(0, 2, "a fairly long line of subtitle words here".split())]
        for style, border in (("yellow", "1"), ("solid", "3"), ("house", "3")):
            doc = ass.to_ass(cues, style)
            self.assertIn("PlayResX: 1080", doc)
            self.assertIn("Dialogue: 0,0:00:00.00,0:00:02.00,Feedo", doc)
            self.assertIn(f",{border},", doc.split("Style: Feedo,")[1].split("\n")[0].replace(",-1,0,0,0,100,100,0,0,", ",") )
        self.assertIn("\\N", ass.to_ass(cues, "yellow"))   # two lines
        self.assertNotIn("\\N", ass.to_ass(cues, "house"))  # one line
        self.assertEqual(ass.rules_for("house").max_lines, 1)


class Checks(unittest.TestCase):
    def p(self, w=1080, h=1080, sar=1.0, v=100.0, a=100.0):
        return media.Probe(w, h, sar, v, a, 25.0, 1)

    def test_geometry_and_lengths(self):
        self.assertEqual(pipeline._checks(self.p(), "burn", 100.0, 3.0, 1.0), [])
        self.assertTrue(any("1:1" in r for r in pipeline._checks(self.p(w=1920), "burn", None, 3.0, 1.0)))
        self.assertEqual(pipeline._checks(self.p(w=1920), "srt", None, 3.0, 1.0), [])  # srt does not care about the shape
        self.assertTrue(any("audio" in r for r in pipeline._checks(self.p(a=97.0), "srt", None, 3.0, 1.0)))
        self.assertTrue(any("expected" in r for r in pipeline._checks(self.p(), "srt", 90.0, 3.0, 1.0)))
        self.assertEqual(pipeline._checks(self.p(), "srt", 102.9, 3.0, 1.0), [])


class Retry(unittest.TestCase):
    def test_second_pass_only_for_a_close_script(self):
        f = pipeline.should_retry
        self.assertFalse(f(97.0, 90.0, 50.0, "turbo", "small"))   # already good
        self.assertTrue(f(87.0, 90.0, 50.0, "turbo", "small"))    # close: try the heavier model
        self.assertFalse(f(4.9, 90.0, 50.0, "turbo", "small"))    # wrong video / wrong script: flag now, no second pass
        self.assertFalse(f(70.0, 90.0, 50.0, None, "small"))      # no fallback configured
        self.assertFalse(f(70.0, 90.0, 50.0, "small", "small"))   # same model


@unittest.skipUnless(os.environ.get("SUBW_FFMPEG_TESTS", "1") == "1", "ffmpeg tests disabled")
class RealFfmpeg(unittest.TestCase):
    def test_burn_and_resize_a_small_640_video(self):
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "src.mp4")
            media.run_ffmpeg(["-f", "lavfi", "-i", "testsrc=size=640x640:rate=25:duration=4", "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
                              "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", src])
            with open(src, "rb") as fh:
                before = fh.read()
            cues = [Cue(0.5, 2.0, "Two lines of words appear here for the test".split()), Cue(2.2, 3.5, ["Second", "cue"])]
            for style in ("yellow", "solid", "house"):
                with open(os.path.join(d, "subs.ass"), "w", encoding="utf-8") as fh:
                    fh.write(ass.to_ass(cues, style))
                out = os.path.join(d, f"{style}.mp4")
                media.encode(src, out, d, "subs.ass")
                o = media.probe(out)
                self.assertEqual((o.width, o.height), (1080, 1080))
                self.assertTrue(o.square)
                self.assertAlmostEqual(o.video_seconds, 4.0, delta=0.3)
            out = os.path.join(d, "plain.mp4")
            media.encode(src, out, d)
            self.assertEqual(media.probe(out).width, 1080)
            with open(src, "rb") as fh:
                self.assertEqual(fh.read(), before)  # the source is only read


if __name__ == "__main__":
    unittest.main()
