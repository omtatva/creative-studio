// Controlled test of the production video-processor Cloud Run Job on ONE disposable QA file.
//   node job_test.cjs snapshot <fileId>   -> records the ORIGINAL's SHA-256/size/generation + the file record + every object under files/<id>/ (BEFORE the job runs)
//   node job_test.cjs verify   <fileId>   -> after the job: original unchanged (SHA-256, size, generation, md5), only thumb + proxy added under derived/, record untouched except `processing`,
//                                            status/attempts/timing, proxy + thumbnail downloaded and validated with ffprobe (needs FFPROBE_PATH), no duplicate processing
const { db, bucket, crypto, state, check } = require("./qalib.cjs");
const fs = require("fs"), path = require("path"), os = require("os");
const { execFileSync } = require("child_process");
const SNAP = path.join(__dirname, "job_test_snapshot.json");
const sha = (file) => new Promise((res, rej) => { const h = crypto.createHash("sha256"); file.createReadStream().on("data", (c) => h.update(c)).on("end", () => res(h.digest("hex"))).on("error", rej); });
const listObjects = async (prefix) => (await bucket.getFiles({ prefix }))[0].map((f) => ({ name: f.name, size: Number(f.metadata.size), generation: f.metadata.generation, md5: f.metadata.md5Hash }));
const rec = (d) => { const { processing, ...rest } = d; return JSON.parse(JSON.stringify(rest)); };

