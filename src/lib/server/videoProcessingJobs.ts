import "server-only";
import { randomBytes } from "crypto";
import { adminDb, adminStorage } from "@/lib/server/firebaseAdmin";

/**
 * The video-processing STATE MACHINE, run by the backend on behalf of the Cloud Run Job (which has no Firestore, no Storage and no signing permission).
 * The job calls /api/internal/video-processing/{claim,heartbeat,complete,fail,reconcile} with a Google-signed ID token; everything it may touch is
 * derived HERE from the file record — the request only names the file and echoes the opaque claimId this module issued.
 *
 * Every claim writes to ITS OWN folder: files/{id}/derived/{claimId}/{thumb.jpg,proxy-720p.mp4}. So a superseded worker can never overwrite what
 * another claim published; its outputs are simply discarded.
 *
 *   claim      transaction: queued/failed/stale-lease -> processing (attempts+1, new claimId, lease). Returns a READ-only signed URL for the original and
 *              WRITE-only signed URLs pinned to this claim's two output names (valid 3 h, longer than the job's 2 h task timeout). A superseded claim's
 *              outputs are deleted. ready / unsupported / live lease / too many attempts -> skip.
 *   heartbeat  extends the lease of the CURRENT claim only.
 *   complete   ownership first, then verifies the outputs really exist in GCS, then (transaction) processing -> ready for the CURRENT claim only.
 *   fail       (transaction) processing -> failed | unsupported (fixed server-side messages); the claim's outputs are removed.
 *   reconcile  claims older than the signed-URL lifetime can no longer write anything: anything they produced that is not the file's published
 *              output is deleted, and a claim whose worker died mid-run is marked failed. Runs on every claim, from the backend's own
 *              enqueue/retry paths (throttled, see maybeReconcile) and via the reconcile action. Claim records have NO TTL on purpose.
 * File deleted mid-run -> 410 + outputs deleted (the claim record is KEPT so later stray uploads are reconciled too).
 * Stale (superseded) claim -> 409, its outputs deleted, nothing else changed. A claim that already ended (published/failed) -> 409, nothing touched.
 * Repeating the same complete/fail -> idempotent 200.
 */
export const JOB_LIMITS = {
  maxAttempts: 3,
  leaseMs: 15 * 60 * 1000,
  /** signed URLs must outlive the job's task timeout (2 h) and no more: after this, a claim can no longer write anything */
  signedUrlTtlMs: 3 * 60 * 60 * 1000,
  /** a claim older than this (URL lifetime + margin) is final: whatever it wrote and isn't published is an orphan */
  reconcileAfterMs: 3 * 60 * 60 * 1000 + 20 * 60 * 1000,
  reconcileBatch: 25,
};
export const FILE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const CLAIM_ID_RE = /^[a-f0-9]{32}$/;

export const PROXY_SKIP_REASONS: Record<string, string> = {
  too_long: "Source is longer than 4 h; played from the original.",
  small: "Source is already small enough to play smoothly.",
  duration_mismatch: "The generated proxy didn't match the original's duration, so the original is used for playback.",
};
export const FAIL_CODES: Record<string, { status: "failed" | "unsupported"; message: string }> = {
  corrupt: { status: "unsupported", message: "This video is corrupted or in a format that can't be processed." },
  no_video: { status: "unsupported", message: "No playable video stream was found in this file." },
  timeout: { status: "failed", message: "Processing timed out." },
  error: { status: "failed", message: "Processing failed." },
};

type FileDoc = FirebaseFirestore.DocumentData;
type Outputs = { thumbPath: string; proxyPath: string };
export type JobResult = { status: number; body: Record<string, unknown> };

