import { createHash } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import type {
  SubtitleSaveTo, SubtitleCounts, SubtitleEpisode, SubtitleEpisodeStatus, SubtitleGrade, SubtitleJob, SubtitleMode, SubtitleOutput, SubtitlePreview, SubtitleShow, SubtitleShowSettings, SubtitleStyle,
  SubtitleUpscaleSettings,
} from "../../types/subtitle.types";

/**
 * Subtitle jobs: one job = a show (Drive folder + tracker sheet) and a range of episodes; one episode document per episode, handed to workers one at a time.
 * Everything here takes the Firestore instance as a parameter so it can be exercised against a real database without the Next.js server.
 *
 * Rules that matter:
 *  - A worker only ever names a job and an episode it was given. Paths, ids and text it reports back are validated and length-limited here; nothing it
 *    sends is trusted as a path or URL.
 *  - An episode is claimed in a transaction, so two workers can never take the same one. The claim has a lease that heartbeats extend; an expired lease
 *    puts the episode back (up to MAX_ATTEMPTS), so a crashed worker never leaves an episode stuck.
 *  - A finished final is never overwritten unless the job was created with redo.
 */

export const JOB_ID_RE = /^[A-Za-z0-9]{16,40}$/;
export const EPISODE_ID_RE = /^ep_\d{1,5}$/;
export const CLAIM_ID_RE = /^[A-Za-z0-9]{16,40}$/;
export const DRIVE_ID_RE = /^[A-Za-z0-9_-]{8,120}$/;
export const MAX_EPISODES = 500;
export const MAX_PARALLEL = 20;
/** Each upscale episode takes one GPU; the region's GPU quota is small, so fewer run at once. */
export const MAX_UPSCALE_PARALLEL = 5;
export const LEASE_MS = 15 * 60 * 1000;
export const MAX_ATTEMPTS = 3;
export const PREVIEW_ID_RE = /^[A-Za-z0-9]{16,40}$/;
const MODES: SubtitleMode[] = ["show", "resize", "burn", "srt", "upscale", "upscale_show"];
const isUpscale = (m: SubtitleMode) => m === "upscale" || m === "upscale_show";
const STYLES: SubtitleStyle[] = ["yellow", "solid", "house"];

export const jobsCol = (db: Firestore) => db.collection("subtitle_jobs");
export const episodesCol = (db: Firestore, jobId: string) => jobsCol(db).doc(jobId).collection("episodes");
export const episodeDocId = (episode: number) => `ep_${episode}`;
export const showsCol = (db: Firestore) => db.collection("subtitle_shows");
/** Proof sheets of upscale episodes: kept out of the episode documents so listing a job stays small. Server-only (Admin SDK). */
export const proofsCol = (db: Firestore) => db.collection("subtitle_proofs");
export const proofDocId = (jobId: string, episodeId: string) => `${jobId}_${episodeId}`;
export const previewsCol = (db: Firestore) => db.collection("subtitle_previews");

const nowIso = () => new Date().toISOString();
const emptyCounts = (): SubtitleCounts => ({ total: 0, waiting: 0, no_video: 0, running: 0, ok: 0, flagged: 0, failed: 0, cancelled: 0 });

/* ───────────────────────── input ───────────────────────── */

