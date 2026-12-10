import "server-only";
import { adminDb, adminStorage } from "@/lib/server/firebaseAdmin";
import { getJob, setJobMessage, setPreviewError } from "@/lib/server/subtitleJobsCore";

export * from "@/lib/server/subtitleJobsCore";
export const db = () => adminDb();

/**
 * Starts the subtitle worker (a Cloud Run Job) for one job. The job name comes from SUBTITLE_WORKER_JOB; unset = no worker set up yet, and the job just
 * stays queued with a plain note. `parallel` becomes the number of tasks (episodes processed at the same time); each task claims episodes until none
 * are left. Never throws: the person's request already succeeded.
 */
export const subtitleWorkerConfigured = () => !!process.env.SUBTITLE_WORKER_JOB;

/** One execution of the worker job with these env overrides and task count. */
async function runWorker(env: { name: string; value: string }[], taskCount: number): Promise<{ ok: true } | { ok: false; status: number | null }> {
  const name = process.env.SUBTITLE_WORKER_JOB!;
  try {
    const client = adminStorage().storage.authClient as unknown as { getAccessToken(): Promise<string | null | undefined>; getProjectId(): Promise<string> };
    const [token, project] = await Promise.all([client.getAccessToken(), client.getProjectId()]);
    const region = process.env.SUBTITLE_WORKER_REGION || "asia-south1";
    const res = await fetch(`https://run.googleapis.com/v2/projects/${project}/locations/${region}/jobs/${encodeURIComponent(name)}:run`, {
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
export async function startPreviewWorker(previewId: string): Promise<{ ok: boolean; error?: string }> {
  if (!process.env.SUBTITLE_WORKER_JOB) {
    await setPreviewError(adminDb(), previewId, "The subtitle worker isn't set up on this server.").catch(() => undefined);
    return { ok: false, error: "No subtitle worker is configured." };
  }
  const r = await runWorker([{ name: "PREVIEW_ID", value: previewId }], 1);
  if (r.ok) return { ok: true };
  const error = `The worker couldn't be started${r.status ? ` (${r.status})` : ""}. Try again in a moment.`;
  await setPreviewError(adminDb(), previewId, error).catch(() => undefined);
  return { ok: false, error };
}

export async function startSubtitleWorker(jobId: string): Promise<{ ok: boolean; error?: string }> {
  const name = process.env.SUBTITLE_WORKER_JOB;
  if (!name) {
    await setJobMessage(adminDb(), jobId, "The subtitle worker isn't set up yet, so this job is waiting.").catch(() => undefined);
    return { ok: false, error: "No subtitle worker is configured." };
  }
  const job = await getJob(adminDb(), jobId);
  if (!job) return { ok: false, error: "Unknown job." };
  const r = await runWorker([{ name: "JOB_ID", value: jobId }], job.parallel);
  if (r.ok) return { ok: true };
  const error = `The worker couldn't be started${r.status ? ` (${r.status})` : ""}. Try again in a moment.`;
  await setJobMessage(adminDb(), jobId, error).catch(() => undefined);
  return { ok: false, error };
}