/** The file's own folder, from the record. The original must sit directly in it, inside the record's own workspace/project. */
export function fileFolder(fileId: string, file: FileDoc): string | null {
  if (typeof file.storagePath !== "string" || typeof file.workspaceId !== "string" || typeof file.projectId !== "string") return null;
  const base = `workspaces/${file.workspaceId}/projects/${file.projectId}/files/${fileId}/`;
  const rest = file.storagePath.startsWith(base) ? file.storagePath.slice(base.length) : "";
  return rest && !rest.includes("/") ? base : null;
}
/** The ONLY two objects a claim may write. */
export const claimOutputs = (base: string, claimId: string): Outputs => ({ thumbPath: `${base}derived/${claimId}/thumb.jpg`, proxyPath: `${base}derived/${claimId}/proxy-720p.mp4` });

const fileRef = (fileId: string) => adminDb().collection("files").doc(fileId);
const claimRef = (claimId: string) => adminDb().collection("processing_claims").doc(claimId);

async function deleteOutputs(o: Outputs | null) {
  if (!o) return;
  await Promise.all([o.thumbPath, o.proxyPath].map((p) => adminStorage().file(p).delete({ ignoreNotFound: true }).catch(() => undefined)));
}

/**
 * Uses the paths stored AT CLAIM TIME (the request supplies only ids; a claim of another file is never touched).
 *  removeOutputs: delete this claim's two outputs.  forget: delete the claim record — only when the claim can no longer write
 *  (it ended itself via complete/fail); otherwise the record is KEPT so reconcile() catches any later stray upload.
 */
async function cleanupClaim(fileId: string, claimId: string, opts: { removeOutputs: boolean; forget: boolean }) {
  const snap = await claimRef(claimId).get();
  const c = snap.data();
  if (!snap.exists || !c || c.fileId !== fileId) return;
  if (opts.removeOutputs) await deleteOutputs({ thumbPath: c.thumbPath, proxyPath: c.proxyPath });
  if (opts.forget) await claimRef(claimId).delete().catch(() => undefined);
}

export async function claimForProcessing(fileId: string): Promise<JobResult> {
  const ref = fileRef(fileId);
  const claimId = randomBytes(16).toString("hex");
  const out = await adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const file = snap.data();
    if (!snap.exists || !file) return { skip: "missing" } as const;
    if (file.assetType !== "video") return { skip: "not a video" } as const;
    const base = fileFolder(fileId, file);
    if (!base) return { skip: "unexpected storage layout" } as const;
    const p = file.processing ?? null;
    const now = Date.now();
    if (p?.status === "ready" && (p.thumbnailPath || p.proxyPath || p.proxySkipped)) return { skip: "already ready" } as const;
    if (p?.status === "unsupported") return { skip: "unsupported" } as const;
    if (p?.status === "processing" && (p.leaseUntil ?? 0) > now) return { skip: "another worker holds a live lease" } as const;
    const attempts = (p?.attempts ?? 0) + 1;
    if (attempts > JOB_LIMITS.maxAttempts) {
      tx.update(ref, { processing: { ...(p ?? {}), status: "failed", attempts: p?.attempts ?? 0, error: "Processing failed too many times.", leaseUntil: null, claimId: null, updatedAt: now } });
      return { skip: "too many attempts" } as const;
    }
    const outputs = claimOutputs(base, claimId);
    tx.update(ref, { processing: { status: "processing", attempts, claimId, leaseUntil: now + JOB_LIMITS.leaseMs, startedAt: now, finishedAt: null, updatedAt: now, error: null } });
    // server-only record of exactly what this claim may produce (survives the file record, so outputs can always be found and cleaned).
    // Deliberately NO TTL field: a record may only disappear through complete / fail / reconcile, never before its outputs were dealt with.
    tx.set(claimRef(claimId), { fileId, base, ...outputs, createdAt: now });
    // outputs an EARLIER claim published for this file are replaced by this claim's (playback uses the original until this one is ready)
    const previousPublished = [p?.thumbnailPath, p?.proxyPath].filter((x): x is string => typeof x === "string" && x.startsWith(`${base}derived/`));
    return { storagePath: file.storagePath as string, outputs, attempts, previousPublished, previousClaimId: typeof p?.claimId === "string" ? (p.claimId as string) : null };
  });
  // housekeeping never blocks or fails a claim
  await reconcileStaleClaims().catch((err) => console.error("[video-processing] reconcile failed:", err instanceof Error ? err.message : err));
  if ("skip" in out) return { status: 200, body: { skip: out.skip } };
  // the claim this one superseded (a crashed/expired worker) can never publish: drop its outputs now (record kept until reconcile)
  if (out.previousClaimId) await cleanupClaim(fileId, out.previousClaimId, { removeOutputs: true, forget: false });
  await Promise.all(out.previousPublished.map((p) => adminStorage().file(p).delete({ ignoreNotFound: true }).catch(() => undefined)));
  try {
    const expires = Date.now() + JOB_LIMITS.signedUrlTtlMs;
    const bucket = adminStorage();
    const [[sourceUrl], [thumbUploadUrl], [proxyUploadUrl]] = await Promise.all([
      bucket.file(out.storagePath).getSignedUrl({ version: "v4", action: "read", expires }),
      bucket.file(out.outputs.thumbPath).getSignedUrl({ version: "v4", action: "write", expires, contentType: "image/jpeg" }),
      bucket.file(out.outputs.proxyPath).getSignedUrl({ version: "v4", action: "write", expires, contentType: "video/mp4" }),
    ]);
    return { status: 200, body: { claimId, attempts: out.attempts, sourceUrl, thumbUploadUrl, proxyUploadUrl } };
  } catch (err) {
    // could not hand out URLs: release the claim as a (retryable) failure instead of holding a lease nobody can use
    await fileRef(fileId).update({ processing: { status: "failed", attempts: out.attempts, claimId, error: "Processing couldn't start.", leaseUntil: null, startedAt: null, finishedAt: Date.now(), updatedAt: Date.now() } }).catch(() => undefined);
    await cleanupClaim(fileId, claimId, { removeOutputs: false, forget: true });
    console.error("[video-processing] signing failed:", err instanceof Error ? err.message : err);
    return { status: 503, body: { error: "Couldn't start processing." } };
  }
}

