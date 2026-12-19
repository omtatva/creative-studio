import "server-only";
import { adminDb, adminStorage } from "@/lib/server/firebaseAdmin";
import { getJob, setJobMessage, setPreviewError } from "@/lib/server/subtitleJobsCore";

export * from "@/lib/server/subtitleJobsCore";
export const db = () => adminDb();

/**
 * Starts the subtitle worker (a Cloud Run Job) for one job. The job name comes from SUBTITLE_WORKER_JOB; unset = no worker set up yet, and the job just
 * stays queued with a plain note. `parallel` is the most tasks (episodes processed at the same time), never more than the episodes asked for; each
 * task claims episodes until none are left. The GPU (upscale) job is different: one task per episode (MAX_EPISODES_PER_TASK=1), so every task stays well under an hour (long GPU tasks
 * can be pre-empted) and a task that is stopped is retried by Cloud Run; how many run at once is the GPU job's own parallelism (the GPU quota).
 * Never throws: the person's request already succeeded.
 */
export const subtitleWorkerConfigured = () => !!process.env.SUBTITLE_WORKER_JOB;
/** Upscale runs on a separate GPU job (Cloud Run GPUs are not in every region): UPSCALE_WORKER_JOB in UPSCALE_WORKER_REGION. */
export const upscaleWorkerConfigured = () => !!process.env.UPSCALE_WORKER_JOB;
const workerFor = (gpu: boolean) => (gpu
  ? { name: process.env.UPSCALE_WORKER_JOB, region: process.env.UPSCALE_WORKER_REGION || "asia-southeast1", label: "upscale worker" }
  : { name: process.env.SUBTITLE_WORKER_JOB, region: process.env.SUBTITLE_WORKER_REGION || "asia-south1", label: "subtitle worker" });

/** One execution of the worker job with these env overrides and task count. */
async function runWorker(env: { name: string; value: string }[], taskCount: number, gpu = false): Promise<{ ok: true } | { ok: false; status: number | null }> {
  const { name, region } = workerFor(gpu);
  if (!name) return { ok: false, status: null };
  try {
    const client = adminStorage().storage.authClient as unknown as { getAccessToken(): Promise<string | null | undefined>; getProjectId(): Promise<string> };
    const [token, project] = await Promise.all([client.getAccessToken(), client.getProjectId()]);
    const res = await fetch(`https://run.googleapis.com/v2/projects/${project}/locations/${encodeURIComponent(region)}/jobs/${encodeURIComponent(name)}:run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ overrides: { taskCount, containerOverrides: [{ env }] } }),
    });
    await res.arrayBuffer().catch(() => undefined);
    return res.ok ? { ok: true } : { ok: false, status: res.status };
  } catch {
    return { ok: false, status: null };
  }
}

/** Starts a one-task worker run that draws the three looks on a frame of the show's first episode in range. */
export async function startPreviewWorker(previewId: string, upscale = false): Promise<{ ok: boolean; error?: string }> {
  const w = workerFor(upscale);
  if (!w.name) {
    await setPreviewError(adminDb(), previewId, `The ${w.label} isn't set up on this server.`).catch(() => undefined);
    return { ok: false, error: `No ${w.label} is configured.` };
  }
  const r = await runWorker([{ name: "PREVIEW_ID", value: previewId }], 1, upscale);
  if (r.ok) return { ok: true };
  const error = `The worker couldn't be started${r.status ? ` (${r.status})` : ""}. Try again in a moment.`;
  await setPreviewError(adminDb(), previewId, error).catch(() => undefined);
  return { ok: false, error };
}

/** How many episodes the job asks for (a list, or a range); episodes without a video simply end their task at once. */
export const episodeCount = (job: { episodes: number[] | null; episodeFrom: number | null; episodeTo: number | null }) =>
  Math.max(1, job.episodes?.length ?? (job.episodeFrom !== null && job.episodeTo !== null ? job.episodeTo - job.episodeFrom + 1 : 1));

export async function startSubtitleWorker(jobId: string): Promise<{ ok: boolean; error?: string }> {
  const job = await getJob(adminDb(), jobId);
  if (!job) return { ok: false, error: "Unknown job." };
  const gpu = job.mode === "upscale" || job.mode === "upscale_show";
  const w = workerFor(gpu);
  if (!w.name) {
    await setJobMessage(adminDb(), jobId, `The ${w.label} isn't set up yet, so this job is waiting.`).catch(() => undefined);
    return { ok: false, error: `No ${w.label} is configured.` };
  }
  const r = gpu
    ? await runWorker([{ name: "JOB_ID", value: jobId }, { name: "MAX_EPISODES_PER_TASK", value: "1" }], episodeCount(job), true)
    // Never more machines than episodes: a task with nothing to do is still billed for at least a minute.
    : await runWorker([{ name: "JOB_ID", value: jobId }], Math.min(job.parallel, episodeCount(job)), false);
  if (r.ok) return { ok: true };
  const error = `The worker couldn't be started${r.status ? ` (${r.status})` : ""}. Try again in a moment.`;
  await setJobMessage(adminDb(), jobId, error).catch(() => undefined);
  return { ok: false, error };
}