/** A Google Sheets link (or a bare id) -> the sheet id. */
export function parseSheetId(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.trim();
  const m = /^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]{20,120})(?:[/?#].*)?$/.exec(s);
  if (m) return m[1]!;
  return /^[A-Za-z0-9_-]{20,120}$/.test(s) ? s : null;
}

/** A Google Drive folder link (or a bare id) -> the folder id. */
export function parseFolderId(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.trim();
  const m = /^https:\/\/drive\.google\.com\/(?:drive\/(?:u\/\d+\/)?)?folders\/([A-Za-z0-9_-]{10,120})(?:[/?#].*)?$/.exec(s);
  if (m) return m[1]!;
  return /^[A-Za-z0-9_-]{10,120}$/.test(s) ? s : null;
}

export interface JobInput {
  showName: string;
  sheetId: string;
  folderId: string;
  mode: SubtitleMode;
  style: SubtitleStyle;
  episodeFrom: number | null;
  episodeTo: number | null;
  episodes: number[] | null;
  parallel: number;
  alsoSrt: boolean;
  redo: boolean;
  finalDir: string | null;
  nameFormat: string | null;
  kbps: number | null;
  crop16x9: boolean;
  /** Upscale + SRT: the folder of the clean upscaled video. */
  upscaleDir: string | null;
  /** Modes "show" and "upscale_show": save the finals here instead of the finals folder. */
  saveTo: SubtitleSaveTo | null;
}

/** Same rule as the worker: exactly one {ep} or {ep:0Nd}, nothing else to fill in, no folders. */
export const NAME_FORMAT_RE = /^[^{}/\\]*\{ep(?::0[1-4]d)?\}[^{}/\\]*$/;

/** The show's finals folder, file naming, bitrate and 16:9 crop, checked. */
/** A folder name inside the show folder ("Final Video/SRT" = a folder in a folder), tidied; null when unusable. */
function cleanFolder(v: unknown): string | null {
  const dir = typeof v === "string" ? v.trim().replace(/\s+/g, " ").replace(/\s*\/\s*/g, "/").replace(/^\/+|\/+$/g, "") : "";
  const parts = dir.split("/");
  if (!dir || dir.length > 120 || parts.length > 3 || parts.some((p) => !p || p === "." || p === ".." || /[\u0000-\u001f\u007f\\]/.test(p))) return null;
  return dir;
}

/** The upscale modes' folders and file naming, checked. The two folders must differ: both finals are named the same. */
export function validateUpscaleSettings(body: Record<string, unknown>): { ok: true; value: SubtitleUpscaleSettings } | { ok: false; error: string } {
  const upscaleDir = cleanFolder(body.upscaleDir);
  if (!upscaleDir) return { ok: false, error: "Enter the upscaled folder name (for example: Upscaled)." };
  const upscaleSrtDir = cleanFolder(body.upscaleSrtDir);
  if (!upscaleSrtDir) return { ok: false, error: "Enter the upscaled + SRT folder name (for example: Upscaled + SRT)." };
  if (upscaleDir.toLowerCase() === upscaleSrtDir.toLowerCase()) return { ok: false, error: "The two upscale folders must be different: both videos have the same file name." };
  const upscaleNameFormat = typeof body.upscaleNameFormat === "string" ? body.upscaleNameFormat.trim() : "";
  if (!NAME_FORMAT_RE.test(upscaleNameFormat) || upscaleNameFormat.length > 60) return { ok: false, error: "The file name needs exactly one {ep} (or {ep:02d}), for example: Ep_{ep}." };
  return { ok: true, value: { upscaleDir, upscaleSrtDir, upscaleNameFormat } };
}

/** Where to save the finals instead of the show's finals folder, checked. No link = the finals folder. An empty project name means the show's name. */
export function validateSaveTo(body: Record<string, unknown>, showName: string): { ok: true; value: SubtitleSaveTo | null } | { ok: false; error: string } {
  if (typeof body.saveUrl !== "string" || !body.saveUrl.trim()) return { ok: true, value: null };
  const folderId = parseFolderId(body.saveUrl);
  if (!folderId) return { ok: false, error: "The other folder's link doesn't look like a Google Drive folder link." };
  const project = cleanFolder(typeof body.saveProject === "string" && body.saveProject.trim() ? body.saveProject : showName);
  if (!project || project.includes("/")) return { ok: false, error: "Enter the project folder's name (one folder, without /)." };
  const dir = cleanFolder(body.saveDir);
  if (!dir || dir.includes("/")) return { ok: false, error: "Enter the name of the folder to make inside the project (without /), for example: SRT." };
  return { ok: true, value: { folderId, project, dir } };
}

export function validateShowSettings(body: Record<string, unknown>): { ok: true; value: SubtitleShowSettings } | { ok: false; error: string } {
  const finalDir = cleanFolder(body.finalDir);
  if (!finalDir) return { ok: false, error: "Enter the finals folder name (for example: Final with SRT)." };
  const nameFormat = typeof body.nameFormat === "string" ? body.nameFormat.trim() : "";
  if (!NAME_FORMAT_RE.test(nameFormat) || nameFormat.length > 60) return { ok: false, error: "The file name needs exactly one {ep} (or {ep:02d}), for example: EP {ep}." };
  const kbps = body.kbps === undefined || body.kbps === null || body.kbps === "" ? 1800 : intIn(typeof body.kbps === "string" ? Number(body.kbps) : body.kbps, 500, 20000);
  if (kbps === null) return { ok: false, error: "The video bitrate must be between 500 and 20000 kbps." };
  return { ok: true, value: { finalDir, nameFormat, kbps, crop16x9: body.crop16x9 === true } };
}

const intIn = (v: unknown, lo: number, hi: number): number | null => (typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : null);

export function validateJobInput(body: Record<string, unknown>): { ok: true; value: JobInput } | { ok: false; error: string } {
  const showName = typeof body.showName === "string" ? body.showName.trim().replace(/\s+/g, " ") : "";
  if (showName.length < 1 || showName.length > 80) return { ok: false, error: "Enter the show's name (up to 80 characters)." };
  const sheetId = parseSheetId(body.sheetUrl);
  if (!sheetId) return { ok: false, error: "That doesn't look like a Google Sheets link." };
  const folderId = parseFolderId(body.folderUrl);
  if (!folderId) return { ok: false, error: "That doesn't look like a Google Drive folder link." };
  if (!MODES.includes(body.mode as SubtitleMode)) return { ok: false, error: "Choose what to make: SRT, Upscale, or Upscale + SRT." };
  const mode = body.mode as SubtitleMode;
  let show: SubtitleShowSettings | null = null;
  let up: SubtitleUpscaleSettings | null = null;
  if (mode === "show") {
    const v = validateShowSettings(body);
    if (!v.ok) return v;
    show = v.value;
  } else if (isUpscale(mode)) {
    const v = validateUpscaleSettings(body);
    if (!v.ok) return v;
    up = v.value;
  }
  const style = (STYLES.includes(body.style as SubtitleStyle) ? body.style : mode === "upscale_show" ? "house" : "yellow") as SubtitleStyle;

  let episodeFrom: number | null = null, episodeTo: number | null = null, episodes: number[] | null = null;
  if (Array.isArray(body.episodes) && body.episodes.length > 0) {
    const list = body.episodes.map((e) => intIn(e, 1, 99999));
    if (list.some((e) => e === null)) return { ok: false, error: "Episode numbers must be whole numbers." };
    episodes = Array.from(new Set(list as number[])).sort((a, b) => a - b);
    if (episodes.length > MAX_EPISODES) return { ok: false, error: `At most ${MAX_EPISODES} episodes per job.` };
  } else {
    episodeFrom = intIn(body.episodeFrom, 1, 99999);
    episodeTo = intIn(body.episodeTo, 1, 99999);
    if (episodeFrom === null || episodeTo === null || episodeTo < episodeFrom) return { ok: false, error: "Enter the first and last episode number." };
    if (episodeTo - episodeFrom + 1 > MAX_EPISODES) return { ok: false, error: `At most ${MAX_EPISODES} episodes per job.` };
  }
  const maxPar = up ? MAX_UPSCALE_PARALLEL : MAX_PARALLEL;
  const parallel = body.parallel === undefined ? Math.min(10, maxPar) : intIn(body.parallel, 1, maxPar);
  if (parallel === null) return { ok: false, error: `Run between 1 and ${maxPar} episodes at a time.` };
  let saveTo: SubtitleSaveTo | null = null;
  if (mode === "show" || mode === "upscale_show") {
    const v = validateSaveTo(body, showName);
    if (!v.ok) return v;
    saveTo = v.value;
    if (saveTo && up && mode === "upscale_show" && saveTo.dir.toLowerCase() === up.upscaleDir.toLowerCase()) return { ok: false, error: "The new folder's name must differ from the upscaled folder's: both videos have the same file name." };
  }
  const common = { showName, sheetId, folderId, mode, style, episodeFrom, episodeTo, episodes, parallel, redo: body.redo === true, saveTo };
  if (up) {
    // Upscale + SRT always delivers the .srt (the kit's three files); the subtitled video goes to the SRT folder, the clean one to the upscaled folder.
    const both = mode === "upscale_show";
    return {
      ok: true,
      value: { ...common, alsoSrt: both, finalDir: both ? up.upscaleSrtDir : up.upscaleDir, nameFormat: up.upscaleNameFormat, kbps: null, crop16x9: body.crop16x9 === true,
        upscaleDir: both ? up.upscaleDir : null },
    };
  }
  return {
    ok: true,
    value: {
      ...common, alsoSrt: body.alsoSrt === true,
      finalDir: show?.finalDir ?? null, nameFormat: show?.nameFormat ?? null, kbps: show?.kbps ?? null, crop16x9: show?.crop16x9 ?? false, upscaleDir: null,
    },
  };
}

/** Is this episode number inside the job's range / list? (The worker registers only what the job asked for, and the server re-checks.) */
export function inJobScope(job: Pick<SubtitleJob, "episodeFrom" | "episodeTo" | "episodes">, episode: number): boolean {
  if (job.episodes) return job.episodes.includes(episode);
  return job.episodeFrom !== null && job.episodeTo !== null && episode >= job.episodeFrom && episode <= job.episodeTo;
}

/* ───────────────────────── jobs ───────────────────────── */

export async function createJob(db: Firestore, workspaceId: string, actor: SubtitleJob["createdBy"], input: JobInput): Promise<SubtitleJob> {
  const ref = jobsCol(db).doc();
  const t = nowIso();
  const job: SubtitleJob = { id: ref.id, workspaceId, createdBy: actor, createdAt: t, updatedAt: t, ...input, status: "queued", counts: emptyCounts(), message: null };
  await ref.set(job);
  return job;
}

export async function getJob(db: Firestore, jobId: string): Promise<SubtitleJob | null> {
  const snap = await jobsCol(db).doc(jobId).get();
  return snap.exists ? (snap.data() as SubtitleJob) : null;
}

export async function listJobs(db: Firestore, workspaceId: string, limit = 30): Promise<SubtitleJob[]> {
  const snap = await jobsCol(db).where("workspaceId", "==", workspaceId).get();
  return snap.docs.map((d) => d.data() as SubtitleJob).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).slice(0, limit);
}

export async function listEpisodes(db: Firestore, jobId: string): Promise<SubtitleEpisode[]> {
  const snap = await episodesCol(db, jobId).get();
  return snap.docs.map((d) => d.data() as SubtitleEpisode).sort((a, b) => a.episode - b.episode);
}

export async function setJobMessage(db: Firestore, jobId: string, message: string | null): Promise<void> {
  await jobsCol(db).doc(jobId).update({ message, updatedAt: nowIso() });
}

/** Recount the episodes and move the job along: queued -> running once there is work, running -> done when nothing is waiting or running. */
export async function rollup(db: Firestore, jobId: string): Promise<SubtitleJob | null> {
  const ref = jobsCol(db).doc(jobId);
  const eps = await episodesCol(db, jobId).get();
  const counts = emptyCounts();
  for (const d of eps.docs) {
    const s = (d.data() as SubtitleEpisode).status;
    counts.total++;
    counts[s] = (counts[s] ?? 0) + 1;
  }
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const job = snap.data() as SubtitleJob;
    let status = job.status;
    if (status !== "cancelled" && status !== "failed") {
      if (counts.total > 0 && counts.waiting + counts.running === 0) status = "done";
      else if (counts.total > 0) status = "running";
    }
    const next = { ...job, counts, status, updatedAt: nowIso() };
    tx.update(ref, { counts, status, updatedAt: next.updatedAt });
    return next;
  });
}