/** Common guard for the claim-bound calls (re-checked INSIDE the transaction). */
async function withCurrentClaim(
  fileId: string,
  claimId: string,
  onCurrent: (tx: FirebaseFirestore.Transaction, file: FileDoc, p: FileDoc) => void,
  isAlreadyDone: (p: FileDoc) => boolean,
): Promise<"ok" | "gone" | "stale" | "already" | "settled"> {
  const ref = fileRef(fileId);
  return adminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const file = snap.data();
    if (!snap.exists || !file || !fileFolder(fileId, file)) return "gone";
    const p = file.processing ?? {};
    if (p.claimId === claimId && isAlreadyDone(p)) return "already";
    // this claim already ended (published or failed): refuse, and NEVER touch its outputs (they may be the published ones)
    if (p.claimId === claimId && p.status !== "processing") return "settled";
    if (p.claimId !== claimId || p.status !== "processing") return "stale";
    onCurrent(tx, file, p);
    return "ok";
  });
}

const gone = async (fileId: string, claimId: string): Promise<JobResult> => {
  await cleanupClaim(fileId, claimId, { removeOutputs: true, forget: false });
  return { status: 410, body: { gone: true } };
};
const settled: JobResult = { status: 409, body: { stale: true } };
const stale = async (fileId: string, claimId: string): Promise<JobResult> => {
  await cleanupClaim(fileId, claimId, { removeOutputs: true, forget: false }); // its own outputs only; never the published claim's
  return { status: 409, body: { stale: true } };
};

export async function heartbeat(fileId: string, claimId: string): Promise<JobResult> {
  const r = await withCurrentClaim(fileId, claimId, (tx) => { tx.update(fileRef(fileId), { "processing.leaseUntil": Date.now() + JOB_LIMITS.leaseMs, "processing.updatedAt": Date.now() }); }, () => false);
  if (r === "gone") return gone(fileId, claimId);
  if (r === "settled") return settled;
  if (r === "stale") return stale(fileId, claimId);
  return { status: 200, body: { ok: true } };
}

