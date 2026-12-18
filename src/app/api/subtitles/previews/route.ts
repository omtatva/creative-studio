import { NextRequest, NextResponse } from "next/server";
import { verifyRequestAuth, AuthVerificationError } from "@/lib/server/firebaseAdmin";
import { enforceRateLimit, RateLimitExceededError } from "@/lib/server/rateLimit";
import { subtitleUserOf } from "@/lib/server/subtitleAccess";
import { createPreview, db, startPreviewWorker, validatePreviewInput } from "@/lib/server/subtitleJobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST { workspaceId, showName, sheetUrl, folderUrl, episodeFrom, episodeTo, finalDir, nameFormat, kbps, crop16x9 }
 *   or, for an upscale preview (GPU worker, adds a before | after image): { ..., upscale: true, upscaleDir, upscaleSrtDir, upscaleNameFormat }
 *   -> starts a style preview: the worker draws the three looks on one frame of the first episode in range that has a video. Nothing is written
 *      to Drive. Poll GET /api/subtitles/previews/{id} for the images.
 */
export async function POST(request: NextRequest) {
  let uid: string;
  try {
    uid = (await verifyRequestAuth(request)).uid;
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Authentication failed." }, { status: err instanceof AuthVerificationError ? err.status : 401 });
  }
  try {
    await enforceRateLimit(`subtitle-preview:${uid}`, 20, 3600);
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
  if (!(await subtitleUserOf(uid, workspaceId)).ok) return NextResponse.json({ error: "You don't have access to Subtitles. Ask your administrator." }, { status: 403 });
  const input = validatePreviewInput(body);
  if (!input.ok) return NextResponse.json({ error: input.error }, { status: 400 });
  const preview = await createPreview(db(), workspaceId, uid, input.value);
  const started = await startPreviewWorker(preview.id, input.value.upscale === true);
  return NextResponse.json({ preview: started.ok ? preview : { ...preview, status: "failed", error: started.error ?? null } });
}
