// Background video processor — the core, with every external dependency injected so the exact same code runs in the Cloud Run Job and in tests.
//
// GUARANTEES
//  - The worker has NO Firestore and NO Storage permissions. All state changes go through the backend (callbacks.mjs -> /api/internal/video-processing),
//    authenticated with a Google-signed ID token for the job's own service account; the backend derives every path and status from the file record.
//  - The ORIGINAL object is only READ, through a READ-only signed URL the backend issued for this claim (streamed; never copied to local disk).
//  - Derivatives go ONLY to two WRITE-only signed URLs pinned to THIS claim's own folder files/{id}/derived/{claimId}/{thumb.jpg,proxy-720p.mp4}, so a superseded worker can never overwrite published outputs.
//  - Idempotent: the backend's claim transaction decides (ready -> no-op, live lease -> skip, stale lease/failed/queued -> reclaim, attempts capped at 3).
//  - The proxy is only published after its duration is verified against the original's (comments/markers are stored in SECONDS on the original timeline).
//  - Corrupt / non-video input ends as `unsupported` (final); transient failures end as `failed` (retryable). A file deleted mid-run leaves no derivatives
//    (the backend answers 410 and deletes them using the paths it recorded at claim time).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_LIMITS = {
  heartbeatMs: 5 * 60 * 1000,
  probeTimeoutMs: 120_000,
  thumbTimeoutMs: 180_000,
  /** The whole proxy transcode must finish within this (the Cloud Run Job's own task timeout is the outer bound). */
  proxyTimeoutMs: 6 * 60 * 60 * 1000,
  /** Longer sources get metadata + thumbnail but no proxy (the proxy is built in the job's memory-backed temp disk; see docs/video-processing.md). */
  maxProxySeconds: 4 * 60 * 60,
  proxyHeight: 720,
  proxyMaxrateKbps: 3000,
  /** Already-small sources (<= proxyHeight and under this bitrate) are played from the original: a proxy would add cost for no gain. */
  skipProxyBelowKbps: 3500,
  durationToleranceSeconds: 0.25,
  durationToleranceRatio: 0.01,
  threads: Number(process.env.FFMPEG_THREADS || 2),
};

const nowMs = () => Date.now();
const scrub = (msg) => String(msg ?? "").replace(/https?:\/\/\S+/g, "[url]").replace(/[A-Za-z]:[\\/][^\s'"`]+|(?<![\w.])\/[^\s'"`:;,)]+/g, "[path]").slice(0, 200);

/** Runs a binary, collects stdout (bounded), enforces a timeout, never uses a shell. */
export function run(bin, args, { timeoutMs, maxStdout = 5_000_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    const timer = timeoutMs ? setTimeout(() => { child.kill("SIGKILL"); reject(Object.assign(new Error("timed out"), { code: "TIMEOUT" })); }, timeoutMs) : null;
    child.stdout.on("data", (d) => { if (out.length < maxStdout) out += d; });
    child.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
    child.on("error", (e) => { if (timer) clearTimeout(timer); reject(e); });
    child.on("close", (code) => { if (timer) clearTimeout(timer); code === 0 ? resolve({ stdout: out, stderr: err }) : reject(Object.assign(new Error(err.trim().split("\n").pop() || `exit ${code}`), { code, stderr: err })); });
  });
}

const parseRate = (r) => { if (!r || typeof r !== "string") return null; const [a, b] = r.split("/").map(Number); return b ? Math.round((a / b) * 1000) / 1000 : Number.isFinite(a) ? a : null; };

export function extractMetadata(probe) {
  const v = (probe.streams || []).find((s) => s.codec_type === "video" && s.disposition?.attached_pic !== 1) ?? null;
  const a = (probe.streams || []).find((s) => s.codec_type === "audio") ?? null;
  const duration = Number(probe.format?.duration ?? v?.duration);
  return {
    hasVideo: !!v,
    metadata: {
      durationSeconds: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) / 1000 : null,
      width: v?.width ?? null, height: v?.height ?? null, frameRate: parseRate(v?.avg_frame_rate) ?? parseRate(v?.r_frame_rate),
      videoCodec: v?.codec_name ?? null, audioCodec: a?.codec_name ?? null, container: probe.format?.format_name ?? null,
      bitRate: probe.format?.bit_rate ? Number(probe.format.bit_rate) : null,
    },
  };
}

export function proxyArgs(inputUrl, outPath, limits) {
  return [
    "-hide_banner", "-nostdin", "-y", "-i", inputUrl,
    "-map", "0:v:0", "-map", "0:a:0?",
    "-vf", `scale=-2:'min(${limits.proxyHeight},ih)'`,
    "-c:v", "libx264", "-preset", "veryfast", "-crf", "28", "-maxrate", `${limits.proxyMaxrateKbps}k`, "-bufsize", `${limits.proxyMaxrateKbps * 2}k`, "-pix_fmt", "yuv420p",
    // keep the source's frame timing: the proxy must stay on the SAME timeline as the original (comment markers are stored in seconds)
    "-fps_mode", "passthrough",
    "-c:a", "aac", "-b:a", "128k", "-ac", "2",
    "-movflags", "+faststart", "-threads", String(limits.threads),
    outPath,
  ];
}

/** Failure code (sent to the backend, which maps it to a fixed message and status) for each kind of failure. */
export const FAIL_STATUS = { corrupt: "unsupported", no_video: "unsupported", timeout: "failed", error: "failed" };