const num = (v: unknown, min: number, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null);
const word = (v: unknown, re: RegExp, max: number) => (typeof v === "string" && v.length <= max && re.test(v) ? v : null);

/** Only well-formed, bounded values are accepted; anything else is stored as null. Never trusted for authorization. */
export function sanitizeMetadata(m: unknown) {
  const o = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
  return {
    durationSeconds: num(o.durationSeconds, 0.001, 1_000_000),
    width: num(o.width, 1, 16384) !== null ? Math.round(o.width as number) : null,
    height: num(o.height, 1, 16384) !== null ? Math.round(o.height as number) : null,
    frameRate: num(o.frameRate, 0.001, 1000),
    videoCodec: word(o.videoCodec, /^[a-z0-9_.-]+$/i, 32),
    audioCodec: word(o.audioCodec, /^[a-z0-9_.-]+$/i, 32),
    container: word(o.container, /^[a-z0-9_,.-]+$/i, 64),
    bitRate: num(o.bitRate, 0, 1e11),
  };
}

export async function completeProcessing(fileId: string, claimId: string, body: Record<string, unknown>): Promise<JobResult> {
  const proxy = (body.proxy && typeof body.proxy === "object" ? body.proxy : {}) as { generated?: unknown; skipped?: unknown };
  const generated = proxy.generated === true;
  const skipped = typeof proxy.skipped === "string" && PROXY_SKIP_REASONS[proxy.skipped] ? proxy.skipped : null;
  if (generated === !!skipped) return { status: 400, body: { error: "proxy must be either generated or skipped with a known reason" } };
  const metadata = sanitizeMetadata(body.metadata);
  if (metadata.durationSeconds === null) return { status: 400, body: { error: "invalid metadata" } };

  const pre = await fileRef(fileId).get();
  const base = pre.exists ? fileFolder(fileId, pre.data()!) : null;
  if (!base) return gone(fileId, claimId);
  // ownership first: a request that does not hold THIS file's current claim learns nothing and changes nothing (re-checked in the transaction)
  const pre0 = pre.data()?.processing ?? {};
  if (pre0.claimId !== claimId) return stale(fileId, claimId);
  if (pre0.status === "ready") return { status: 200, body: { ok: true, already: true } };
  const outputs = claimOutputs(base, claimId);
  // the outputs must REALLY exist (the job's word is not enough); the proxy size comes from GCS, not from the request
  const bucket = adminStorage();
  const [[thumbMeta], proxyMeta] = await Promise.all([
    bucket.file(outputs.thumbPath).getMetadata().catch(() => [null] as const),
    generated ? bucket.file(outputs.proxyPath).getMetadata().then(([m]) => m).catch(() => null) : Promise.resolve(null),
  ]);
  if (!thumbMeta || Number(thumbMeta.size) <= 0 || (generated && (!proxyMeta || Number(proxyMeta.size) <= 0))) return { status: 400, body: { error: "derivatives missing" } };
  if (!generated) await bucket.file(outputs.proxyPath).delete({ ignoreNotFound: true }).catch(() => undefined);

  const r = await withCurrentClaim(fileId, claimId, (tx, file, p) => {
    const now = Date.now();
    const update: Record<string, unknown> = {
      processing: {
        status: "ready", attempts: p.attempts ?? 1, claimId, leaseUntil: null, startedAt: p.startedAt ?? null, finishedAt: now, updatedAt: now, error: null,
        metadata, thumbnailPath: outputs.thumbPath,
        proxyPath: generated ? outputs.proxyPath : null, proxyContentType: generated ? "video/mp4" : null, proxyBytes: generated ? Number(proxyMeta!.size) : null,
        proxySkipped: skipped ? PROXY_SKIP_REASONS[skipped] : null,
      },
    };
    if (file.durationSeconds == null) update.durationSeconds = metadata.durationSeconds;
    tx.update(fileRef(fileId), update);
  }, (p) => p.status === "ready");
  if (r === "gone") return gone(fileId, claimId);
  if (r === "settled") return settled;
  if (r === "stale") return stale(fileId, claimId);
  await cleanupClaim(fileId, claimId, { removeOutputs: false, forget: true }); // published: the record now references these outputs
  return { status: 200, body: { ok: true, already: r === "already" } };
}