(async () => {
  const [mode, fileId] = process.argv.slice(2);
  const ref = db.doc(`files/${fileId}`); const f = (await ref.get()).data();
  if (!f) { console.log("no such file"); process.exit(1); }
  const orig = bucket.file(f.storagePath); const [meta] = await orig.getMetadata(); const prefix = f.storagePath.replace(/[^/]+$/, "");
  if (mode === "snapshot") {
    const snap = { fileId, storagePath: f.storagePath, sha256: await sha(orig), size: Number(meta.size), generation: meta.generation, md5: meta.md5Hash, record: rec(f), processing: f.processing ?? null, objects: await listObjects(prefix), at: new Date().toISOString() };
    fs.writeFileSync(SNAP, JSON.stringify(snap, null, 1));
    console.log(JSON.stringify({ fileId, storagePath: f.storagePath, sha256: snap.sha256, size: snap.size, generation: snap.generation, processing: snap.processing, objectsBefore: snap.objects.map((o) => o.name.replace(prefix, "")) }, null, 1));
    process.exit(0);
  }
  const before = JSON.parse(fs.readFileSync(SNAP, "utf8"));
  const p = f.processing || {};
  const after = await listObjects(prefix);
  console.log(`processing: status=${p.status} attempts=${p.attempts} error=${p.error} duration=${p.startedAt && p.finishedAt ? ((p.finishedAt - p.startedAt) / 1000).toFixed(1) + " s" : "n/a"} proxyBytes=${p.proxyBytes} proxySkipped=${p.proxySkipped}`);
  check("job reached status READY, exactly ONE attempt (no duplicate processing), no error, lease released", [p.status, p.attempts, p.error ?? null, p.leaseUntil ?? null], ["ready", 1, null, null]);
  check("ORIGINAL object untouched: SHA-256, size, generation and md5 identical to the BEFORE snapshot", [await sha(orig), Number(meta.size), meta.generation, meta.md5Hash], [before.sha256, before.size, before.generation, before.md5]);
  const newObjs = after.filter((o) => !before.objects.some((b) => b.name === o.name)).map((o) => o.name.replace(prefix, "")).sort();
  // a proxy is skipped BY DESIGN when the source already plays smoothly (<= 720p and under the skip bitrate): then only the thumbnail is added
  const skipped = !!p.proxySkipped;
  const wantNew = skipped ? [`derived/${p.claimId}/thumb.jpg`] : [`derived/${p.claimId}/proxy-720p.mp4`, `derived/${p.claimId}/thumb.jpg`];
  check(`ONLY ${skipped ? "a thumbnail (proxy skipped by design)" : "a thumbnail and a proxy"} added, under derived/ (nothing else created, nothing removed)`, [newObjs, before.objects.every((b) => after.some((a) => a.name === b.name && a.generation === b.generation))], [wantNew, true]);
  check("the file RECORD is unchanged except for `processing` (name, size, path, versions, review status, ...)", JSON.stringify(rec(f)), JSON.stringify(before.record));
  check("recorded derivative paths point inside derived/ of this file, never at the original", [p.thumbnailPath === `${prefix}derived/${p.claimId}/thumb.jpg`, skipped ? (p.proxyPath ?? null) === null : p.proxyPath === `${prefix}derived/${p.claimId}/proxy-720p.mp4`, p.proxyPath !== f.storagePath], [true, true, true]);
  check("no server-side claim record left for this file (complete removed it)", (await db.collection("processing_claims").where("fileId", "==", fileId).get()).size, 0);
  const ff = process.env.FFPROBE_PATH; const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jobtest-"));
  if (ff && p.proxyPath) {
    const pl = path.join(tmp, "proxy.mp4"), tl = path.join(tmp, "thumb.jpg"); await bucket.file(p.proxyPath).download({ destination: pl }); await bucket.file(p.thumbnailPath).download({ destination: tl });
    const probe = (x) => JSON.parse(execFileSync(ff, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", x]).toString());
    const pp = probe(pl), v = pp.streams.find((s) => s.codec_type === "video"), a = pp.streams.find((s) => s.codec_type === "audio"), tp = probe(tl).streams[0];
    const origDur = p.metadata?.durationSeconds ?? null;
    console.log(`proxy: ${v.codec_name} ${v.width}x${v.height} ${v.avg_frame_rate} fps, audio=${a ? a.codec_name : "none"}, ${Number(pp.format.duration).toFixed(2)} s, ${(fs.statSync(pl).size / 1024).toFixed(0)} KB | thumbnail: ${tp.codec_name} ${tp.width}x${tp.height}, ${(fs.statSync(tl).size / 1024).toFixed(0)} KB | metadata: ${JSON.stringify(p.metadata)}`);
    check("PROXY is a valid, playable H.264 file, <=720p, with the same duration as the original (markers stay aligned: |delta| < 0.25 s)", [v.codec_name, v.height <= 720, origDur === null || Math.abs(Number(pp.format.duration) - origDur) < 0.25], ["h264", true, true]);
    check("THUMBNAIL is a valid JPEG image", [tp.codec_name, tp.width > 0 && tp.height > 0], ["mjpeg", true]);
  } else if (ff && skipped && p.thumbnailPath) {
    const tl = path.join(tmp, "thumb.jpg"); await bucket.file(p.thumbnailPath).download({ destination: tl });
    const probe = (x) => JSON.parse(execFileSync(ff, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", x]).toString());
    const tp = probe(tl).streams[0];
    console.log(`thumbnail: ${tp.codec_name} ${tp.width}x${tp.height}, ${(fs.statSync(tl).size / 1024).toFixed(0)} KB | metadata: ${JSON.stringify(p.metadata)}`);
    check("THUMBNAIL is a valid JPEG image", [tp.codec_name, tp.width > 0 && tp.height > 0], ["mjpeg", true]);
    if (Number(meta.size) <= 200 * 1024 * 1024) { // small originals only: confirm the skip decision independently from the original itself
      const ol = path.join(tmp, "orig"); await orig.download({ destination: ol });
      const op = probe(ol), ov = op.streams.find((s) => s.codec_type === "video"), kbps = Number(op.format.bit_rate) / 1000;
      console.log(`original: ${ov.codec_name} ${ov.width}x${ov.height}, ${kbps.toFixed(0)} kbps, ${Number(op.format.duration).toFixed(2)} s`);
      check("proxy skip was CORRECT: original is <= 720p and under 3500 kbps, and recorded metadata matches it", [ov.height <= 720, kbps < 3500, p.metadata?.width === ov.width && p.metadata?.height === ov.height], [true, true, true]);
    }
  } else console.log("(set FFPROBE_PATH to also validate the proxy and thumbnail)");
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(state.failed ? `\n${state.failed} FAILED` : "\nALL PASSED"); process.exit(state.failed ? 1 : 0);
})().catch((e) => { console.error(String(e.stack || e.message).slice(0, 500)); process.exit(1); });
