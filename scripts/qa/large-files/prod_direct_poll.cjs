// Polls POST /api/files/download on QA_BASE for ONE disposable file until it returns a direct signed URL (or the time runs out); on success verifies size + SHA-256 of the direct download,
// then (SIZES_MB) downloads larger disposable files DIRECTLY to see whether they complete past 32 MiB. Cleans up.   env: POLL_SECONDS (default 300), SIZES_MB (default "50")
const { db, bucket, BASE, MB, tok, post, mkUser, mkWorkspace, sha256Buf, purge, crypto } = require("./qalib.cjs");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const owner = await mkUser("owner"); const { W, P } = await mkWorkspace("poll", owner); const T = await tok(owner.uid);
  const seed = async (mb, extra = 0) => { const buf = crypto.randomBytes(mb * MB + extra); const id = crypto.randomUUID().replace(/-/g, "").slice(0, 20); const name = `d${mb}.mp4`; const storagePath = `workspaces/${W}/projects/${P}/files/${id}/${name}`; await bucket.file(storagePath).save(buf, { contentType: "video/mp4" }); const t = new Date().toISOString();
    await db.doc(`files/${id}`).set({ id, workspaceId: W, projectId: P, fileName: name, originalName: name, contentType: "video/mp4", assetType: "video", sizeBytes: buf.length, url: "", thumbnailUrl: null, storagePath, uploadedBy: { uid: owner.uid, displayName: "QA", email: owner.email, photoURL: null }, reviewStatus: "none", statusId: "x", stageId: null, assetGroupId: id, versionNumber: 1, previousVersionId: null, isLatestVersion: true, durationSeconds: 3, shareSettings: null, createdAt: t, updatedAt: t });
    return { id, buf, sha: sha256Buf(buf) }; };
  const small = await seed(3, 777);
  const deadline = Date.now() + Number(process.env.POLL_SECONDS || 300) * 1000; let direct = false, n = 0;
  while (Date.now() < deadline) {
    n++; const r = await post(T, "/api/files/download", { kind: "file", workspaceId: W, fileId: small.id, requestId: `poll-${n}-${Date.now()}` });
    console.log(`${new Date().toISOString().slice(11, 19)} attempt ${n}: status ${r.status} direct=${r.body.direct === true} ${r.body.url ? "(url)" : r.body.ticket ? "(ticket = signing failed -> proxy fallback)" : ""}`);
    if (r.body.direct && r.body.url) {
      direct = true; const u = new URL(r.body.url);
      const res = await fetch(r.body.url); const got = Buffer.from(await res.arrayBuffer());
      console.log(`DIRECT: host=${u.host} V4=${u.searchParams.get("X-Goog-Algorithm")} ttl=${u.searchParams.get("X-Goog-Expires")}s signer=${decodeURIComponent(u.searchParams.get("X-Goog-Credential") || "").split("/")[0]}`);
      console.log(`DIRECT download: status ${res.status} | bytes ${got.length} (expected ${small.buf.length}) match=${got.length === small.buf.length} | SHA-256 match=${sha256Buf(got) === small.sha}`);
      break;
    }
    await sleep(30000);
  }
  if (direct) for (const mb of (process.env.SIZES_MB || "50").split(",").map(Number)) {
    const f = await seed(mb, 12345); const r = await post(T, "/api/files/download", { kind: "file", workspaceId: W, fileId: f.id, requestId: `big-${mb}-${Date.now()}` });
    let got = 0, err = null; const h = crypto.createHash("sha256"); const t0 = Date.now();
    try { const res = await fetch(r.body.url); for await (const c of res.body) { got += c.length; h.update(c); } } catch (e) { err = String(e.message).slice(0, 60); }
    console.log(`${mb} MB (+12345 B) DIRECT: got ${got} of ${f.buf.length} bytes | ${err ? "CUT OFF " + err : got === f.buf.length ? "complete" : "short"} | SHA-256 match=${h.digest("hex") === f.sha} | ${((Date.now() - t0) / 1000).toFixed(1)} s | direct=${r.body.direct === true}`);
    await bucket.file(`workspaces/${W}/projects/${P}/files/${f.id}/d${mb}.mp4`).delete({ ignoreNotFound: true });
  }
  console.log(direct ? "RESULT: direct downloads WORK in production" : "RESULT: still no direct URL after polling");
  await purge(); process.exit(direct ? 0 : 3);
})().catch(async (e) => { console.error(String(e.stack || e.message).slice(0, 400)); await purge().catch(() => undefined); process.exit(1); });