export async function cancelJob(db: Firestore, jobId: string): Promise<SubtitleJob | null> {
  const eps = await episodesCol(db, jobId).get();
  const batch = db.batch();
  for (const d of eps.docs) {
    const e = d.data() as SubtitleEpisode;
    if (e.status === "waiting" || e.status === "no_video") batch.update(d.ref, { status: "cancelled", updatedAt: nowIso() });
  }
  batch.update(jobsCol(db).doc(jobId), { status: "cancelled", message: "Cancelled. Episodes already being processed finish first.", updatedAt: nowIso() });
  await batch.commit();
  return rollup(db, jobId);
}

/* ───────────────────────── worker side ───────────────────────── */

export interface RegisterItem {
  episode: number;
  name: string;
  status: "waiting" | "no_video" | "ok" | "flagged";
  reasons?: string[];
  seconds?: number | null;
}

const cleanText = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
const cleanReasons = (v: unknown): string[] => (Array.isArray(v) ? v.slice(0, 5).map((r) => cleanText(r, 300)).filter(Boolean) : []);

/** The worker tells us which episodes of the range exist. Creating is idempotent; an episode already past 'waiting' is never reset. */
export async function registerEpisodes(db: Firestore, jobId: string, items: unknown): Promise<{ ok: true; created: number; skipped: number } | { ok: false; status: number; error: string }> {
  const job = await getJob(db, jobId);
  if (!job) return { ok: false, status: 404, error: "Unknown job." };
  if (job.status === "cancelled") return { ok: false, status: 409, error: "This job was cancelled." };
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_EPISODES) return { ok: false, status: 400, error: "Invalid episode list." };
  let created = 0, skipped = 0;
  for (const raw of items as Record<string, unknown>[]) {
    const episode = intIn(raw?.episode, 1, 99999);
    const status = raw?.status;
    if (episode === null || !inJobScope(job, episode) || !(status === "waiting" || status === "no_video" || status === "ok" || status === "flagged")) { skipped++; continue; }
    const ref = episodesCol(db, jobId).doc(episodeDocId(episode));
    const made = await db.runTransaction(async (tx) => {
      const cur = await tx.get(ref);
      if (cur.exists) return false;
      const ep: SubtitleEpisode = {
        id: ref.id, jobId, workspaceId: job.workspaceId, episode, name: cleanText(raw.name, 120) || `EP ${episode}`, status: status as SubtitleEpisodeStatus,
        attempts: 0, reasons: cleanReasons(raw.reasons), matchPct: null, outputs: [], seconds: typeof raw.seconds === "number" && raw.seconds >= 0 && raw.seconds < 1e6 ? raw.seconds : null,
        timings: null, updatedAt: nowIso(),
      };
      tx.create(ref, ep);
      return true;
    });
    if (made) created++; else skipped++;
  }
  await rollup(db, jobId);
  return { ok: true, created, skipped };
}

