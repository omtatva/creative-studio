import { NextRequest, NextResponse } from "next/server";
import { verifySubtitleWorkerCaller } from "@/lib/server/processorAuth";
import { driveAccessToken } from "@/lib/server/driveConnection";
import { subtitleUserOf } from "@/lib/server/subtitleAccess";
import {
  CLAIM_ID_RE, EPISODE_ID_RE, JOB_ID_RE, PREVIEW_ID_RE, claimEpisode, completeEpisode, db, failEpisode, finishPreview, heartbeat, jobError, previewConfig, reconcile,
  registerEpisodes, workerConfig, driveSubject,
} from "@/lib/server/subtitleJobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/internal/subtitle-jobs/{config|register|claim|heartbeat|complete|fail|job-error|preview-config|preview-done|user-token} — called ONLY by the
 * subtitle worker (Cloud Run Job).
 * Authenticated by a Google-signed ID token for the worker's own service account (see lib/server/processorAuth.ts); disabled (404) unless
 * SUBTITLE_WORKER_CALLER and SUBTITLE_WORKER_AUDIENCE are configured. The worker names a job and the episode/claim it was given; everything it
 * reports back is validated and length-limited in lib/server/subtitleJobsCore.ts, and no paths or URLs are ever taken from it.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ action: string }> }) {
  const caller = await verifySubtitleWorkerCaller(request);
  if (!caller.ok) return NextResponse.json({ error: caller.error }, { status: caller.status });
  const { action } = await params;
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid body." }, { status: 400 });
  }
  const no = { headers: { "Cache-Control": "no-store" } };

  // A short-lived read-only token for the Drive of the person who started this job or preview, if they connected it and may still use subtitles.
  if (action === "user-token") {
    const previewId = typeof body.previewId === "string" && PREVIEW_ID_RE.test(body.previewId) ? body.previewId : undefined;
    const jobId = typeof body.jobId === "string" && JOB_ID_RE.test(body.jobId) ? body.jobId : undefined;
    if (!previewId && !jobId) return NextResponse.json({ error: "Invalid jobId." }, { status: 400 });
    const who = await driveSubject(db(), previewId ? { previewId } : { jobId });
    const token = who && (await subtitleUserOf(who.uid, who.workspaceId)).ok ? await driveAccessToken(who.uid) : null;
    return NextResponse.json(token ?? { accessToken: null }, no);
  }

  if (action === "preview-config" || action === "preview-done") {
    const previewId = typeof body.previewId === "string" && PREVIEW_ID_RE.test(body.previewId) ? body.previewId : null;
    if (!previewId) return NextResponse.json({ error: "Invalid previewId." }, { status: 400 });
    if (action === "preview-config") {
      const cfg = await previewConfig(db(), previewId);
      return cfg ? NextResponse.json(cfg, no) : NextResponse.json({ error: "Unknown preview." }, { status: 404 });
    }
    const r = await finishPreview(db(), previewId, (body.result ?? {}) as Record<string, unknown>);
    return r.ok ? NextResponse.json(r, no) : NextResponse.json({ error: r.error }, { status: r.status });
  }

  const jobId = typeof body.jobId === "string" && JOB_ID_RE.test(body.jobId) ? body.jobId : null;
  if (!jobId) return NextResponse.json({ error: "Invalid jobId." }, { status: 400 });
  if (action === "job-error") {
    const r = await jobError(db(), jobId, body.message);
    return r.ok ? NextResponse.json(r, no) : NextResponse.json({ error: r.error }, { status: r.status });
  }

  if (action === "config") {
    const cfg = await workerConfig(db(), jobId);
    return cfg ? NextResponse.json(cfg, no) : NextResponse.json({ error: "Unknown job." }, { status: 404 });
  }
  if (action === "register") {
    const r = await registerEpisodes(db(), jobId, body.episodes);
    return r.ok ? NextResponse.json(r, no) : NextResponse.json({ error: r.error }, { status: r.status });
  }
  if (action === "claim") {
    await reconcile(db(), jobId).catch(() => undefined);
    const r = await claimEpisode(db(), jobId, typeof body.workerId === "string" ? body.workerId : "worker");
    return r.ok ? NextResponse.json(r, no) : NextResponse.json({ error: r.error }, { status: r.status });
  }
  const episodeId = typeof body.episodeId === "string" && EPISODE_ID_RE.test(body.episodeId) ? body.episodeId : null;
  const claimId = typeof body.claimId === "string" && CLAIM_ID_RE.test(body.claimId) ? body.claimId : null;
  if (!episodeId || !claimId) return NextResponse.json({ error: "Invalid episodeId or claimId." }, { status: 400 });
  const r =
    action === "heartbeat" ? await heartbeat(db(), jobId, episodeId, claimId)
    : action === "complete" ? await completeEpisode(db(), jobId, episodeId, claimId, (body.result ?? {}) as Record<string, unknown>)
    : action === "fail" ? await failEpisode(db(), jobId, episodeId, claimId, body.reason, body.permanent === true)
    : null;
  if (!r) return NextResponse.json({ error: "Unknown action." }, { status: 404 });
  return r.ok ? NextResponse.json(r, no) : NextResponse.json({ error: r.error }, { status: r.status });
}
