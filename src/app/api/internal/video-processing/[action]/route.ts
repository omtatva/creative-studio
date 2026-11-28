import { NextRequest, NextResponse } from "next/server";
import { verifyProcessorCaller } from "@/lib/server/processorAuth";
import { CLAIM_ID_RE, FILE_ID_RE, claimForProcessing, completeProcessing, failProcessing, heartbeat, reconcileStaleClaims } from "@/lib/server/videoProcessingJobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/internal/video-processing/{claim|heartbeat|complete|fail|reconcile} — called ONLY by the video-processor Cloud Run Job.
 * Authenticated by a Google-signed ID token for the job's own service account (see lib/server/processorAuth.ts); disabled (404) unless
 * VIDEO_PROCESSOR_CALLER and VIDEO_PROCESSOR_AUDIENCE are configured. The request names a file and echoes the server-issued claimId; every
 * path, status and message is derived server-side (lib/server/videoProcessingJobs.ts). Never returns or logs anything about other files.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ action: string }> }) {
  const caller = await verifyProcessorCaller(request);
  if (!caller.ok) return NextResponse.json({ error: caller.error }, { status: caller.status });

  const { action } = await params;
  if (action === "reconcile") {
    // housekeeping only: no ids are taken from the request
    const r = await reconcileStaleClaims();
    return NextResponse.json({ ok: true, ...r }, { headers: { "Cache-Control": "no-store" } });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid body." }, { status: 400 });
  }
  const fileId = typeof body.fileId === "string" && FILE_ID_RE.test(body.fileId) ? body.fileId : null;
  if (!fileId) return NextResponse.json({ error: "Invalid fileId." }, { status: 400 });

  if (action === "claim") {
    const r = await claimForProcessing(fileId);
    return NextResponse.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
  }
  const claimId = typeof body.claimId === "string" && CLAIM_ID_RE.test(body.claimId) ? body.claimId : null;
  if (!claimId) return NextResponse.json({ error: "Invalid claimId." }, { status: 400 });

  const r =
    action === "heartbeat" ? await heartbeat(fileId, claimId)
    : action === "complete" ? await completeProcessing(fileId, claimId, body)
    : action === "fail" ? await failProcessing(fileId, claimId, body.code)
    : { status: 404, body: { error: "Unknown action." } };
  return NextResponse.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
}
