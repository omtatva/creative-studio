// Cloud Run Job entrypoint: processes ONE file (FILE_ID env) and exits. Scale-to-zero by construction — nothing runs between jobs.
// It holds no Firestore/Storage credentials: it talks only to the backend's internal API with a Google-signed ID token (callbacks.mjs).
import { processFile } from "./processor.mjs";
import { idTokenSource, makeApi, uploadToSignedUrl } from "./callbacks.mjs";

const fileId = process.env.FILE_ID;
if (!fileId || !/^[A-Za-z0-9_-]{8,64}$/.test(fileId)) {
  console.error("FILE_ID is missing or malformed.");
  process.exit(2);
}
const baseUrl = process.env.VIDEO_PROCESSOR_CALLBACK_URL; // e.g. https://otdfeedo.omtatvadigitals.com/api/internal/video-processing
const audience = process.env.VIDEO_PROCESSOR_AUDIENCE;    // must equal the backend's VIDEO_PROCESSOR_AUDIENCE
if (!baseUrl || !/^https?:\/\//.test(baseUrl) || !audience) {
  console.error("VIDEO_PROCESSOR_CALLBACK_URL and VIDEO_PROCESSOR_AUDIENCE must be set.");
  process.exit(2);
}

const api = makeApi({ baseUrl: baseUrl.replace(/\/$/, ""), getToken: idTokenSource(audience) });
let result;
try {
  result = await processFile({
    api,
    upload: uploadToSignedUrl,
    fileId,
    ffmpeg: process.env.FFMPEG_PATH || "ffmpeg",
    ffprobe: process.env.FFPROBE_PATH || "ffprobe",
    log: (m) => console.log(`[video-processor] ${m}`),
  });
} catch (err) {
  // claim itself could not be made (backend unreachable / refused): let Cloud Run retry
  console.error(`[video-processor] ${fileId}: could not start (${err instanceof Error ? err.message : "error"})`);
  process.exit(1);
}
console.log(`[video-processor] ${fileId}: ${result.outcome}${result.detail ? ` (${result.detail})` : ""}`);
// "failed" exits non-zero so Cloud Run retries the task (up to the job's maxRetries); ready / unsupported / skipped are final successes.
process.exit(result.outcome === "failed" ? 1 : 0);
