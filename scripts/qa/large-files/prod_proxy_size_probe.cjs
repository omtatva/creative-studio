// Probe: at what size does a PROXIED (ticket) download through QA_BASE get cut off?  Disposable files of several sizes; reports bytes received vs expected. Cleans up.
const { db, bucket, BASE, MB, tok, post, mkUser, mkWorkspace, purge, crypto } = require("./qalib.cjs");
const SIZES = (process.env.SIZES_MB || "16,28,36,50,80").split(",").map(Number);
(async () => {
  const owner = await mkUser("owner"); const { W, P } = await mkWorkspace("psize", owner); const T = await tok(owner.uid);
  for (const mb of SIZES) {
    const buf = crypto.randomBytes(mb * MB); const id = crypto.randomUUID().replace(/-/g, "").slice(0, 20); const name = `p${mb}.mp4`;
    const storagePath = `workspaces/${W}/projects/${P}/files/${id}/${name}`; await bucket.file(storagePath).save(buf, { contentType: "video/mp4" });
    const t = new Date().toISOString();
    await db.doc(`files/${id}`).set({ id, workspaceId: W, projectId: P, fileName: name, originalName: name, contentType: "video/mp4", assetType: "video", sizeBytes: buf.length, url: "", thumbnailUrl: null, storagePath, uploadedBy: { uid: owner.uid, displayName: "QA", email: owner.email, photoURL: null }, reviewStatus: "none", statusId: "x", stageId: null, assetGroupId: id, versionNumber: 1, previousVersionId: null, isLatestVersion: true, durationSeconds: 3, shareSettings: null, createdAt: t, updatedAt: t });
    const r = await post(T, "/api/files/download", { kind: "file", workspaceId: W, fileId: id });
    let got = 0, err = null, t0 = Date.now(), cl = null;
    try { const res = await fetch(`${BASE}/api/files/download?t=${r.body.ticket}`); cl = res.headers.get("content-length"); for await (const c of res.body) got += c.length; } catch (e) { err = String(e.message).slice(0, 60); }
    console.log(`${String(mb).padStart(3)} MB: got ${(got / MB).toFixed(1)} MB of ${mb} | content-length=${cl} | ${err ? "CUT OFF (" + err + ")" : got === buf.length ? "complete" : "short"} | ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    await bucket.file(storagePath).delete({ ignoreNotFound: true });
  }
  await purge(); process.exit(0);
})().catch(async (e) => { console.error(String(e.stack || e.message).slice(0, 300)); await purge().catch(() => undefined); process.exit(1); });
