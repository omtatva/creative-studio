import { NextRequest, NextResponse } from "next/server";
import { verifyRequestAuth, AuthVerificationError } from "@/lib/server/firebaseAdmin";
import { subtitleUserOf } from "@/lib/server/subtitleAccess";
import { PREVIEW_ID_RE, db, getPreview } from "@/lib/server/subtitleJobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET -> the preview (running / ready with three images / failed with a reason). Only owners and admins of the preview's workspace. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ previewId: string }> }) {
  let uid: string;
  try {
    uid = (await verifyRequestAuth(request)).uid;
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Authentication failed." }, { status: err instanceof AuthVerificationError ? err.status : 401 });
  }
  const { previewId } = await params;
  if (!PREVIEW_ID_RE.test(previewId)) return NextResponse.json({ error: "Not found." }, { status: 404 });
  const preview = await getPreview(db(), previewId);
  if (!preview || !(await subtitleUserOf(uid, preview.workspaceId)).ok) return NextResponse.json({ error: "Not found." }, { status: 404 });
  return NextResponse.json({ preview }, { headers: { "Cache-Control": "no-store" } });
}