export interface Claim { episodeId: string; episode: number; name: string; claimId: string; attempts: number }

/** Hand the lowest-numbered waiting episode to a worker, or say there is nothing left. */
export async function claimEpisode(db: Firestore, jobId: string, workerId: string, now = Date.now()): Promise<{ ok: true; claim: Claim | null; cancelled?: boolean; waitingForRegistration?: boolean } | { ok: false; status: number; error: string }> {
  const job = await getJob(db, jobId);
  if (!job) return { ok: false, status: 404, error: "Unknown job." };
  if (job.status === "cancelled") return { ok: true, claim: null, cancelled: true };
  const wid = cleanText(workerId, 60).replace(/[^A-Za-z0-9_.:-]/g, "") || "worker";
  for (let attempt = 0; attempt < 5; attempt++) {
    const picked = await db.runTransaction(async (tx) => {
      const q = await tx.get(episodesCol(db, jobId).where("status", "==", "waiting").limit(25));
      if (q.empty) return null;
      const docs = q.docs.sort((a, b) => (a.data() as SubtitleEpisode).episode - (b.data() as SubtitleEpisode).episode);
      const d = docs[0]!;
      const e = d.data() as SubtitleEpisode;
      const claimId = Array.from({ length: 24 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
      tx.update(d.ref, { status: "running", claimId, workerId: wid, leaseUntil: now + LEASE_MS, attempts: e.attempts + 1, startedAt: now, updatedAt: nowIso() });
      return { episodeId: d.id, episode: e.episode, name: e.name, claimId, attempts: e.attempts + 1 } satisfies Claim;
    });
    if (picked) {
      await rollup(db, jobId);
      return { ok: true, claim: picked };
    }
    break;
  }
  const total = (await episodesCol(db, jobId).limit(1).get()).size;
  return { ok: true, claim: null, waitingForRegistration: total === 0 };
}

type Held = { ref: FirebaseFirestore.DocumentReference; ep: SubtitleEpisode & { claimId?: string; leaseUntil?: number } };

async function holdOf(db: Firestore, jobId: string, episodeId: string, claimId: string): Promise<Held | { status: number; error: string }> {
  if (!EPISODE_ID_RE.test(episodeId) || !CLAIM_ID_RE.test(claimId)) return { status: 400, error: "Invalid ids." };
  const ref = episodesCol(db, jobId).doc(episodeId);
  const snap = await ref.get();
  if (!snap.exists) return { status: 404, error: "Unknown episode." };
  const ep = snap.data() as Held["ep"];
  if (ep.status !== "running" || ep.claimId !== claimId) return { status: 409, error: "This claim is no longer valid." };
  return { ref, ep };
}

export async function heartbeat(db: Firestore, jobId: string, episodeId: string, claimId: string, now = Date.now()) {
  const h = await holdOf(db, jobId, episodeId, claimId);
  if ("error" in h) return { ok: false as const, ...h };
  await h.ref.update({ leaseUntil: now + LEASE_MS, updatedAt: nowIso() });
  const job = await getJob(db, jobId);
  return { ok: true as const, cancelled: job?.status === "cancelled" };
}

function cleanOutputs(v: unknown): SubtitleOutput[] {
  if (!Array.isArray(v)) return [];
  const out: SubtitleOutput[] = [];
  for (const o of v.slice(0, 5) as Record<string, unknown>[]) {
    const kind = o?.kind;
    if (kind !== "video" && kind !== "srt" && kind !== "draft_srt") continue;
    const id = typeof o.driveFileId === "string" && DRIVE_ID_RE.test(o.driveFileId) ? o.driveFileId : null;
    out.push({ kind, name: cleanText(o.name, 200), driveFileId: id, bytes: typeof o.bytes === "number" && o.bytes >= 0 && o.bytes < 1e12 ? Math.round(o.bytes) : null,
      ...(o.folder === "upscaled" || o.folder === "final" ? { folder: o.folder } : {}) });
  }
  return out;
}

export async function completeEpisode(db: Firestore, jobId: string, episodeId: string, claimId: string, result: Record<string, unknown>) {
  const h = await holdOf(db, jobId, episodeId, claimId);
  if ("error" in h) return { ok: false as const, ...h };
  const grade: SubtitleGrade | null = result.grade === "GREEN" || result.grade === "AMBER" || result.grade === "RED" ? result.grade : null;
  const status: SubtitleEpisodeStatus = result.status === "flagged" || grade === "RED" ? "flagged" : "ok";
  const proof = typeof result.proof === "string" && result.proof.length <= MAX_IMAGE_B64 && JPEG_B64.test(result.proof) ? result.proof : null;
  if (proof) {
    await proofsCol(db).doc(proofDocId(jobId, episodeId)).set({ jobId, workspaceId: h.ep.workspaceId, episodeId, image: `data:image/jpeg;base64,${proof}`, createdAt: nowIso() });
  }
  const timings: Record<string, number> = {};
  if (result.timings && typeof result.timings === "object") {
    for (const [k, v] of Object.entries(result.timings as Record<string, unknown>).slice(0, 10)) if (/^[a-z_]{1,24}$/.test(k) && typeof v === "number" && Number.isFinite(v)) timings[k] = Math.round(v * 10) / 10;
  }
  await h.ref.update({
    status, reasons: cleanReasons(result.reasons), outputs: cleanOutputs(result.outputs),
    matchPct: typeof result.matchPct === "number" && result.matchPct >= 0 && result.matchPct <= 100 ? result.matchPct : null,
    seconds: typeof result.seconds === "number" && result.seconds >= 0 && result.seconds < 1e6 ? result.seconds : h.ep.seconds,
    timings: Object.keys(timings).length ? timings : null, claimId: null, leaseUntil: null, updatedAt: nowIso(),
    ...(grade ? { grade, warnings: cleanReasons(result.warnings), hasProof: !!proof } : {}),
  });
  await rollup(db, jobId);
  return { ok: true as const };
}

/** The worker could not finish (a crash it caught, a download error). Retry up to MAX_ATTEMPTS, then mark it failed with the reason. */
/** permanent: the worker knows a retry cannot help (Google refused access), so the episode fails at once instead of being tried 3 times. */
export async function failEpisode(db: Firestore, jobId: string, episodeId: string, claimId: string, reason: unknown, permanent = false) {
  const h = await holdOf(db, jobId, episodeId, claimId);
  if ("error" in h) return { ok: false as const, ...h };
  const giveUp = permanent || h.ep.attempts >= MAX_ATTEMPTS;
  await h.ref.update({
    status: giveUp ? "failed" : "waiting", reasons: [cleanText(reason, 300) || "The worker stopped before finishing."],
    claimId: null, leaseUntil: null, updatedAt: nowIso(),
  });
  await rollup(db, jobId);
  return { ok: true as const, retry: !giveUp };
}

/** Episodes whose worker went quiet (lease over) go back to waiting, or fail after MAX_ATTEMPTS. Safe to call any time, by anyone. */
export async function reconcile(db: Firestore, jobId: string, now = Date.now()): Promise<{ requeued: number; failed: number }> {
  const snap = await episodesCol(db, jobId).where("status", "==", "running").get();
  let requeued = 0, failed = 0;
  for (const d of snap.docs) {
    const e = d.data() as SubtitleEpisode & { leaseUntil?: number };
    if ((e.leaseUntil ?? 0) > now) continue;
    const giveUp = e.attempts >= MAX_ATTEMPTS;
    await d.ref.update({ status: giveUp ? "failed" : "waiting", reasons: ["The worker stopped before finishing."], claimId: null, leaseUntil: null, updatedAt: nowIso() });
    if (giveUp) failed++; else requeued++;
  }
  if (requeued + failed > 0) await rollup(db, jobId);
  return { requeued, failed };
}

/** What the worker needs to know about its job (never anything about the workspace or other jobs). */
/**
 * Every folder our jobs write into under this show folder: "Finals" (SRT / burn / resize), every earlier job's finals and upscaled folders, and the
 * show's saved folders. The worker never takes a video from them as the source (an already-subtitled final taken as the source gets a second set
 * of subtitles burned on top: seen on 2026-12-11).
 */
export async function outputDirs(db: Firestore, workspaceId: string, folderId: string, showName: string): Promise<string[]> {
  const names = new Map<string, string>();
  const add = (v: unknown) => {
    const s = typeof v === "string" ? v.trim() : "";
    if (s && !names.has(s.toLowerCase())) names.set(s.toLowerCase(), s);
  };
  add("Finals");
  const jobs = await jobsCol(db).where("workspaceId", "==", workspaceId).get();   // the folder is matched here (no extra index)
  for (const d of jobs.docs) {
    const j = d.data() as SubtitleJob;
    if (j.folderId === folderId) { add(j.finalDir); add(j.upscaleDir); add(j.saveTo?.dir); }
  }
  const show = await showsCol(db).doc(showDocId(workspaceId, showName)).get();
  if (show.exists) {
    const s = show.data() as Record<string, unknown>;
    add(s.finalDir); add(s.upscaleDir); add(s.upscaleSrtDir); add((s as Partial<SubtitleShow>).saveTo?.dir);
  }
  return [...names.values()].slice(0, 40);
}

/**
 * Whose Drive the worker may read for this job or preview: only the person who started it (the links are theirs; never anyone else's access for them),
 * and only while the run can still be going (a task lasts up to 24 h and may be retried).
 */
export async function driveSubject(db: Firestore, ref: { jobId?: string; previewId?: string }, now = Date.now()): Promise<{ uid: string; workspaceId: string } | null> {
  const snap = await (ref.previewId ? previewsCol(db).doc(ref.previewId) : jobsCol(db).doc(ref.jobId!)).get();
  if (!snap.exists) return null;
  const d = snap.data() as { createdBy?: string | { uid?: string }; createdAt: string; workspaceId: string; status: string };
  const uid = typeof d.createdBy === "string" ? d.createdBy : d.createdBy?.uid;
  const maxAge = ref.previewId ? 30 * 60 * 1000 : 72 * 60 * 60 * 1000;
  if (!uid || now - Date.parse(d.createdAt) > maxAge || (ref.previewId && d.status !== "running")) return null;
  return { uid, workspaceId: d.workspaceId };
}

export async function workerConfig(db: Firestore, jobId: string) {
  const job = await getJob(db, jobId);
  if (!job) return null;
  const skipDirs = await outputDirs(db, job.workspaceId, job.folderId, job.showName);
  return {
    skipDirs,
    status: job.status, showName: job.showName, sheetId: job.sheetId, folderId: job.folderId, mode: job.mode, style: job.style,
    episodeFrom: job.episodeFrom, episodeTo: job.episodeTo, episodes: job.episodes, alsoSrt: job.alsoSrt, redo: job.redo, parallel: job.parallel,
    finalDir: job.finalDir ?? null, nameFormat: job.nameFormat ?? null, kbps: job.kbps ?? null, crop16x9: job.crop16x9 === true, upscaleDir: job.upscaleDir ?? null,
    saveTo: job.saveTo ?? null,
  };
}

/** The job could not start (the worker could not read the sheet or folder): stop it and show why. Only a queued job is touched. */
export async function jobError(db: Firestore, jobId: string, message: unknown) {
  const ref = jobsCol(db).doc(jobId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return { ok: false as const, status: 404, error: "Unknown job." };
    const job = snap.data() as SubtitleJob;
    if (job.status !== "queued") return { ok: true as const, changed: false };
    tx.update(ref, { status: "failed", message: cleanText(message, 400) || "The worker couldn't start this job.", updatedAt: nowIso() });
    return { ok: true as const, changed: true };
  });
}

/* ───────────────────────── shows ───────────────────────── */

/** "How to Build a  Husband " and "how to build a husband" are the same show. */
export const showKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
export const showDocId = (workspaceId: string, name: string) => createHash("sha256").update(`${workspaceId}\n${showKey(name)}`).digest("hex").slice(0, 32);

export async function listShows(db: Firestore, workspaceId: string): Promise<SubtitleShow[]> {
  const snap = await showsCol(db).where("workspaceId", "==", workspaceId).get();
  return snap.docs.map((d) => d.data() as SubtitleShow).sort((a, b) => a.name.localeCompare(b.name));
}

/** Saves the show's settings after a run; the look only when the person asked to make it the show's default. */
export async function saveShow(db: Firestore, workspaceId: string, input: JobInput, saveStyle: boolean): Promise<void> {
  const up = isUpscale(input.mode);
  const finalDir = input.finalDir, nameFormat = input.nameFormat;
  if ((input.mode !== "show" && !up) || !finalDir || !nameFormat) return;
  const ref = showsCol(db).doc(showDocId(workspaceId, input.showName));
  await db.runTransaction(async (tx) => {
    const prev = (await tx.get(ref)).data() as SubtitleShow | undefined;
    const common = { id: ref.id, workspaceId, name: input.showName, sheetId: input.sheetId, folderId: input.folderId, updatedAt: nowIso(),
      style: saveStyle && input.mode !== "upscale" ? input.style : prev?.style ?? null, saveTo: input.mode === "upscale" ? prev?.saveTo ?? null : input.saveTo };
    let doc: SubtitleShow;
    if (up) {
      // the SRT run's own settings stay as they were (the defaults until a first SRT run saves them)
      const both = input.mode === "upscale_show";
      doc = {
        ...common, finalDir: prev?.finalDir ?? "Final with SRT", nameFormat: prev?.nameFormat ?? "EP {ep}", kbps: prev?.kbps ?? 1800, crop16x9: prev?.crop16x9 ?? input.crop16x9,
        upscaleDir: both ? input.upscaleDir ?? "Upscaled" : finalDir, upscaleSrtDir: both ? finalDir : prev?.upscaleSrtDir ?? "Upscaled + SRT", upscaleNameFormat: nameFormat,
      };
    } else {
      doc = {
        ...common, finalDir, nameFormat, kbps: input.kbps ?? 1800, crop16x9: input.crop16x9,
        ...(prev?.upscaleDir ? { upscaleDir: prev.upscaleDir, upscaleSrtDir: prev.upscaleSrtDir, upscaleNameFormat: prev.upscaleNameFormat } : {}),
      };
    }
    tx.set(ref, doc);
  });
}

/* ───────────────────────── style previews ───────────────────────── */

export interface PreviewInput {
  showName: string;
  sheetId: string;
  folderId: string;
  episodeFrom: number;
  episodeTo: number;
  finalDir: string;
  crop16x9: boolean;
  /** Upscale preview: made by the GPU worker, with a before | after image; upscaleDir is skipped when looking for videos. */
  upscale?: boolean;
  upscaleDir?: string | null;
}

export function validatePreviewInput(body: Record<string, unknown>): { ok: true; value: PreviewInput } | { ok: false; error: string } {
  const upscale = body.upscale === true;
  const base = validateJobInput({ ...body, mode: upscale ? "upscale_show" : "show", parallel: 1 });
  if (!base.ok) return base;
  const v = base.value;
  if (v.episodeFrom === null || v.episodeTo === null) return { ok: false, error: "Enter the first and last episode number." };
  return { ok: true, value: { showName: v.showName, sheetId: v.sheetId, folderId: v.folderId, episodeFrom: v.episodeFrom, episodeTo: v.episodeTo, finalDir: v.finalDir!, crop16x9: v.crop16x9,
    ...(upscale ? { upscale: true, upscaleDir: v.upscaleDir } : {}) } };
}

export async function createPreview(db: Firestore, workspaceId: string, uid: string, input: PreviewInput): Promise<SubtitlePreview> {
  const ref = previewsCol(db).doc();
  const doc: SubtitlePreview & { input: PreviewInput; createdBy: string } = {
    id: ref.id, workspaceId, showName: input.showName, status: "running", createdAt: nowIso(), episode: null, videoName: null, line: null, images: null, error: null,
    input, createdBy: uid,
  };
  await ref.set(doc);
  return publicPreview(doc);
}

const publicPreview = (d: SubtitlePreview): SubtitlePreview => ({
  id: d.id, workspaceId: d.workspaceId, showName: d.showName, status: d.status, createdAt: d.createdAt, episode: d.episode ?? null, videoName: d.videoName ?? null,
  line: d.line ?? null, images: d.images ?? null, error: d.error ?? null,
});

/** A preview the worker never answered (it crashed or never started) is reported as failed after 10 minutes. */
export async function getPreview(db: Firestore, previewId: string, now = Date.now()): Promise<SubtitlePreview | null> {
  const snap = await previewsCol(db).doc(previewId).get();
  if (!snap.exists) return null;
  const d = publicPreview(snap.data() as SubtitlePreview);
  if (d.status === "running" && now - Date.parse(d.createdAt) > 10 * 60 * 1000) return { ...d, status: "failed", error: "The preview took too long. Try again." };
  return d;
}

export async function setPreviewError(db: Firestore, previewId: string, error: string): Promise<void> {
  await previewsCol(db).doc(previewId).update({ status: "failed", error: cleanText(error, 400) });
}

/** What the worker needs for a preview: the show, the range, and where the finals are (so they are not taken for source videos). */
export async function previewConfig(db: Firestore, previewId: string) {
  const snap = await previewsCol(db).doc(previewId).get();
  if (!snap.exists) return null;
  const { input, status, workspaceId } = snap.data() as { input: PreviewInput; status: string; workspaceId: string };
  if (status !== "running") return null;
  const skipDirs = await outputDirs(db, workspaceId, input.folderId, input.showName);
  return { skipDirs, status: "running", mode: input.upscale ? "upscale_show" : "show", showName: input.showName, sheetId: input.sheetId, folderId: input.folderId, episodeFrom: input.episodeFrom,
    episodeTo: input.episodeTo, episodes: null, finalDir: input.finalDir, crop16x9: input.crop16x9, upscale: input.upscale === true, upscaleDir: input.upscaleDir ?? null };
}

const JPEG_B64 = /^\/9j\/[A-Za-z0-9+/]+=*$/;   // base64 of a JPEG starts with FF D8 FF
const MAX_IMAGE_B64 = 250_000;

/** The worker's answer: three small JPEGs (checked to be JPEG base64 and size-limited) or a reason. Stored as data URLs for the page. */
export async function finishPreview(db: Firestore, previewId: string, result: Record<string, unknown>) {
  const ref = previewsCol(db).doc(previewId);
  const snap = await ref.get();
  if (!snap.exists) return { ok: false as const, status: 404, error: "Unknown preview." };
  if ((snap.data() as SubtitlePreview).status !== "running") return { ok: true as const };
  if (result.ok !== true) {
    await ref.update({ status: "failed", error: cleanText(result.error, 400) || "The preview couldn't be made." });
    return { ok: true as const };
  }
  const raw = (result.images ?? {}) as Record<string, unknown>;
  const images: Partial<Record<SubtitleStyle | "upscale", string>> = {};
  const isUp = (snap.data() as { input?: PreviewInput }).input?.upscale === true;
  for (const st of isUp ? [...STYLES, "upscale" as const] : STYLES) {
    const b = raw[st];
    if (typeof b !== "string" || b.length > MAX_IMAGE_B64 || !JPEG_B64.test(b)) return { ok: false as const, status: 400, error: `Invalid ${st} image.` };
    images[st] = `data:image/jpeg;base64,${b}`;
  }
  await ref.update({
    status: "ready", images, line: cleanText(result.line, 200) || null, videoName: cleanText(result.videoName, 200) || null,
    episode: intIn(result.episode, 1, 99999),
  });
  return { ok: true as const };
}

/* ───────────────────────── proof sheets ───────────────────────── */

/** The proof sheet of one episode of a job (a JPEG data URL), or null. The caller has already checked the person may see the job. */
export async function getProof(db: Firestore, jobId: string, episodeId: string): Promise<string | null> {
  if (!JOB_ID_RE.test(jobId) || !EPISODE_ID_RE.test(episodeId)) return null;
  const snap = await proofsCol(db).doc(proofDocId(jobId, episodeId)).get();
  const d = snap.exists ? (snap.data() as { jobId?: string; image?: string }) : null;
  return d && d.jobId === jobId && typeof d.image === "string" ? d.image : null;
}
