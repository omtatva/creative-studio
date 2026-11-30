// Security + correctness tests of the backend-mediated video-processing API (/api/internal/video-processing/{claim,heartbeat,complete,fail,reconcile}).
// Real dev server (VIDEO_PROCESSOR_CALLER/AUDIENCE configured), real Firestore + bucket, REAL Google-signed ID tokens (minted from the local test key),
// disposable workspaces. env: FFMPEG_PATH (fixture), QA_PROCESSOR_AUDIENCE (default feedo-local-processor-test)
const { db, bucket, BASE, MB, state, check, tok, post, mkUser, mkWorkspace, purge, env, crypto } = require("./qalib.cjs");
const { pathToFileURL } = require("url");
const { execFileSync } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");
const AUD = process.env.QA_PROCESSOR_AUDIENCE || "feedo-local-processor-test";
const API = `${BASE}/api/internal/video-processing`;

(async () => {
  const C = await import(pathToFileURL(path.resolve(__dirname, "../../../workers/video-processor/src/callbacks.mjs")).href);
  const keyFile = path.resolve(__dirname, "../../..", env.FIREBASE_SERVICE_ACCOUNT_PATH);
  const goodToken = await C.idTokenSource(AUD, { keyFile })();
  const wrongAudToken = await C.idTokenSource("some-other-audience", { keyFile })();
  const raw = async (action, body, token = goodToken) => { const r = await fetch(`${API}/${action}`, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };

  const owner = await mkUser("owner"), owner2 = await mkUser("owner2");
  const { W, P } = await mkWorkspace("cb1", owner);
  const { W: W2, P: P2 } = await mkWorkspace("cb2", owner2);
  const T = await tok(owner.uid);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cb-")); const vid = path.join(tmp, "v.mp4"), jpg = path.join(tmp, "t.jpg");
  execFileSync(process.env.FFMPEG_PATH, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25", "-t", "3", "-c:v", "libx264", "-pix_fmt", "yuv420p", vid]);
  execFileSync(process.env.FFMPEG_PATH, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180", "-frames:v", "1", jpg]);
  const seed = async (ws, proj, extra = {}) => {
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 20), name = "clip.mp4";
    const storagePath = `workspaces/${ws}/projects/${proj}/files/${id}/${name}`;
    await bucket.upload(vid, { destination: storagePath, metadata: { contentType: "video/mp4" } });
    const t = new Date().toISOString();
    await db.doc(`files/${id}`).set({ id, workspaceId: ws, projectId: proj, fileName: name, originalName: name, contentType: "video/mp4", assetType: "video", sizeBytes: fs.statSync(vid).size, url: "", thumbnailUrl: null, storagePath, uploadedBy: { uid: owner.uid, displayName: "QA", email: owner.email, photoURL: null }, reviewStatus: "none", statusId: "x", stageId: null, assetGroupId: id, versionNumber: 1, previousVersionId: null, isLatestVersion: true, durationSeconds: null, shareSettings: null, createdAt: t, updatedAt: t, ...extra });
    return { id, storagePath, base: `workspaces/${ws}/projects/${proj}/files/${id}/` };
  };
  const proc = async (id) => (await db.doc(`files/${id}`).get()).data()?.processing ?? null;
  const exists = async (p) => (await bucket.file(p).exists())[0];
  const outs = (f, claimId) => ({ thumb: `${f.base}derived/${claimId}/thumb.jpg`, proxy: `${f.base}derived/${claimId}/proxy-720p.mp4` });
  const putMp4 = (url) => fetch(url, { method: "PUT", headers: { "Content-Type": "video/mp4" }, body: fs.readFileSync(vid) }).then((r) => r.status);
  const md5 = async (p) => (await bucket.file(p).getMetadata())[0].md5Hash;
  const claimDoc = (id) => db.doc(`processing_claims/${id}`);
  const backdate = (id, ms = 4 * 3600 * 1000) => claimDoc(id).update({ createdAt: Date.now() - ms });
  const putJpg = (url, ct = "image/jpeg") => fetch(url, { method: "PUT", headers: { "Content-Type": ct }, body: fs.readFileSync(jpg) }).then((r) => r.status);
  const goodMeta = { durationSeconds: 3, width: 640, height: 360, frameRate: 25, videoCodec: "h264", audioCodec: null, container: "mov,mp4,m4a,3gp,3g2,mj2", bitRate: 400000 };

  // ---- A. caller authentication
  const A = await seed(W, P);
  check("AUTH: no token -> 401", (await raw("claim", { fileId: A.id }, null)).status, 401);
  check("AUTH: garbage bearer -> 401", (await raw("claim", { fileId: A.id }, "not.a.token")).status, 401);
  check("AUTH: a Firebase USER ID token is not accepted -> 401", (await raw("claim", { fileId: A.id }, T)).status, 401);
  check("AUTH: a Google ID token for the WRONG audience -> 401", (await raw("claim", { fileId: A.id }, wrongAudToken)).status, 401);
  const tamper = goodToken.split("."); const pl = JSON.parse(Buffer.from(tamper[1], "base64url")); pl.email = "attacker@evil.example"; tamper[1] = Buffer.from(JSON.stringify(pl)).toString("base64url");
  check("AUTH: a token with a modified payload (signature no longer valid) -> 401", (await raw("claim", { fileId: A.id }, tamper.join("."))).status, 401);
  check("INPUT: malformed fileId -> 400; missing claimId -> 400; unknown action -> 404 (all only after auth)", [(await raw("claim", { fileId: "../x" })).status, (await raw("heartbeat", { fileId: A.id })).status, (await raw("explode", { fileId: A.id, claimId: "a".repeat(32) })).status], [400, 400, 404]);

  // ---- B. claim + signed-URL scope
  const c1 = await raw("claim", { fileId: A.id });
  const claimA = c1.body;
  check("CLAIM: valid caller -> 200 with claimId + 3 signed URLs; file now processing, attempt 1", [c1.status, /^[a-f0-9]{32}$/.test(claimA.claimId), !!claimA.sourceUrl && !!claimA.thumbUploadUrl && !!claimA.proxyUploadUrl, (await proc(A.id)).status, (await proc(A.id)).attempts], [200, true, true, "processing", 1]);
  const u = (s) => decodeURIComponent(new URL(s).pathname);
  check("CLAIM: URLs are derived from the RECORD: source = the original, uploads = this CLAIM's own derived/{claimId}/thumb.jpg and proxy-720p.mp4", [u(claimA.sourceUrl).endsWith(A.storagePath), u(claimA.thumbUploadUrl).endsWith(outs(A, claimA.claimId).thumb), u(claimA.proxyUploadUrl).endsWith(outs(A, claimA.claimId).proxy)], [true, true, true]);
  check("CLAIM: a server-only claim record pins exactly this claim's two outputs and has NO TTL field (only complete/fail/reconcile may remove it)", await (async () => { const c = (await claimDoc(claimA.claimId).get()).data(); return [c.fileId, c.thumbPath, c.proxyPath, "expireAt" in c]; })(), [A.id, outs(A, claimA.claimId).thumb, outs(A, claimA.claimId).proxy, false]);
  const srcPut = await fetch(claimA.sourceUrl, { method: "PUT", body: "x" }).then((r) => r.status);
  const srcRange = await fetch(claimA.sourceUrl, { headers: { Range: "bytes=0-9" } }).then((r) => r.status);
  check("SOURCE URL is READ-only: Range GET 206, PUT refused", [srcRange, srcPut >= 400], [206, true]);
  const tUrl = new URL(claimA.thumbUploadUrl); tUrl.pathname = tUrl.pathname.replace(`${claimA.claimId}/thumb.jpg`, `${"0".repeat(32)}/thumb.jpg`);
  const oUrl = new URL(claimA.thumbUploadUrl); oUrl.pathname = oUrl.pathname.replace(`derived/${claimA.claimId}/thumb.jpg`, "clip.mp4");
  check("UPLOAD URL is pinned: re-pointed at another claim's folder -> refused; at the ORIGINAL -> refused; wrong content type -> refused", [(await putJpg(tUrl.toString())) >= 400, (await putJpg(oUrl.toString())) >= 400, (await putJpg(claimA.thumbUploadUrl, "text/plain")) >= 400], [true, true, true]);
  check("…and the original object is untouched", (await bucket.file(A.storagePath).getMetadata())[0].size, String(fs.statSync(vid).size));
  check("CLAIM while the lease is live -> skip (no second claim)", (await raw("claim", { fileId: A.id })).body.skip, "another worker holds a live lease");

  // ---- C. complete: validation, stale claims, injection, idempotency
  check("COMPLETE before the thumbnail exists -> 400 derivatives missing (the job's word is not enough)", (await raw("complete", { fileId: A.id, claimId: claimA.claimId, metadata: goodMeta, proxy: { skipped: "small" } })).status, 400);
  check("UPLOAD to the pinned thumb URL -> 200", await putJpg(claimA.thumbUploadUrl), 200);
  check("COMPLETE with junk metadata -> 400, state unchanged", [(await raw("complete", { fileId: A.id, claimId: claimA.claimId, metadata: { durationSeconds: "NaN" }, proxy: { skipped: "small" } })).status, (await proc(A.id)).status], [400, "processing"]);
  check("COMPLETE claiming a proxy that does not exist -> 400", (await raw("complete", { fileId: A.id, claimId: claimA.claimId, metadata: goodMeta, proxy: { generated: true } })).status, 400);
  check("COMPLETE with an unknown skip reason -> 400", (await raw("complete", { fileId: A.id, claimId: claimA.claimId, metadata: goodMeta, proxy: { skipped: "because-i-said-so" } })).status, 400);
  check("COMPLETE with a FORGED claimId -> 409, state unchanged", [(await raw("complete", { fileId: A.id, claimId: crypto.randomBytes(16).toString("hex"), metadata: goodMeta, proxy: { skipped: "small" } })).status, (await proc(A.id)).status], [409, "processing"]);
  const inj = await raw("complete", { fileId: A.id, claimId: claimA.claimId, metadata: { ...goodMeta, videoCodec: "h264; DROP", evil: "x" }, proxy: { skipped: "small" }, status: "unsupported", thumbnailPath: "workspaces/OTHER/evil.jpg", proxyPath: "workspaces/OTHER/evil.mp4", processing: { status: "failed" } });
  const pA = await proc(A.id);
  check("COMPLETE (valid) -> 200 ready; injected status/paths ignored; paths server-derived; bad codec string dropped; unknown fields dropped", [inj.status, pA.status, pA.thumbnailPath, pA.proxyPath, pA.metadata.videoCodec, "evil" in pA.metadata, pA.proxySkipped], [200, "ready", outs(A, claimA.claimId).thumb, null, null, false, "Source is already small enough to play smoothly."]);
  check("COMPLETE fills the file's unknown duration from the verified metadata", (await db.doc(`files/${A.id}`).get()).data().durationSeconds, 3);
  const dup = await raw("complete", { fileId: A.id, claimId: claimA.claimId, metadata: goodMeta, proxy: { skipped: "small" } });
  check("DUPLICATE complete (same claim) -> 200 already, finishedAt unchanged", [dup.status, dup.body.already, (await proc(A.id)).finishedAt], [200, true, pA.finishedAt]);
  check("FAIL after ready with the same claim -> 409, state stays ready", [(await raw("fail", { fileId: A.id, claimId: claimA.claimId, code: "error" })).status, (await proc(A.id)).status], [409, "ready"]);
  check("CLAIM a ready file -> skip already ready", (await raw("claim", { fileId: A.id })).body.skip, "already ready");

  // ---- D. cross-workspace / cross-file
  const B = await seed(W2, P2);
  const cB = (await raw("claim", { fileId: B.id })).body;
  check("CROSS-WORKSPACE: a file in another workspace gets URLs ONLY for its own folder", [u(cB.sourceUrl).endsWith(B.storagePath), u(cB.thumbUploadUrl).includes(`workspaces/${W2}/`), u(cB.thumbUploadUrl).includes(`workspaces/${W}/`)], [true, true, false]);
  check("CROSS-FILE: file A's claimId used for file B -> 409, B unchanged", [(await raw("complete", { fileId: B.id, claimId: claimA.claimId, metadata: goodMeta, proxy: { skipped: "small" } })).status, (await proc(B.id)).status], [409, "processing"]);
  const X = await seed(W, P, {}); await db.doc(`files/${X.id}`).update({ workspaceId: W2, projectId: P2 }); // inconsistent record: path in W, record claims W2
  check("INCONSISTENT record (path outside its own workspace/project folder) -> skip, no URLs issued", [(await raw("claim", { fileId: X.id })).body.skip, (await proc(X.id))], ["unexpected storage layout", null]);
  check("NON-VIDEO file -> skip", (await raw("claim", { fileId: (await seed(W, P, { assetType: "image" })).id })).body.skip, "not a video");
  check("UNKNOWN file -> skip missing", (await raw("claim", { fileId: "doesNotExist12345" })).body.skip, "missing");

  // ---- E. failure path, unknown codes, retry limits
  check("FAIL with an unknown code -> 400", (await raw("fail", { fileId: B.id, claimId: cB.claimId, code: "ready" })).status, 400);
  await putJpg(cB.thumbUploadUrl);
  const fB = await raw("fail", { fileId: B.id, claimId: cB.claimId, code: "error" });
  const pB = await proc(B.id);
  check("FAIL (error) -> failed with the FIXED server message; partial outputs deleted; claim record forgotten", [fB.status, pB.status, pB.error, await exists(outs(B, cB.claimId).thumb), (await claimDoc(cB.claimId).get()).exists], [200, "failed", "Processing failed.", false, false]);
  check("DUPLICATE fail -> 200 already", (await raw("fail", { fileId: B.id, claimId: cB.claimId, code: "error" })).body.already, true);
  check("RETRY: a failed file can be claimed again (attempt 2, new claimId)", await (async () => { const c = (await raw("claim", { fileId: B.id })).body; return [!!c.claimId && c.claimId !== cB.claimId, (await proc(B.id)).attempts]; })(), [true, 2]);
  await db.doc(`files/${B.id}`).update({ processing: { status: "failed", attempts: 3, error: "x", updatedAt: Date.now() } });
  check("RETRY LIMIT: after 3 attempts the claim is refused (too many attempts), status stays failed", [(await raw("claim", { fileId: B.id })).body.skip, (await proc(B.id)).status], ["too many attempts", "failed"]);
  const S = await seed(W, P); await db.doc(`files/${S.id}`).update({ processing: { status: "processing", attempts: 1, leaseUntil: Date.now() - 60_000, updatedAt: Date.now() } });
  check("STALE lease (crashed worker) can be taken over", !!(await raw("claim", { fileId: S.id })).body.claimId, true);

  // ---- F. file deleted during processing
  const D = await seed(W, P);
  const cD = (await raw("claim", { fileId: D.id })).body;
  await putJpg(cD.thumbUploadUrl);
  check("(setup) thumbnail written while processing", await exists(outs(D, cD.claimId).thumb), true);
  const del = await post(T, "/api/files/delete", { workspaceId: W, fileId: D.id });
  await putJpg(cD.thumbUploadUrl); // the in-flight worker writes again AFTER the delete
  const hD = await raw("heartbeat", { fileId: D.id, claimId: cD.claimId });
  check("DELETED mid-run: delete 200; heartbeat -> 410; outputs written after the delete are removed by the backend", [del.status, hD.status, await exists(outs(D, cD.claimId).thumb)], [200, 410, false]);
  await putJpg(cD.thumbUploadUrl);
  const cpD = await raw("complete", { fileId: D.id, claimId: cD.claimId, metadata: goodMeta, proxy: { skipped: "small" } });
  check("DELETED mid-run: complete -> 410, no record resurrected, no orphaned derivative left", [cpD.status, (await db.doc(`files/${D.id}`).get()).exists, (await bucket.getFiles({ prefix: D.base }))[0].length], [410, false, 0]);

  check("DELETED mid-run: the claim record is KEPT (so later stray uploads of the dead worker are still reconciled)", (await claimDoc(cD.claimId).get()).exists, true);

  // ---- G. a superseded worker can never overwrite what another claim published
  const E = await seed(W, P);
  const e1 = (await raw("claim", { fileId: E.id })).body; // worker 1
  await putJpg(e1.thumbUploadUrl);
  await db.doc(`files/${E.id}`).update({ "processing.leaseUntil": Date.now() - 60_000 }); // worker 1 hangs; its lease lapses
  const e2 = (await raw("claim", { fileId: E.id })).body; // worker 2 takes over
  check("SUPERSEDE: lapsed lease taken over with a NEW claim (own folder); the superseded claim's outputs deleted at takeover", [!!e2.claimId && e2.claimId !== e1.claimId, await exists(outs(E, e1.claimId).thumb), (await proc(E.id)).attempts], [true, false, 2]);
  await putJpg(e2.thumbUploadUrl); await putMp4(e2.proxyUploadUrl);
  const ce2 = await raw("complete", { fileId: E.id, claimId: e2.claimId, metadata: goodMeta, proxy: { generated: true } });
  const pub = outs(E, e2.claimId), pubThumbMd5 = await md5(pub.thumb), pubProxyMd5 = await md5(pub.proxy);
  const pE = await proc(E.id);
  check("SUPERSEDE: worker 2 publishes its own folder (thumb + proxy); proxyBytes read from GCS", [ce2.status, pE.status, pE.thumbnailPath, pE.proxyPath, pE.proxyBytes], [200, "ready", pub.thumb, pub.proxy, fs.statSync(vid).size]);
  const reTarget = new URL(e1.thumbUploadUrl); reTarget.pathname = reTarget.pathname.replace(e1.claimId, e2.claimId);
  const late = [await putJpg(e1.thumbUploadUrl), await putMp4(e1.proxyUploadUrl), await putJpg(reTarget.toString())];
  check("SUPERSEDE: the stale worker can only write its OWN unpublished folder; re-pointing its URL at the published folder is refused", [late[0], late[1], late[2] >= 400], [200, 200, true]);
  check("SUPERSEDE: the published objects are byte-identical after the stale worker's uploads", [await md5(pub.thumb), await md5(pub.proxy)], [pubThumbMd5, pubProxyMd5]);
  const hE1 = await raw("heartbeat", { fileId: E.id, claimId: e1.claimId });
  const pE1 = await proc(E.id);
  check("SUPERSEDE: stale heartbeat -> 409; its stray outputs deleted; published outputs + ready state intact", [hE1.status, await exists(outs(E, e1.claimId).thumb), await exists(outs(E, e1.claimId).proxy), await exists(pub.thumb), await exists(pub.proxy), pE1.status, pE1.claimId], [409, false, false, true, true, "ready", e2.claimId]);
  const cE1 = await raw("complete", { fileId: E.id, claimId: e1.claimId, metadata: goodMeta, proxy: { skipped: "small" } });
  const fE1 = await raw("fail", { fileId: E.id, claimId: e1.claimId, code: "error" });
  check("SUPERSEDE: stale complete / fail -> 409; the file stays ready with worker 2's outputs", [cE1.status, fE1.status, (await proc(E.id)).status, (await proc(E.id)).thumbnailPath], [409, 409, "ready", pub.thumb]);
  // race: the PUBLISHING claim's own late heartbeat/fail arrives while its claim record still exists
  await claimDoc(e2.claimId).set({ fileId: E.id, base: E.base, thumbPath: pub.thumb, proxyPath: pub.proxy, createdAt: Date.now() });
  const hE2 = await raw("heartbeat", { fileId: E.id, claimId: e2.claimId }), fE2 = await raw("fail", { fileId: E.id, claimId: e2.claimId, code: "error" });
  check("SETTLED: a late heartbeat / fail from the PUBLISHING claim -> 409 and its published outputs are NOT touched", [hE2.status, fE2.status, await exists(pub.thumb), await exists(pub.proxy), (await proc(E.id)).status], [409, 409, true, true, "ready"]);

  // ---- H. crash-after-upload: reconciliation
  check("RECONCILE: requires the processor identity (no token / wrong audience -> 401)", [(await raw("reconcile", {}, null)).status, (await raw("reconcile", {}, wrongAudToken)).status], [401, 401]);
  const H = await seed(W, P);
  const h1 = (await raw("claim", { fileId: H.id })).body;
  await putJpg(h1.thumbUploadUrl); await putMp4(h1.proxyUploadUrl); // H: worker uploads BOTH outputs, then dies before any callback
  await putJpg(e1.thumbUploadUrl); // E: the superseded worker uploads AGAIN after its 409, then exits silently
  await putJpg(cD.thumbUploadUrl); // D: the deleted file's worker uploads after everything
  const young = await raw("reconcile", {});
  check("RECONCILE: claims younger than the signed-URL lifetime are left alone (their workers may still be running)", [young.status, await exists(outs(H, h1.claimId).thumb), (await proc(H.id)).status, await exists(outs(E, e1.claimId).thumb), await exists(outs(D, cD.claimId).thumb)], [200, true, "processing", true, true]);
  for (const id of [h1.claimId, e1.claimId, cD.claimId, e2.claimId]) await backdate(id); // as if 4 h passed: every URL of these claims has expired
  const rec = await raw("reconcile", {});
  const pH = await proc(H.id);
  check("RECONCILE: crashed-after-upload claim -> both outputs deleted, file marked failed (retryable), claim forgotten", [rec.status, await exists(outs(H, h1.claimId).thumb), await exists(outs(H, h1.claimId).proxy), pH.status, pH.error, (await claimDoc(h1.claimId).get()).exists], [200, false, false, "failed", "Processing stopped unexpectedly.", false]);
  check("RECONCILE: the superseded worker's late stray upload deleted; claim forgotten", [await exists(outs(E, e1.claimId).thumb), (await claimDoc(e1.claimId).get()).exists], [false, false]);
  check("RECONCILE: the deleted file's late stray upload deleted (nothing left under its folder); claim forgotten", [(await bucket.getFiles({ prefix: D.base }))[0].length, (await claimDoc(cD.claimId).get()).exists], [0, false]);
  check("RECONCILE: the PUBLISHED claim's outputs are kept, file stays ready; only its record is forgotten", [await exists(pub.thumb), await exists(pub.proxy), (await proc(E.id)).status, (await claimDoc(e2.claimId).get()).exists], [true, true, "ready", false]);
  check("RECONCILE: reports what it did (>=1 marked failed, >=3 claims' outputs deleted)", [rec.body.markedFailed >= 1, rec.body.deletedOutputs >= 3], [true, true]);
  const again = await raw("reconcile", {});
  check("RECONCILE: idempotent — a second pass changes nothing for these files", [again.status, (await proc(H.id)).status, (await proc(E.id)).status, await exists(pub.thumb)], [200, "failed", "ready", true]);
  check("RECONCILE: a file failed by reconciliation can be claimed again (attempt 2, fresh folder)", await (async () => { const c = (await raw("claim", { fileId: H.id })).body; return [!!c.claimId && c.claimId !== h1.claimId, (await proc(H.id)).attempts]; })(), [true, 2]);


  // ---- I. a PUBLISHED result survives reprocessing until a NEW result is published (atomic swap); old objects outlive open playback tickets
  const R = await seed(W, P);
  const refsOk = async (id) => { const p = await proc(id); const ps = [p?.thumbnailPath, p?.proxyPath].filter(Boolean); return ps.length === 2 && (await Promise.all(ps.map(exists))).every(Boolean); };
  const ticket = async (id) => (await post(T, "/api/files/preview", { workspaceId: W, fileId: id })).body;
  const stream = async (tk) => { const s = await fetch(`${BASE}/api/files/preview?t=${tk}`, { headers: { Range: "bytes=0-99" } }); return { status: s.status, bytes: Buffer.from(await s.arrayBuffer()) }; };
  const play = async (id) => { const t = await ticket(id); return `${t.variant}:${(await stream(t.ticket)).status}`; };
  const r1 = (await raw("claim", { fileId: R.id })).body;
  await putJpg(r1.thumbUploadUrl); await putMp4(r1.proxyUploadUrl);
  await raw("complete", { fileId: R.id, claimId: r1.claimId, metadata: goodMeta, proxy: { generated: true } });
  const v1 = outs(R, r1.claimId), v1md5 = [await md5(v1.thumb), await md5(v1.proxy)];
  // watch the published reference for the whole section: it must point at existing objects at EVERY sample
  let watchOn = true, watchSamples = 0, watchBroken = 0;
  const watcher = (async () => { while (watchOn) { watchSamples++; if (!(await refsOk(R.id))) watchBroken++; } })();
  check("PUBLISH (setup): run 1 published (publishedClaimId = run 1), its proxy plays", [(await proc(R.id)).status, (await proc(R.id)).publishedClaimId, (await proc(R.id)).proxyPath, await play(R.id)], ["ready", r1.claimId, v1.proxy, "proxy:206"]);
  await db.doc(`files/${R.id}`).update({ "processing.status": "queued", "processing.attempts": 0, "processing.leaseUntil": null }); // a reprocess request, as the retry route makes it (attempts reset, published fields kept)
  const r2 = (await raw("claim", { fileId: R.id })).body;
  const q2 = await proc(R.id);
  check("REPROCESS: a new claim starts while run 1's result stays published, present, byte-identical and playable", [!!r2.claimId, q2.status, q2.claimId === r2.claimId, q2.publishedClaimId, q2.thumbnailPath, q2.proxyPath, await refsOk(R.id), [await md5(v1.thumb), await md5(v1.proxy)], await play(R.id)], [true, "processing", true, r1.claimId, v1.thumb, v1.proxy, true, v1md5, "proxy:206"]);
  await putJpg(r2.thumbUploadUrl);
  const fR2 = await raw("fail", { fileId: R.id, claimId: r2.claimId, code: "error" });
  const q3 = await proc(R.id);
  check("NEW RUN FAILS while old outputs exist: failed + fixed message; run 2's partial output deleted; run 1's result still published, present, playable", [fR2.status, q3.status, q3.error, await exists(outs(R, r2.claimId).thumb), q3.publishedClaimId, q3.proxyPath, await refsOk(R.id), await play(R.id)], [200, "failed", "Processing failed.", false, r1.claimId, v1.proxy, true, "proxy:206"]);
  const r3 = (await raw("claim", { fileId: R.id })).body; // retry: run 3 ...
  await putJpg(r3.thumbUploadUrl); await putMp4(r3.proxyUploadUrl);
  await db.doc(`files/${R.id}`).update({ "processing.leaseUntil": Date.now() - 60_000 }); // ... hangs; its lease lapses
  const r4 = (await raw("claim", { fileId: R.id })).body; // run 4 takes over
  check("SUPERSEDED run 3: its outputs deleted at takeover; run 1 still published + present", [await exists(outs(R, r3.claimId).thumb), await exists(outs(R, r3.claimId).proxy), (await proc(R.id)).publishedClaimId, await refsOk(R.id)], [false, false, r1.claimId, true]);
  await putJpg(r4.thumbUploadUrl); await putMp4(r4.proxyUploadUrl);
  const oldTicket = await ticket(R.id); // a viewer opened the video BEFORE the swap (ticket pinned to run 1's proxy)
  check("BEFORE run 4 completes: run 1's objects are still there and still referenced", [await exists(v1.thumb), await exists(v1.proxy), (await proc(R.id)).proxyPath, oldTicket.variant], [true, true, v1.proxy, "proxy"]);
  const cR4 = await raw("complete", { fileId: R.id, claimId: r4.claimId, metadata: goodMeta, proxy: { generated: true } });
  const v4 = outs(R, r4.claimId), q4 = await proc(R.id), v4md5 = await md5(v4.proxy);
  const cl4 = (await db.doc(`processing_cleanups/${r4.claimId}`).get()).data();
  check("SWAP: run 4 published atomically (thumb + proxy + publishedClaimId switch together); claim record gone", [cR4.status, q4.status, q4.publishedClaimId, q4.thumbnailPath, q4.proxyPath, await refsOk(R.id), (await claimDoc(r4.claimId).get()).exists], [200, "ready", r4.claimId, v4.thumb, v4.proxy, true, false]);
  check("OLD OUTPUTS after the swap: kept for the playback-ticket lifetime, scheduled (in the same transaction) for deletion", [await exists(v1.thumb), await exists(v1.proxy), JSON.stringify([...cl4.paths].sort()) === JSON.stringify([v1.proxy, v1.thumb].sort()), cl4.cleanupAfter - cl4.publishedAt], [true, true, true, 4 * 3600 * 1000]);
  const [v1Head] = await bucket.file(v1.proxy).download({ start: 0, end: 99 });
  const oldPlay = await stream(oldTicket.ticket), newPlay = await stream((await ticket(R.id)).ticket);
  const [v4Head] = await bucket.file(v4.proxy).download({ start: 0, end: 99 });
  check("NO BROKEN PLAYBACK: a ticket issued before the swap still streams run 1's proxy; a new ticket streams run 4's", [oldPlay.status, oldPlay.bytes.equals(v1Head), newPlay.status, newPlay.bytes.equals(v4Head)], [206, true, 206, true]);
  // late callbacks AFTER the swap: the superseded run 3 and the previously published run 1
  const late3 = await putJpg(r3.thumbUploadUrl);
  const c3 = await raw("complete", { fileId: R.id, claimId: r3.claimId, metadata: goodMeta, proxy: { skipped: "small" } });
  const hb1 = await raw("heartbeat", { fileId: R.id, claimId: r1.claimId });
  const fl1 = await raw("fail", { fileId: R.id, claimId: r1.claimId, code: "error" });
  check("LATE CALLBACKS after the swap (superseded run 3 complete, old run 1 heartbeat/fail) -> 409; run 4 stays published byte-identical; run 3's stray upload removed", [late3, c3.status, hb1.status, fl1.status, (await proc(R.id)).publishedClaimId, (await proc(R.id)).status, await md5(v4.proxy) === v4md5, await exists(outs(R, r3.claimId).thumb), await refsOk(R.id)], [200, 409, 409, 409, r4.claimId, "ready", true, false, true]);
  check("…and run 1's objects are still kept (grace period not over)", [await exists(v1.thumb), await exists(v1.proxy)], [true, true]);
  const early = await raw("reconcile", {});
  check("RECONCILE before the grace period ends: replaced objects kept", [early.status, await exists(v1.proxy), (await db.doc(`processing_cleanups/${r4.claimId}`).get()).exists], [200, true, true]);
  await db.doc(`processing_cleanups/${r4.claimId}`).update({ cleanupAfter: Date.now() - 1000 }); // as if 4 h had passed
  const after = await raw("reconcile", {});
  check("RECONCILE after the grace period: ONLY run 1's replaced objects deleted; run 4 published + present + playable; schedule removed", [after.body.replacedDeleted >= 2, await exists(v1.thumb), await exists(v1.proxy), await refsOk(R.id), await play(R.id), (await db.doc(`processing_cleanups/${r4.claimId}`).get()).exists, (await bucket.getFiles({ prefix: `${R.base}derived/` }))[0].length], [true, false, false, true, "proxy:206", false, 2]);
  check("…a pre-swap ticket AFTER its proxy was finally deleted -> 404 (the player then falls back to the original), the new ticket keeps working", [(await stream(oldTicket.ticket)).status, await play(R.id)], [404, "proxy:206"]);
  watchOn = false; await watcher;
  check("NO BROKEN PUBLISHED REFERENCE at any sampled moment of section I (record -> both objects exist)", [watchSamples > 20, watchBroken], [true, 0]);
  check("a schedule can never delete a CURRENTLY referenced object (re-checked at deletion time)", await (async () => { await db.doc(`processing_cleanups/qa-guard-${R.id}`).set({ fileId: R.id, paths: [v4.thumb, v4.proxy], publishedAt: 0, cleanupAfter: 0 }); await raw("reconcile", {}); return [await exists(v4.thumb), await exists(v4.proxy), (await db.doc(`processing_cleanups/qa-guard-${R.id}`).get()).exists]; })(), [true, true, false]);

  // cleanup: claim records for our files, fixtures, workspaces
  for (const d of (await db.collection("processing_claims").get()).docs) if ([A, B, X, S, D, E, H, R].some((f) => f.id === d.data().fileId)) await d.ref.delete();
  for (const d of (await db.collection("processing_cleanups").get()).docs) if ([A, B, X, S, D, E, H, R].some((f) => f.id === d.data().fileId)) await d.ref.delete();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(state.failed ? `\n${state.failed} FAILED` : "\nALL PASSED");
  await purge(); process.exit(state.failed ? 1 : 0);
})().catch(async (e) => { console.error(String(e.stack || e.message).slice(0, 900)); await purge().catch(() => undefined); process.exit(1); });
