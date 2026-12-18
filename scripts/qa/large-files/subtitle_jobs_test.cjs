// Subtitle jobs core against a real Firestore (disposable qa- workspace; every document it makes is removed at the end). Usage: node subtitle_jobs_test.cjs
const fs = require("fs"), path = require("path"), { pathToFileURL } = require("url");
const SRC = path.resolve(__dirname, "../../../src");
const H = path.resolve(__dirname, "subs_h");
fs.mkdirSync(H, { recursive: true });
fs.writeFileSync(`${H}/core.ts`, fs.readFileSync(`${SRC}/lib/server/subtitleJobsCore.ts`, "utf8"));
fs.writeFileSync(`${H}/package.json`, '{"type":"module"}');
const L = require("./qalib.cjs");
const { db, state, check, mkUser, mkWorkspace, purge } = L;

(async () => {
  const C = await import(pathToFileURL(`${H}/core.ts`).href);
  const owner = await mkUser("subs-owner"); const { W } = await mkWorkspace("subs", owner);
  const actor = { uid: owner.uid, displayName: "QA owner", photoURL: null, email: owner.email };
  const SHEET = "13G7U0b7J-HzXVJlwcQNAU9qlGvNpF6dVK1NzAJh2pMg", FOLDER = "1OKII0IKaq3_3YUt-WJ5e2uDEGsBO1g3_"; // shapes only: nothing here is ever opened

  // ---- links and input
  check("sheet link -> id (with /edit, gid and query)", [C.parseSheetId(`https://docs.google.com/spreadsheets/d/${SHEET}/edit?gid=0#gid=0`), C.parseSheetId(SHEET)], [SHEET, SHEET]);
  check("sheet: other hosts, javascript:, short ids and non-strings are refused", [C.parseSheetId("https://evil.example/spreadsheets/d/" + SHEET), C.parseSheetId("javascript:alert(1)"), C.parseSheetId("abc"), C.parseSheetId(42), C.parseSheetId(`https://docs.google.com.evil.io/spreadsheets/d/${SHEET}`)], [null, null, null, null, null]);
  check("folder link -> id (folders/, drive/u/0/folders/, bare id)", [C.parseFolderId(`https://drive.google.com/drive/folders/${FOLDER}`), C.parseFolderId(`https://drive.google.com/drive/u/0/folders/${FOLDER}?usp=sharing`), C.parseFolderId(FOLDER)], [FOLDER, FOLDER, FOLDER]);
  check("folder: a file link or another host is refused", [C.parseFolderId(`https://drive.google.com/file/d/${FOLDER}/view`), C.parseFolderId("https://example.com/folders/" + FOLDER)], [null, null]);
  const good = { showName: "  Heir   in Hiding ", sheetUrl: `https://docs.google.com/spreadsheets/d/${SHEET}/edit`, folderUrl: `https://drive.google.com/drive/folders/${FOLDER}`, mode: "burn", style: "solid", episodeFrom: 1, episodeTo: 6 };
  const v = C.validateJobInput(good);
  check("valid input: name tidied, ids parsed, defaults (10 parallel, no redo, no extra srt)", [v.ok, v.value?.showName, v.value?.sheetId === SHEET, v.value?.folderId === FOLDER, v.value?.parallel, v.value?.redo, v.value?.alsoSrt, v.value?.style], [true, "Heir in Hiding", true, true, 10, false, false, "solid"]);
  const bad = (o) => C.validateJobInput({ ...good, ...o }).ok;
  check("invalid input is refused (name, links, mode, range, size, parallel)", [bad({ showName: "" }), bad({ showName: "x".repeat(81) }), bad({ sheetUrl: "nope" }), bad({ folderUrl: "nope" }), bad({ mode: "upscale4k" }), bad({ episodeFrom: 5, episodeTo: 2 }), bad({ episodeFrom: 1, episodeTo: 501 }), bad({ parallel: 0 }), bad({ parallel: 21 }), bad({ episodeFrom: 1.5 })], Array(10).fill(false));
  check("an episode LIST is de-duplicated and sorted; unknown style falls back to yellow", [C.validateJobInput({ ...good, episodes: [9, 3, 9, 4], episodeFrom: undefined, style: "pink" }).value.episodes, C.validateJobInput({ ...good, style: "pink" }).value.style], [[3, 4, 9], "yellow"]);

  // ---- job + registration
  const job = await C.createJob(db, W, actor, v.value);
  const J = job.id;
  check("job created: queued, zero counts, owner recorded", [job.status, job.counts.total, job.createdBy.uid === owner.uid, (await C.getJob(db, J)).showName], ["queued", 0, true, "Heir in Hiding"]);
  check("claim before anything is registered: no episode, 'waiting for registration'", [(await C.claimEpisode(db, J, "w1")).claim, (await C.claimEpisode(db, J, "w1")).waitingForRegistration], [null, true]);
  const items = [1, 2, 3, 4, 5, 6, 7].map((n) => ({ episode: n, name: `EP ${n}`, status: "waiting", seconds: 500 + n }));
  items.push({ episode: 8, status: "waiting", name: "x" });
  const reg = await C.registerEpisodes(db, J, [...items, { episode: 2, name: "EP 2", status: "waiting" }, { episode: 3, name: "EP 3", status: "hacked" }]);
  check("register: only episodes inside the job's range (1-6) are created; duplicates / bad status / out of range are skipped", [reg.ok, reg.created, reg.skipped, (await C.listEpisodes(db, J)).map((e) => e.episode)], [true, 6, 4, [1, 2, 3, 4, 5, 6]]);
  check("job moved to running once it has work; counts add up", [(await C.getJob(db, J)).status, (await C.getJob(db, J)).counts.waiting, (await C.getJob(db, J)).counts.total], ["running", 6, 6]);

  // ---- claiming
  const first = (await C.claimEpisode(db, J, "worker-A")).claim;
  check("claim hands out the lowest-numbered waiting episode, running with a lease and attempt 1", [first.episode, first.attempts, /^[a-z0-9]{24}$/.test(first.claimId)], [1, 1, true]);
  const racers = await Promise.all([1, 2, 3, 4, 5].map((i) => C.claimEpisode(db, J, `w${i}`)));
  const got = racers.map((r) => r.claim?.episode).filter(Boolean).sort();
  check("5 workers claiming at the same moment each get a DIFFERENT episode (no episode is handed out twice)", [got, new Set(got).size], [[2, 3, 4, 5, 6], 5]);
  check("nothing left to claim -> null (not an error)", [(await C.claimEpisode(db, J, "w9")).ok, (await C.claimEpisode(db, J, "w9")).claim], [true, null]);

  // ---- heartbeat, complete, fail
  const ep1 = (await db.doc(`subtitle_jobs/${J}/episodes/ep_1`).get()).data();
  const before = ep1.leaseUntil;
  const hb = await C.heartbeat(db, J, "ep_1", first.claimId, Date.now() + 60_000);
  check("heartbeat extends the lease", [hb.ok, (await db.doc(`subtitle_jobs/${J}/episodes/ep_1`).get()).data().leaseUntil > before], [true, true]);
  check("a wrong claim id is refused (409), a bad id shape is refused (400)", [(await C.heartbeat(db, J, "ep_1", "x".repeat(24))).status, (await C.heartbeat(db, J, "../x", "x".repeat(24))).status], [409, 400]);
  const done = await C.completeEpisode(db, J, "ep_1", first.claimId, {
    status: "ok", matchPct: 98.8, seconds: 528.5, timings: { speech_s: 128.3, encode_s: 157.8, "bad key!": 1 }, reasons: [],
    outputs: [{ kind: "video", name: "EP 1.mp4", driveFileId: "1AbCdEfGhIjKlMnOp", bytes: 127814759 }, { kind: "srt", name: "EP 1.srt", driveFileId: "../etc/passwd", bytes: 17566 }, { kind: "exe", name: "x", driveFileId: null, bytes: 1 }],
  });
  const e1 = (await db.doc(`subtitle_jobs/${J}/episodes/ep_1`).get()).data();
  check("complete ok: status ok, numbers kept, invalid output kinds / drive ids / timing keys dropped, claim cleared", [done.ok, e1.status, e1.matchPct, e1.outputs.map((o) => [o.kind, o.driveFileId]), Object.keys(e1.timings), e1.claimId], [true, "ok", 98.8, [["video", "1AbCdEfGhIjKlMnOp"], ["srt", null]], ["speech_s", "encode_s"], null]);
  check("completing the same claim twice is refused (409): a delivered episode can never be flipped", (await C.completeEpisode(db, J, "ep_1", first.claimId, { status: "flagged" })).status, 409);
  const c2 = racers.find((r) => r.claim.episode === 2).claim;
  const flag = await C.completeEpisode(db, J, "ep_2", c2.claimId, { status: "flagged", reasons: ["script matches only 4.9%\u0000\n" + "x".repeat(400), "", "second reason"], outputs: [{ kind: "draft_srt", name: "EP 2.draft.srt", driveFileId: null, bytes: 4564 }], matchPct: 4.9 });
  const e2 = (await db.doc(`subtitle_jobs/${J}/episodes/ep_2`).get()).data();
  check("complete flagged: reasons cleaned (control chars, 300 chars, empties dropped), draft srt kept", [flag.ok, e2.status, e2.reasons.length, e2.reasons[0].length <= 300 && !/[\u0000\n]/.test(e2.reasons[0]), e2.outputs[0].kind], [true, "flagged", 2, true, "draft_srt"]);
  const c3 = racers.find((r) => r.claim.episode === 3).claim;
  const f1 = await C.failEpisode(db, J, "ep_3", c3.claimId, "download failed");
  check("fail #1: put back to waiting for another try (attempt 1 of 3)", [f1.ok, f1.retry, (await db.doc(`subtitle_jobs/${J}/episodes/ep_3`).get()).data().status], [true, true, "waiting"]);
  let again = (await C.claimEpisode(db, J, "w")).claim;
  check("the retry is handed out again as attempt 2", [again.episode, again.attempts], [3, 2]);
  await C.failEpisode(db, J, "ep_3", again.claimId, "download failed");
  again = (await C.claimEpisode(db, J, "w")).claim;
  const f3 = await C.failEpisode(db, J, "ep_3", again.claimId, "download failed");
  check("fail on attempt 3: marked failed for good, with the reason", [again.attempts, f3.retry, (await db.doc(`subtitle_jobs/${J}/episodes/ep_3`).get()).data().status, (await db.doc(`subtitle_jobs/${J}/episodes/ep_3`).get()).data().reasons[0]], [3, false, "failed", "download failed"]);

  // ---- reconcile (a worker that died)
  const c4 = racers.find((r) => r.claim.episode === 4).claim;
  check("an unexpired lease is left alone", await C.reconcile(db, J, Date.now()), { requeued: 0, failed: 0 });
  const rc = await C.reconcile(db, J, Date.now() + 20 * 60_000);
  check("a worker that went quiet: its episodes (4, 5, 6) go back to waiting", [rc.requeued, rc.failed, (await db.doc(`subtitle_jobs/${J}/episodes/ep_4`).get()).data().status], [3, 0, "waiting"]);
  check("the dead worker's old claim id can no longer complete anything", (await C.completeEpisode(db, J, "ep_4", c4.claimId, { status: "ok" })).status, 409);

  // ---- rollup and cancel
  const counts = (await C.getJob(db, J)).counts;
  check("counts: ok 1, flagged 1, failed 1, waiting 3", [counts.ok, counts.flagged, counts.failed, counts.waiting, counts.total], [1, 1, 1, 3, 6]);
  const cancelled = await C.cancelJob(db, J);
  const eps = await C.listEpisodes(db, J);
  check("cancel: waiting episodes cancelled, finished ones untouched, job cancelled", [cancelled.status, eps.filter((e) => e.status === "cancelled").length, eps.find((e) => e.episode === 1).status], ["cancelled", 3, "ok"]);
  const afterCancel = await C.claimEpisode(db, J, "w");
  check("after cancel a worker is told to stop (no episode, cancelled)", [afterCancel.claim, afterCancel.cancelled], [null, true]);
  check("registering into a cancelled job is refused (409)", (await C.registerEpisodes(db, J, [{ episode: 1, name: "x", status: "waiting" }])).status, 409);

  // ---- a job that finishes by itself
  const job2 = await C.createJob(db, W, actor, { ...v.value, episodeFrom: 10, episodeTo: 11 });
  await C.registerEpisodes(db, job2.id, [{ episode: 10, name: "EP 10", status: "waiting" }, { episode: 11, name: "EP 11", status: "no_video" }]);
  const cl = (await C.claimEpisode(db, job2.id, "w")).claim;
  check("an episode with no video yet is registered but never claimed", [cl.episode, (await C.claimEpisode(db, job2.id, "w")).claim], [10, null]);
  await C.completeEpisode(db, job2.id, "ep_10", cl.claimId, { status: "ok" });
  const fin = await C.getJob(db, job2.id);
  check("job turns done when nothing is waiting or running (no_video does not hold it open)", [fin.status, fin.counts.ok, fin.counts.no_video], ["done", 1, 1]);
  check("worker config exposes only what the worker needs", Object.keys(await C.workerConfig(db, job2.id)).sort().join(","), "alsoSrt,copyTo,crop16x9,episodeFrom,episodeTo,episodes,finalDir,folderId,kbps,mode,nameFormat,parallel,redo,sheetId,showName,skipDirs,status,style,upscaleDir");

  check("job list for a workspace is newest first and scoped to it", [(await C.listJobs(db, W)).map((j) => j.id), (await C.listJobs(db, "some-other-workspace")).length], [[job2.id, J], 0]);
  // ---- SRT mode ("show"): show settings
  const showIn = { ...good, mode: "show", style: "house", finalDir: " Final Video / SRT/ ", nameFormat: "Ep {ep:02d}", kbps: 6400, crop16x9: true };
  const sv = C.validateJobInput(showIn);
  check("SRT mode: settings tidied and kept (nested folder, padded name, bitrate, crop)", [sv.ok, sv.value?.finalDir, sv.value?.nameFormat, sv.value?.kbps, sv.value?.crop16x9], [true, "Final Video/SRT", "Ep {ep:02d}", 6400, true]);
  const sbad = (o) => C.validateJobInput({ ...showIn, ...o }).ok;
  check("SRT mode: bad settings refused (no {ep}, two {ep}, {ep.x}, a folder in the name, .., empty folder, 4 levels, bitrate)",
    [sbad({ nameFormat: "EP" }), sbad({ nameFormat: "{ep}{ep}" }), sbad({ nameFormat: "{ep.__class__}" }), sbad({ nameFormat: "a/{ep}" }), sbad({ finalDir: "../x" }), sbad({ finalDir: "" }), sbad({ finalDir: "a/b/c/d" }), sbad({ kbps: 99 })], Array(8).fill(false));
  check("other modes carry no show settings", [v.value.finalDir, v.value.nameFormat, v.value.kbps, v.value.crop16x9], [null, null, null, false]);
  await C.saveShow(db, W, sv.value, false);
  let shows = await C.listShows(db, W);
  check("show saved after a run, look NOT saved unless asked", [shows.length, shows[0]?.finalDir, shows[0]?.nameFormat, shows[0]?.kbps, shows[0]?.style, shows[0]?.folderId === FOLDER], [1, "Final Video/SRT", "Ep {ep:02d}", 6400, null, true]);
  await C.saveShow(db, W, { ...sv.value, showName: "HEIR IN  hiding" }, true);
  shows = await C.listShows(db, W);
  check("same show (any case / spacing) is updated, not duplicated; look saved when asked", [shows.length, shows[0].style], [1, "house"]);
  check("shows are per workspace", (await C.listShows(db, "some-other-workspace")).length, 0);
  const job3 = await C.createJob(db, W, actor, sv.value);
  check("job config carries the show settings to the worker", (({ mode, finalDir, nameFormat, kbps, crop16x9 }) => [mode, finalDir, nameFormat, kbps, crop16x9])(await C.workerConfig(db, job3.id)), ["show", "Final Video/SRT", "Ep {ep:02d}", 6400, true]);

  // ---- a job that cannot start, and a refusal that cannot be retried
  const je = await C.jobError(db, job3.id, "The sheet cannot be opened by the worker:\n share it");
  const j3 = await C.getJob(db, job3.id);
  check("job-error: a queued job is stopped with the reason shown (cleaned)", [je.changed, j3.status, j3.message], [true, "failed", "The sheet cannot be opened by the worker: share it"]);
  check("job-error does not touch a job that is already running or done", (await C.jobError(db, job2.id, "late")).changed, false);
  const job4 = await C.createJob(db, W, actor, v.value);
  await C.registerEpisodes(db, job4.id, [{ episode: 1, name: "EP 1", status: "waiting" }]);
  const c41 = (await C.claimEpisode(db, job4.id, "w")).claim;
  const pf = await C.failEpisode(db, job4.id, c41.episodeId, c41.claimId, "no access", true);
  check("permanent failure: failed on attempt 1, no retry", [pf.retry, (await db.doc(`subtitle_jobs/${job4.id}/episodes/ep_1`).get()).data().status], [false, "failed"]);

  // ---- style previews
  const pin = C.validatePreviewInput({ ...showIn });
  check("preview input reuses the SRT checks", [pin.ok, pin.value?.finalDir, C.validatePreviewInput({ ...showIn, nameFormat: "x" }).ok], [true, "Final Video/SRT", false]);
  const pv = await C.createPreview(db, W, owner.uid, pin.value);
  check("preview starts running; worker config has the range and finals folder only", [pv.status, Object.keys(await C.previewConfig(db, pv.id)).sort().join(",")], ["running", "crop16x9,episodeFrom,episodeTo,episodes,finalDir,folderId,mode,sheetId,showName,skipDirs,status,upscale,upscaleDir"]);
  const jpg = "/9j/" + "A".repeat(100);
  check("a non-JPEG or oversized image is refused", [(await C.finishPreview(db, pv.id, { ok: true, images: { yellow: jpg, solid: "iVBORw0KGgo=", house: jpg } })).status, (await C.finishPreview(db, pv.id, { ok: true, images: { yellow: jpg, solid: "/9j/" + "A".repeat(260000), house: jpg } })).status], [400, 400]);
  await C.finishPreview(db, pv.id, { ok: true, images: { yellow: jpg, solid: jpg, house: jpg }, line: "I never\u0000 asked", episode: 3, videoName: "EP 3.mp4", extra: "x" });
  const pdone = await C.getPreview(db, pv.id);
  check("ready preview: three data-URL images, line cleaned, the episode used", [pdone.status, Object.keys(pdone.images).sort().join(","), pdone.images.solid.startsWith("data:image/jpeg;base64,/9j/"), pdone.line, pdone.episode, "input" in pdone], ["ready", "house,solid,yellow", true, "I never asked", 3, false]);
  check("a finished preview cannot be overwritten, and its config is gone", [(await C.finishPreview(db, pv.id, { ok: false, error: "x" })).ok, (await C.getPreview(db, pv.id)).status, await C.previewConfig(db, pv.id)], [true, "ready", null]);
  const pv2 = await C.createPreview(db, W, owner.uid, pin.value);
  await C.finishPreview(db, pv2.id, { ok: false, error: "No episode in the range has a video in the folder yet." });
  check("failed preview keeps the reason", [(await C.getPreview(db, pv2.id)).status, (await C.getPreview(db, pv2.id)).error], ["failed", "No episode in the range has a video in the folder yet."]);
  const pv3 = await C.createPreview(db, W, owner.uid, pin.value);
  check("a preview the worker never answered fails after 10 minutes", (await C.getPreview(db, pv3.id, Date.now() + 11 * 60 * 1000)).status, "failed");

  // ---- Upscale and Upscale + SRT (GPU worker)
  const upIn = { ...good, mode: "upscale_show", style: undefined, upscaleDir: " Upscaled ", upscaleSrtDir: "Upscaled + SRT", upscaleNameFormat: "Ep_{ep}", parallel: 5 };
  const uv = C.validateJobInput(upIn);
  check("Upscale + SRT: subtitled video -> the SRT folder, clean video -> the upscaled folder, .srt always, House by default, no bitrate",
    [uv.ok, uv.value?.finalDir, uv.value?.upscaleDir, uv.value?.nameFormat, uv.value?.alsoSrt, uv.value?.style, uv.value?.kbps], [true, "Upscaled + SRT", "Upscaled", "Ep_{ep}", true, "house", null]);
  const uo = C.validateJobInput({ ...upIn, mode: "upscale" });
  check("Upscale only: one folder (the upscaled one), no .srt, no second folder", [uo.ok, uo.value?.finalDir, uo.value?.upscaleDir, uo.value?.alsoSrt], [true, "Upscaled", null, false]);
  const ubad = (o) => C.validateJobInput({ ...upIn, ...o }).ok;
  check("Upscale: bad settings refused (same folder twice, no {ep}, .. folder, empty folder, more than 5 at a time)",
    [ubad({ upscaleSrtDir: "upscaled" }), ubad({ upscaleNameFormat: "Ep" }), ubad({ upscaleDir: "../x" }), ubad({ upscaleSrtDir: "" }), ubad({ parallel: 6 })], Array(5).fill(false));
  check("Upscale: a chosen look is kept", C.validateJobInput({ ...upIn, style: "yellow" }).value.style, "yellow");
  const uj = await C.createJob(db, W, actor, uv.value);
  check("the worker skips every output folder of this show folder (Finals, earlier jobs' and the saved show's folders)", (await C.workerConfig(db, uj.id)).skipDirs.map((s) => s.toLowerCase()).filter((s) => ["finals", "final video/srt", "upscaled", "upscaled + srt"].includes(s)).sort(), ["final video/srt", "finals", "upscaled", "upscaled + srt"]);
  check("Upscale + SRT job config carries both folders to the worker", (({ mode, finalDir, upscaleDir, nameFormat, alsoSrt }) => [mode, finalDir, upscaleDir, nameFormat, alsoSrt])(await C.workerConfig(db, uj.id)), ["upscale_show", "Upscaled + SRT", "Upscaled", "Ep_{ep}", true]);
  await C.registerEpisodes(db, uj.id, [1, 2, 3].map((n) => ({ episode: n, name: `Ep_${n}`, status: "waiting" })));
  const [u1, u2, u3] = [(await C.claimEpisode(db, uj.id, "g")).claim, (await C.claimEpisode(db, uj.id, "g")).claim, (await C.claimEpisode(db, uj.id, "g")).claim];
  await C.completeEpisode(db, uj.id, "ep_1", u1.claimId, { status: "ok", grade: "AMBER", warnings: ["No script in the sheet: subtitles are from the audio."], proof: jpg,
    outputs: [{ kind: "video", folder: "upscaled", name: "Ep_1.mp4", driveFileId: "1AbCdEfGhIjKlMnOp", bytes: 478e6 }, { kind: "video", folder: "final", name: "Ep_1.mp4", driveFileId: "1BbCdEfGhIjKlMnOp", bytes: 479e6 }, { kind: "srt", folder: "elsewhere", name: "Ep_1.srt", driveFileId: "1CbCdEfGhIjKlMnOp", bytes: 9e3 }] });
  const ue1 = (await db.doc(`subtitle_jobs/${uj.id}/episodes/ep_1`).get()).data();
  check("AMBER episode: delivered with its grade, warning, the output folders (an unknown folder is dropped) and a proof sheet",
    [ue1.status, ue1.grade, ue1.warnings.length, ue1.outputs.map((o) => o.folder ?? null), ue1.hasProof], ["ok", "AMBER", 1, ["upscaled", "final", null], true]);
  check("the proof sheet is kept apart from the episode and served only for its own job", [(await C.getProof(db, uj.id, "ep_1"))?.startsWith("data:image/jpeg;base64,/9j/"), "proof" in ue1, await C.getProof(db, J, "ep_1"), await C.getProof(db, uj.id, "../x")], [true, false, null, null]);
  await C.completeEpisode(db, uj.id, "ep_2", u2.claimId, { status: "ok", grade: "RED", reasons: ["Subtitle checks failed: subtitles 3 and 4 overlap"], proof: "iVBORw0KGgo=" });
  const ue2 = (await db.doc(`subtitle_jobs/${uj.id}/episodes/ep_2`).get()).data();
  check("RED is never shown as delivered, even if the worker said ok; a non-JPEG proof is dropped", [ue2.status, ue2.grade, ue2.hasProof, await C.getProof(db, uj.id, "ep_2")], ["flagged", "RED", false, null]);
  await C.completeEpisode(db, uj.id, "ep_3", u3.claimId, { status: "ok", grade: "PURPLE" });
  const ue3 = (await db.doc(`subtitle_jobs/${uj.id}/episodes/ep_3`).get()).data();
  check("an unknown grade is ignored", [ue3.status, "grade" in ue3], ["ok", false]);
  await C.saveShow(db, W, uv.value, true);
  shows = await C.listShows(db, W);
  check("an upscale run saves the upscale folders and name, and leaves the SRT run's settings and look as they were",
    [shows.length, shows[0].upscaleDir, shows[0].upscaleSrtDir, shows[0].upscaleNameFormat, shows[0].finalDir, shows[0].nameFormat, shows[0].kbps, shows[0].style], [1, "Upscaled", "Upscaled + SRT", "Ep_{ep}", "Final Video/SRT", "Ep {ep:02d}", 6400, "house"]);
  await C.saveShow(db, W, sv.value, false);
  shows = await C.listShows(db, W);
  check("a later SRT run keeps the saved upscale settings", [shows[0].upscaleDir, shows[0].upscaleNameFormat, shows[0].finalDir], ["Upscaled", "Ep_{ep}", "Final Video/SRT"]);
  const upv = C.validatePreviewInput({ ...upIn, upscale: true, episodeFrom: 1, episodeTo: 3 });
  const upp = await C.createPreview(db, W, owner.uid, upv.value);
  const upc = await C.previewConfig(db, upp.id);
  check("upscale preview: the GPU worker is told to make a before | after and to skip both upscale folders", [upv.ok, upc.mode, upc.upscale, upc.finalDir, upc.upscaleDir], [true, "upscale_show", true, "Upscaled + SRT", "Upscaled"]);
  check("upscale preview without its before | after image is refused", (await C.finishPreview(db, upp.id, { ok: true, images: { yellow: jpg, solid: jpg, house: jpg } })).status, 400);
  await C.finishPreview(db, upp.id, { ok: true, images: { yellow: jpg, solid: jpg, house: jpg, upscale: jpg }, episode: 1 });
  check("upscale preview ready with four images", Object.keys((await C.getPreview(db, upp.id)).images).sort().join(","), "house,solid,upscale,yellow");
  const plain = await C.createPreview(db, W, owner.uid, pin.value);
  await C.finishPreview(db, plain.id, { ok: true, images: { yellow: jpg, solid: jpg, house: jpg, upscale: jpg }, episode: 1 });
  check("an SRT preview never stores an upscale image", Object.keys((await C.getPreview(db, plain.id)).images).sort().join(","), "house,solid,yellow");

  console.log(state.failed ? `\n${state.failed} FAILED` : "\nALL PASSED");
  for (const d of (await db.collection("subtitle_jobs").where("workspaceId", "==", W).get()).docs) await db.recursiveDelete(d.ref);
  for (const col of ["subtitle_shows", "subtitle_previews", "subtitle_proofs"]) for (const d of (await db.collection(col).where("workspaceId", "==", W).get()).docs) await d.ref.delete();
  await purge(); process.exit(state.failed ? 1 : 0);
})().catch(async (e) => { console.error(String(e.stack || e.message).slice(0, 1200)); try { for (const col of ["subtitle_jobs", "subtitle_shows", "subtitle_previews", "subtitle_proofs"]) for (const d of (await db.collection(col).get()).docs) if (String(d.data().workspaceId || "").startsWith("qa-")) await db.recursiveDelete(d.ref); await purge(); } catch {} process.exit(1); });