/**
 * Processes ONE file through the backend API (claim -> heartbeat -> complete | fail). The worker holds no Firestore or Storage credentials:
 * it reads the original and writes its two derivatives ONLY through the signed URLs the backend issued for this claim.
 * @param deps { api, upload, fileId, ffmpeg, ffprobe, limits?, log? }   api = makeApi(...) (callbacks.mjs), upload = uploadToSignedUrl
 * @returns { outcome: "ready"|"unsupported"|"failed"|"skipped", detail? }
 */
export async function processFile({ api, upload, fileId, ffmpeg = "ffmpeg", ffprobe = "ffprobe", limits: override = {}, log = () => {} }) {
  const limits = { ...DEFAULT_LIMITS, ...override };

  // ---- 1. claim (the backend's transaction is the idempotency gate)
  const claim = await api.claim(fileId);
  if (claim.gone) return { outcome: "skipped", detail: "missing" };
  if (claim.skip) { log(`skip ${fileId}: ${claim.skip}`); return { outcome: "skipped", detail: claim.skip }; }
  const { claimId, sourceUrl: src, thumbUploadUrl, proxyUploadUrl } = claim;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "feedo-proc-"));

  // keep the lease alive; if the backend says the file is gone or another attempt took over, stop before writing anything more
  let stopped = null;
  const beat = setInterval(() => {
    api.heartbeat(fileId, claimId).then((r) => { if (r?.gone) stopped = "file was deleted during processing"; else if (r?.stale) stopped = "another attempt took over"; }).catch(() => {});
  }, limits.heartbeatMs);
  beat.unref?.();

  const settle = (r, outcome, detail) => (r?.gone ? { outcome: "skipped", detail: "file was deleted during processing" } : r?.stale ? { outcome: "skipped", detail: "another attempt took over" } : { outcome, detail });
  const fail = async (code) => settle(await api.fail(fileId, claimId, code), FAIL_STATUS[code], code);

  try {
    // ---- 2. metadata (the original is streamed from its READ-ONLY signed URL; never copied locally, never logged)
    let probe;
    try {
      probe = JSON.parse((await run(ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", src], { timeoutMs: limits.probeTimeoutMs })).stdout);
    } catch (err) {
      const text = `${err?.message ?? ""} ${err?.stderr ?? ""}`;
      if (/Invalid data|moov atom not found|could not find codec|End of file|Invalid argument|not supported|No such file/i.test(text)) return await fail("corrupt");
      throw err; // transient (network, timeout) -> retryable
    }
    const { hasVideo, metadata } = extractMetadata(probe);
    if (!hasVideo || !metadata.durationSeconds) return await fail("no_video");

    // ---- 3. thumbnail -> its WRITE-only URL (pinned to derived/{claimId}/thumb.jpg)
    const thumbLocal = path.join(tmp, "thumb.jpg");
    const at = Math.min(Math.max(metadata.durationSeconds * 0.1, 0.5), 10, Math.max(metadata.durationSeconds - 0.1, 0));
    await run(ffmpeg, ["-hide_banner", "-nostdin", "-y", "-ss", String(at), "-i", src, "-frames:v", "1", "-vf", "scale='min(640,iw)':-2", "-q:v", "4", thumbLocal], { timeoutMs: limits.thumbTimeoutMs });
    if (stopped) return { outcome: "skipped", detail: stopped };
    await upload(thumbUploadUrl, thumbLocal, "image/jpeg");

    // ---- 4. proxy -> its WRITE-only URL (pinned to derived/{claimId}/proxy-720p.mp4), or a reason code why there is none
    let proxy;
    const smallAlready = (metadata.height ?? 0) <= limits.proxyHeight && (metadata.bitRate ?? 0) / 1000 < limits.skipProxyBelowKbps;
    if (metadata.durationSeconds > limits.maxProxySeconds) proxy = { skipped: "too_long" };
    else if (smallAlready) proxy = { skipped: "small" };
    else {
      const proxyLocal = path.join(tmp, "proxy.mp4");
      await run(ffmpeg, proxyArgs(src, proxyLocal, limits), { timeoutMs: limits.proxyTimeoutMs, maxStdout: 10_000 });
      // the proxy must stay on the SAME timeline as the original (comments/markers are stored in seconds)
      const outProbe = extractMetadata(JSON.parse((await run(ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", proxyLocal], { timeoutMs: limits.probeTimeoutMs })).stdout));
      const tol = Math.max(limits.durationToleranceSeconds, metadata.durationSeconds * limits.durationToleranceRatio);
      if (!outProbe.hasVideo || outProbe.metadata.durationSeconds === null || Math.abs(outProbe.metadata.durationSeconds - metadata.durationSeconds) > tol) proxy = { skipped: "duration_mismatch" };
      else {
        if (stopped) return { outcome: "skipped", detail: stopped };
        await upload(proxyUploadUrl, proxyLocal, "video/mp4");
        proxy = { generated: true };
      }
    }

    // ---- 5. publish: the backend checks the claim is still current and the derivatives really exist, then marks the file ready
    const r = await api.complete(fileId, claimId, { metadata, proxy });
    const out = settle(r, "ready", proxy.generated ? "proxy generated" : proxy.skipped);
    log(`${out.outcome} ${fileId}: ${out.detail}`);
    return out;
  } catch (err) {
    log(`failed ${fileId}: ${scrub(err?.message)}`);
    try {
      return await fail(err?.code === "TIMEOUT" ? "timeout" : "error"); // the backend removes any partial outputs
    } catch {
      return { outcome: "failed", detail: "callback failed" };
    }
  } finally {
    clearInterval(beat);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
