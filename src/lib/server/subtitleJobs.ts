import "server-only";
import { adminDb, adminStorage } from "@/lib/server/firebaseAdmin";
import { getJob, setJobMessage } from "@/lib/server/subtitleJobsCore";

export * from "@/lib/server/subtitleJobsCore";
export const db = () => adminDb();

/**
 * Starts the subtitle worker (a Cloud Run Job) for one job. The job name comes from SUBTITLE_WORKER_JOB; unset = no worker set up yet, and the job just
 * stays queued with a plain note. `parallel` becomes the number of tasks (episodes processed at the same time); each task claims episodes until none
 * are left. Never throws: the person's request already succeeded.
 */
export const subtitleWorkerConfigured = () => !!process.env.SUBTITLE_WORKER_JOB;

export async function startSubtitleWorker(jobId: string): Promise<{ ok: boolean; error?: string }> {
  const name = process.env.SUBTITLE_WORKER_JOB;
  if (!name) {
    await setJobMessage(adminDb(), jobId, "The subtitle worker isn't set up yet, so this job is waiting.").catch(() => undefined);
    return { ok: false, error: "No subtitle worker is configured." };
  }
  const job = await getJob(adminDb(), jobId);
  if (!job) return { ok: false, error: "Unknown job." };
  try {
    const client = adminStorage().storage.authClient as unknown as { getAccessToken(): Promise<string | null | undefined>; getProjectId(): Promise<string> };
    const [token, project] = await Promise.all([client.getAccessToken(), client.getProjectId()]);
    const region = process.env.SUBTITLE_WORKER_REGION || "asia-south1";
    const res = await fetch(`https://run.googleapis.com/v2/projects/${project}/locations/${region}/jobs/${encodeURIComponent(name)}:run`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ overrides: { taskCount: job.parallel, containerOverrides: [{ env: [{ name: "JOB_ID", value: jobId }] }] } }),
    });
    await res.arrayBuffer().catch(() => undefined);
    if (!res.ok) {
      await setJobMessage(adminDb(), jobId, `The worker couldn't be started (${res.status}). Try again in a moment.`).catch(() => undefined);
      return { ok: false, error: `The worker couldn't be started (${res.status}).` };
    }
    return { ok: true };
  } catch (err) {
    await setJobMessage(adminDb(), jobId, "The worker couldn't be started. Try again in a moment.").catch(() => undefined);
    return { ok: false, error: err instanceof Error ? err.message.slice(0, 120) : "The worker couldn't be started." };
  }
}
