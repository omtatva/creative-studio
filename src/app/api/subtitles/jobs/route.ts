import { NextRequest, NextResponse } from "next/server";
import { verifyRequestAuth, AuthVerificationError } from "@/lib/server/firebaseAdmin";
import { enforceRateLimit, RateLimitExceededError } from "@/lib/server/rateLimit";
import { subtitleUserOf } from "@/lib/server/subtitleAccess";
import { createJob, db, listJobs, listShows, saveShow, startSubtitleWorker, subtitleWorkerConfigured, upscaleWorkerConfigured, validateJobInput } from "@/lib/server/subtitleJobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function authed(request: NextRequest): Promise<{ uid: string } | NextResponse> {
  try {
    return await verifyRequestAuth(request);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Authentication failed." }, { status: err instanceof AuthVerificationError ? err.status : 401 });
  }
}

/** GET ?workspaceId= -> this workspace's subtitle jobs (newest first) and its saved shows. */
export async function GET(request: NextRequest) {
  const a = await authed(request);
  if (a instanceof NextResponse) return a;
  const workspaceId = request.nextUrl.searchParams.get("workspaceId") ?? "";
  if (!workspaceId) return NextResponse.json({ error: "workspaceId is required." }, { status: 400 });
  if (!(await subtitleUserOf(a.uid, workspaceId)).ok) return NextResponse.json({ error: "You don't have access to Subtitles. Ask your administrator." }, { status: 403 });
  const [jobs, shows] = await Promise.all([listJobs(db(), workspaceId), listShows(db(), workspaceId)]);
  return NextResponse.json({ jobs, shows, workerConfigured: subtitleWorkerConfigured(), upscaleConfigured: upscaleWorkerConfigured() }, { headers: { "Cache-Control": "no-store" } });
}

/** POST { workspaceId, showName, sheetUrl, folderUrl, mode, style, episodeFrom/episodeTo | episodes, parallel, alsoSrt, redo,
 *        mode "show": finalDir, nameFormat, kbps, crop16x9, saveStyle;
 *        modes "upscale" / "upscale_show": upscaleDir, upscaleSrtDir, upscaleNameFormat, saveStyle } -> creates the job, saves the show's settings,
 *        and starts the worker (the GPU worker for the upscale modes). */
export async function POST(request: NextRequest) {
  const a = await authed(request);
  if (a instanceof NextResponse) return a;
  try {
    await enforceRateLimit(`subtitle-job:${a.uid}`, 10, 3600);
  } catch (err) {
    if (err instanceof RateLimitExceededError) return NextResponse.json({ error: err.message }, { status: 429 });
    throw err;
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId : "";
  if (!workspaceId) return NextResponse.json({ error: "workspaceId is required." }, { status: 400 });
  const who = await subtitleUserOf(a.uid, workspaceId);
  if (!who.ok) return NextResponse.json({ error: "You don't have access to Subtitles. Ask your administrator." }, { status: 403 });
  const input = validateJobInput(body);
  if (!input.ok) return NextResponse.json({ error: input.error }, { status: 400 });
  const job = await createJob(db(), workspaceId, { uid: a.uid, displayName: who.displayName, photoURL: who.photoURL, email: who.email }, input.value);
  await saveShow(db(), workspaceId, input.value, body.saveStyle === true).catch(() => undefined);   // remembering the show must not block the run
  const started = await startSubtitleWorker(job.id);
  return NextResponse.json({ job: { ...job, message: started.ok ? null : started.error ?? null }, started: started.ok });
}
