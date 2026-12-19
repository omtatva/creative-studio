// node --test scripts/qa/subtitle-report/report_test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { buildSubtitleReport, clock, doneLength, episodeRanges, subtitleReportCsv } from "../../../src/lib/utils/subtitleReport.ts";

const ep = (episode, status, updatedAt = "2026-12-19T10:00:00Z", reasons = []) => ({ episode, status, updatedAt, reasons });
const job = (episodes, { showName = "Show", status = "done", createdAt = "2026-12-19T09:00:00Z" } = {}) => ({ showName, status, createdAt, episodes });
const only = (jobs) => buildSubtitleReport(jobs).shows[0];

test("ranges", () => {
  assert.equal(episodeRanges([3, 1, 2, 5, 8, 9]), "1-3, 5, 8-9");
  assert.equal(episodeRanges([]), "");
});

test("an episode counts once, and one good run is enough", () => {
  const s = only([job([ep(1, "ok"), ep(2, "flagged", "2026-12-19T10:00:00Z", ["short"])]), job([ep(1, "flagged", "2026-12-19T11:00:00Z"), ep(2, "ok", "2026-12-19T11:00:00Z")])]);
  assert.deepEqual([s.done, s.problems, s.running], [[1, 2], [], []]);
});

test("the latest run says why it is flagged or failed", () => {
  const s = only([job([ep(7, "failed", "2026-12-19T12:00:00Z", ["new reason"])]), job([ep(7, "flagged", "2026-12-19T10:00:00Z", ["old reason"])])]);
  assert.deepEqual(s.problems.map((p) => [p.episode, p.status, p.reason]), [[7, "failed", "new reason"]]);
});

test("a rerun in progress shows as running, not flagged", () => {
  const s = only([job([ep(4, "flagged")]), job([ep(4, "running", "2026-12-19T11:00:00Z"), ep(5, "waiting")], { status: "running" })]);
  assert.deepEqual([s.running, s.problems.length], [[4, 5], 0]);
});

test("cancelled episodes and leftovers of finished jobs are not results", () => {
  const s = only([job([ep(1, "ok"), ep(2, "cancelled"), ep(3, "waiting"), ep(4, "ok")], { status: "cancelled" })]);
  assert.deepEqual([s.done, s.problems.length, s.running.length, s.missing], [[1, 4], 0, 0, [2, 3]]);
});

test("spellings of a show's name are one show, under the newest spelling", () => {
  const r = buildSubtitleReport([job([ep(1, "failed")], { showName: "how to  build", createdAt: "2026-12-10T00:00:00Z" }), job([ep(2, "ok")], { showName: "How To Build", createdAt: "2026-12-13T00:00:00Z" })]);
  assert.equal(r.shows.length, 1);
  assert.equal(r.shows[0].name, "How To Build");
});

test("lengths: the measured one wins, and each episode is counted once", () => {
  const run = (episode, seconds, reasons = [], updatedAt = "2026-12-19T10:00:00Z", status = "ok") => ({ ...ep(episode, status, updatedAt, reasons), seconds });
  const s = only([
    job([run(1, 500), run(2, 600), run(3, null), run(4, 90, ["short"], "2026-12-19T10:00:00Z", "flagged")]),
    job([run(1, 480, ["Already has a final; left untouched."], "2026-12-19T11:00:00Z"), run(2, 601, [], "2026-12-19T11:00:00Z")]),
  ]);
  assert.deepEqual(s.lengths, { 1: 500, 2: 601 });
  assert.deepEqual(doneLength(s), { seconds: 1101, unknown: 1 });
});

test("lengths read as a clock, and the sheet totals them", () => {
  assert.deepEqual([clock(576), clock(3725), clock(0)], ["9:36", "1:02:05", "0:00"]);
  const csv = subtitleReportCsv(buildSubtitleReport([job([{ ...ep(1, "ok"), seconds: 90 }, { ...ep(2, "ok"), seconds: 3600 }])]));
  assert.ok(csv.includes('"1:01:30","61.5"'));
  assert.ok(csv.includes('"Show","1","1:30","1.5"'));
});

const show = (showName, lengths) => job(Object.entries(lengths).map(([n, seconds]) => ({ ...ep(Number(n), "ok"), seconds })), { showName });

test("same video: two shows with the same lengths, gaps and all", () => {
  const r = buildSubtitleReport([show("A", { 1: 500, 2: 610, 3: 555, 5: 700, 9: 480 }), show("B", { 1: 500.8, 2: 610, 3: 554.2, 5: 701, 9: 530 })]);
  assert.deepEqual(r.repeats.map((x) => [x.a, x.b, x.episodes, x.others, x.seconds]), [["A", "B", [1, 2, 3, 5], [1, 2, 3, 5], 2365]]);
  assert.ok(subtitleReportCsv(r).includes('"A","1-3, 5","B","1-3, 5","4","39:25"'));
});

test("same video: under other numbers, also inside one show", () => {
  const r = buildSubtitleReport([show("A", { 1: 500, 2: 610, 3: 555, 11: 500, 12: 610, 13: 555 })]);
  assert.deepEqual(r.repeats.map((x) => [x.a, x.b, x.episodes, x.others]), [["A", "A", [1, 2, 3], [11, 12, 13]]]);
});

test("same video: a few lengths that happen to agree say nothing", () => {
  const r = buildSubtitleReport([show("A", { 1: 500, 2: 610, 3: 555, 7: 600 }), show("B", { 1: 500, 2: 610, 3: 580, 7: 600, 8: 900 })]);
  assert.deepEqual(r.repeats, []);
});

test("the sheet quotes text and never starts a cell as a formula", () => {
  const csv = subtitleReportCsv(buildSubtitleReport([job([ep(1, "flagged", "2026-12-19T10:00:00Z", ['say "hi"'])], { showName: "=HYPERLINK(1)" })]));
  assert.ok(csv.includes(`"'=HYPERLINK(1)"`));
  assert.ok(csv.includes('"say ""hi"""'));
});
