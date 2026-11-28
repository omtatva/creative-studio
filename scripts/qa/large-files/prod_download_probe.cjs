// Probe: what does the download endpoint (QA_BASE) return for a disposable 3 MB file — a direct signed URL or a ticket (= signing failed -> proxy fallback)?  Cleans up after itself.
const { db, bucket, BASE, MB, state, tok, post, mkUser, mkWorkspace, sha256Buf, purge, crypto } = require("./qalib.cjs");
(async () => {
  const owner = await mkUser("owner"); const { W, P } = await mkWorkspace("probe", owner); const T = await tok(owner.uid);
  const buf = crypto.randomBytes(3 * MB); const id = crypto.randomUUID().replace(/-/g, "").slice(0, 20); const name = "probe.mp4";
  const storagePath = `workspaces/${W}/projects/${P}/files/${id}/${name}`; await bucket.file(storagePath).save(buf, { contentType: "video/mp4" });
  const t = new Date().toISOString();
  await db.doc(`files/${id}`).set({ id, workspaceId: W, projectId: P, fileName: name, originalName: name, contentType: "video/mp4", assetType: "video", sizeBytes: buf.length, url: "", thumbnailUrl: null, storagePath, uploadedBy: { uid: owner.uid, displayName: "QA", email: owner.email, photoURL: null }, reviewStatus: "none", statusId: "x", stageId: null, assetGroupId: id, versionNumber: 1, previousVersionId: null, isLatestVersion: true, durationSeconds: 3, shareSettings: null, createdAt: t, updatedAt: t });
  const r = await post(T, "/api/files/download", { kind: "file", workspaceId: W, fileId: id, requestId: "probe-request-1" });
  console.log("base:", BASE, "| status:", r.status, "| keys:", Object.keys(r.body).join(","), "| direct:", r.body.direct ?? false, "| has url:", !!r.body.url, "| has ticket:", !!r.body.ticket, "| downloadId:", !!r.body.downloadId);
  if (r.body.url) { const res = await fetch(r.body.url); const got = Buffer.from(await res.arrayBuffer()); console.log("direct fetch:", res.status, got.length === buf.length, sha256Buf(got) === sha256Buf(buf), new URL(r.body.url).host); }
  await purge(); process.exit(0);
})().catch(async (e) => { console.error(String(e.stack || e.message).slice(0, 400)); await purge().catch(() => undefined); process.exit(1); });
