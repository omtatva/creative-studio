// Reproduction: a file deleted WHILE its video processing is in flight — does the worker leave derivative objects behind (orphans no record or quota tracks)?
// Disposable workspace; dev server must run with a processor (VIDEO_PROCESSOR_LOCAL_CMD).   env: FFMPEG_PATH
const { db, bucket, MB, state, check, tok, post, mkUser, mkWorkspace, purge } = require("./qalib.cjs");
const { pathToFileURL } = require("url");
const { execFileSync } = require("child_process");
const fs = require("fs"), os = require("os"), path = require("path");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const E = await import(pathToFileURL(path.resolve(__dirname, "../../../src/lib/uploads/multipartEngine.ts")).href);
  const owner = await mkUser("owner"); const { W, P } = await mkWorkspace("race", owner); const T = await tok(owner.uid);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "race-")); const vid = path.join(tmp, "v.mp4");
  execFileSync(process.env.FFMPEG_PATH, ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30", "-t", "40", "-c:v", "libx264", "-b:v", "8M", "-pix_fmt", "yuv420p", vid]);
  const buf = fs.readFileSync(vid); const blob = new Blob([buf], { type: "video/mp4" }); blob.name = "race.mp4"; blob.lastModified = Date.now();
  const api = { init: async () => (await post(T, "/api/uploads/init", { workspaceId: W, projectId: P, fileName: "race.mp4", contentType: "video/mp4", sizeBytes: blob.size, lastModified: blob.lastModified, partSizeBytes: 8 * MB })).body, getUrls: async (s, n) => (await post(T, "/api/uploads/parts", { sessionId: s, partNumbers: n })).body.urls, status: async (s) => (await post(T, "/api/uploads/status", { sessionId: s })).body, complete: async (s) => (await post(T, "/api/uploads/complete", { sessionId: s })).body, abort: async () => {}, putPart: async (url, body, op, sig) => { const r = await fetch(url, { method: "PUT", body, signal: sig }); await r.text(); op(body.size); } };
  const up = await new E.MultipartUpload(blob, api, { concurrency: 4 }).start();
  const prefix = `workspaces/${W}/projects/${P}/files/${up.fileId}/`;
  for (let i = 0; i < 240; i++) { const [objs] = await bucket.getFiles({ prefix: prefix + "derived/" }); if (objs.some((o) => o.name.endsWith("/thumb.jpg"))) break; await sleep(500); } // delete AFTER the thumbnail exists, while the proxy is being built
  console.log("processing status at delete time:", (await db.doc(`files/${up.fileId}`).get()).data()?.processing?.status);
  const del = await post(T, "/api/files/delete", { workspaceId: W, fileId: up.fileId });
  const rightAfter = (await bucket.getFiles({ prefix }))[0].map((f) => f.name.replace(prefix, ""));
  await sleep(90_000); // let the in-flight worker finish
  const later = (await bucket.getFiles({ prefix }))[0].map((f) => f.name.replace(prefix, ""));
  console.log(`delete -> ${del.status}; objects right after delete: ${JSON.stringify(rightAfter)}; 90 s later: ${JSON.stringify(later)}; record exists: ${(await db.doc(`files/${up.fileId}`).get()).exists}`);
  check("no derivative objects are left behind when a file is deleted during processing", later, []);
  await bucket.deleteFiles({ prefix }).catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true }); await purge(); process.exit(state.failed ? 1 : 0);
})().catch(async (e) => { console.error(String(e.stack || e.message).slice(0, 500)); await purge().catch(() => undefined); process.exit(1); });