export async function failProcessing(fileId: string, claimId: string, code: unknown): Promise<JobResult> {
  const f = typeof code === "string" ? FAIL_CODES[code] : undefined;
  if (!f) return { status: 400, body: { error: "unknown failure code" } };
  const r = await withCurrentClaim(fileId, claimId, (tx, _file, p) => {
    const now = Date.now();
    tx.update(fileRef(fileId), { processing: { status: f.status, attempts: p.attempts ?? 1, claimId, error: f.message, leaseUntil: null, startedAt: null, finishedAt: now, updatedAt: now } });
  }, (p) => p.status === f.status);
  if (r === "gone") return gone(fileId, claimId);
  if (r === "settled") return settled;
  if (r === "stale") return stale(fileId, claimId);
  await cleanupClaim(fileId, claimId, { removeOutputs: true, forget: true }); // a failed/unsupported file keeps no partial outputs
  return { status: 200, body: { ok: true, status: f.status, already: r === "already" } };
}

/**
 * Reconciliation (the crash-after-upload safety net). A claim older than reconcileAfterMs can no longer write (its URLs expired), so:
 *   file gone / claim superseded / claim failed       -> delete its outputs, forget it
 *   claim published (file ready with THIS claim)      -> keep outputs, forget it
 *   claim still "processing" (worker died mid-run)    -> mark the file failed (retryable), delete outputs, forget it
 */
let lastSweep = 0;
/** Fire-and-forget sweep from the backend's own processing paths (upload finalize / retry), at most every 10 minutes per instance. Never throws. */
export function maybeReconcile(now = Date.now()) {
  if (now - lastSweep < 10 * 60 * 1000) return;
  lastSweep = now;
  void reconcileStaleClaims(now).catch((err) => console.error("[video-processing] reconcile failed:", err instanceof Error ? err.message : err));
}

export async function reconcileStaleClaims(now = Date.now(), limit = JOB_LIMITS.reconcileBatch): Promise<{ examined: number; deletedOutputs: number; markedFailed: number }> {
  const snap = await adminDb().collection("processing_claims").where("createdAt", "<", now - JOB_LIMITS.reconcileAfterMs).limit(limit).get();
  let deletedOutputs = 0, markedFailed = 0;
  for (const d of snap.docs) {
    const c = d.data() as { fileId: string; base: string; thumbPath: string; proxyPath: string };
    const claimId = d.id;
    const fs = await fileRef(c.fileId).get();
    const file = fs.data();
    const current = fs.exists && file && fileFolder(c.fileId, file) === c.base ? (file.processing ?? {}) : null;
    if (current && current.claimId === claimId && current.status === "ready") {
      await d.ref.delete().catch(() => undefined);
      continue;
    }
    if (current && current.claimId === claimId && current.status === "processing") {
      const changed = await adminDb().runTransaction(async (tx) => {
        const s2 = await tx.get(fileRef(c.fileId));
        const p2 = s2.data()?.processing ?? {};
        if (p2.claimId !== claimId || p2.status !== "processing") return false;
        tx.update(fileRef(c.fileId), { processing: { ...p2, status: "failed", error: "Processing stopped unexpectedly.", leaseUntil: null, finishedAt: now, updatedAt: now } });
        return true;
      });
      if (changed) markedFailed++;
    }
    await deleteOutputs({ thumbPath: c.thumbPath, proxyPath: c.proxyPath });
    deletedOutputs++;
    await d.ref.delete().catch(() => undefined);
  }
  return { examined: snap.size, deletedOutputs, markedFailed };
}
