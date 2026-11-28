// Retry handling of the worker's callback client (workers/video-processor/src/callbacks.mjs).
// Part 1: scripted fake transport (no network). Part 2: against the real dev server — a response LOST after the backend committed must be
// safe to retry (idempotent), with a real Google-signed ID token.   env: FFMPEG_PATH (fixture), QA_PROCESSOR_AUDIENCE
const { db, bucket, BASE, state, check, mkUser, mkWorkspace, purge, env, crypto } = require("./qalib.cjs");
const { pathToFileURL } = require("url");
const { execFileSync } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");

(async () => {
  const C = await import(pathToFileURL(path.resolve(__dirname, "../../../workers/video-processor/src/callbacks.mjs")).href);

  // ---- 1. scripted transport
  const scripted = (steps) => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, auth: init.headers.Authorization, body: JSON.parse(init.body) });
      const s = steps.shift();
      if (s === "net") throw new TypeError("fetch failed");
      return new Response(JSON.stringify(s.body ?? {}), { status: s.status });
    };
    return { calls, api: C.makeApi({ baseUrl: "https://backend.test/api/internal/video-processing", getToken: async () => "tok", fetchImpl, retryBaseMs: 1 }) };
  };
  let t = scripted(["net", { status: 503 }, { status: 200, body: { ok: true } }]);
  check("network error + 503 are retried; the 3rd attempt's 200 is returned", [await t.api.heartbeat("f1", "c1"), t.calls.length], [{ ok: true }, 3]);
  t = scripted(["net", "net", "net", "net"]);
  check("4 network failures -> gives up with a scrubbed error (no URL/token)", [await t.api.claim("f1").then(() => "resolved", (e) => e.message), t.calls.length], ["callback claim unreachable", 4]);
  t = scripted([{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }]);
  check("persistent 5xx -> 4 attempts then throws with the status only", [await t.api.complete("f1", "c1", {}).then(() => "resolved", (e) => `${e.message}|${e.status}`), t.calls.length], ["callback complete failed (500)|500", 4]);
  t = scripted([{ status: 400, body: { error: "invalid metadata" } }]);
  check("4xx is NOT retried (one call)", [await t.api.complete("f1", "c1", {}).then(() => "resolved", (e) => e.status), t.calls.length], [400, 1]);
  t = scripted([{ status: 401 }]);
  check("401 (auth) is NOT retried", [await t.api.claim("f1").then(() => "resolved", (e) => e.status), t.calls.length], [401, 1]);
  t = scripted([{ status: 410 }]);
  check("410 -> { gone: true } (file deleted), no retry", [await t.api.heartbeat("f1", "c1"), t.calls.length], [{ gone: true }, 1]);
  t = scripted([{ status: 409 }]);
  check("409 -> { stale: true } (another claim owns the file), no retry", [await t.api.fail("f1", "c1", "error"), t.calls.length], [{ stale: true }, 1]);
  t = scripted([{ status: 200 }]);
  await t.api.complete("f1", "c1", { metadata: { durationSeconds: 1 }, proxy: { skipped: "small" } });
  check("requests carry only ids + result and a Bearer token, to the configured base URL", [t.calls[0].url, t.calls[0].auth, Object.keys(t.calls[0].body).sort()], ["https://backend.test/api/internal/video-processing/complete", "Bearer tok", ["claimId", "fileId", "metadata", "proxy"]]);

  // ---- 2. real backend: a lost response after commit is retried safely
  const AUD = process.env.QA_PROCESSOR_AUDIENCE || "feedo-local-processor-test";
  const keyFile = path.resolve(__dirname, "../../..", env.FIREBASE_SERVICE_ACCOUNT_PATH);
  const getToken = C.idTokenSource(AUD, { keyFile });
  let loseNext = 0;
  const lossy = async (url, init) => { const r = await fetch(url, init); if (loseNext > 0) { loseNext--; await r.arrayBuffer(); throw new TypeError("socket hang up"); } return r; };
  const api = C.makeApi({ baseUrl: `${BASE}/api/internal/video-processing`, getToken, fetchImpl: lossy, retryBaseMs: 50 });
  const owner = await mkUser("owner"); const { W, P } = await mkWorkspace("rt", owner);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rt-")); const vid = path.join(tmp, "v.mp4"), jpg = path.join(tmp, "t.jpg");
  execFileSync(process.env.FFMPEG_PATH, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", vid]);
  execFileSync(process.env.FFMPEG_PATH, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180", "-frames:v", "1", jpg]);
  const id = crypto.randomUUID().replace(/-/g, "").slice(0, 20), storagePath = `workspaces/${W}/projects/${P}/files/${id}/clip.mp4`;
  await bucket.upload(vid, { destination: storagePath, metadata: { contentType: "video/mp4" } });
  const now = new Date().toISOString();
  await db.doc(`files/${id}`).set({ id, workspaceId: W, projectId: P, fileName: "clip.mp4", originalName: "clip.mp4", contentType: "video/mp4", assetType: "video", sizeBytes: fs.statSync(vid).size, storagePath, uploadedBy: { uid: owner.uid }, isLatestVersion: true, durationSeconds: null, createdAt: now, updatedAt: now });
  const claim = await api.claim(id);
  await C.uploadToSignedUrl(claim.thumbUploadUrl, jpg, "image/jpeg");
  loseNext = 1; // the backend COMMITS "ready", then the response is lost; the client retries
  const res = await api.complete(id, claim.claimId, { metadata: { durationSeconds: 2, width: 640, height: 360 }, proxy: { skipped: "small" } });
  const p = (await db.doc(`files/${id}`).get()).data().processing;
  check("REAL: lost response after commit -> retried complete returns already=true; state ready once, same claim", [res.ok, res.already, p.status, p.claimId, p.attempts], [true, true, "ready", claim.claimId, 1]);
  loseNext = 1;
  check("REAL: lost heartbeat response after a settled claim -> retried call reports stale (409), published thumbnail untouched", [await api.heartbeat(id, claim.claimId), (await bucket.file(p.thumbnailPath).exists())[0]], [{ stale: true }, true]);

  for (const d of (await db.collection("processing_claims").where("fileId", "==", id).get()).docs) await d.ref.delete();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(state.failed ? `\n${state.failed} FAILED` : "\nALL PASSED");
  await purge(); process.exit(state.failed ? 1 : 0);
})().catch(async (e) => { console.error(String(e.stack || e.message).slice(0, 900)); await purge().catch(() => undefined); process.exit(1); });
