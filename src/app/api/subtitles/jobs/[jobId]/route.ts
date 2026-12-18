import { NextRequest, NextResponse } from "next/server";
import { verifyRequestAuth, AuthVerificationError } from "@/lib/server/firebaseAdmin";
import { EPISODE_ID_RE, JOB_ID_RE, cancelJob, db, getJob, getProof, listEpisodes, reconcile } from "@/lib/server/subtitleJobs";
import { subtitleUserOf } from "@/lib/server/subtitleAccess";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function load(request: NextRequest, params: Promise<{ jobId: string }>) {
  let uid: string;
  try {
    ({ uid } = await verifyRequestAuth(request));
  } catch (err) {
    return { error: NextResponse.json({ error: err instanceof Error ? err.message : "Authentication failed." }, { status: err instanceof AuthVerificationError ? err.status : 401 }) };
  }
  const { jobId } = await params;
  if (!JOB_ID_RE.test(jobId)) return { error: NextResponse.json({ error: "Invalid job." }, { status: 400 }) };
  const job = await getJob(db(), jobId);
  // the same answer for "no such job" and "not your workspace's job"
  const who = job ? await subtitleUserOf(uid, job.workspaceId) : null;
  if (!job || !who?.ok) return { error: NextResponse.json({ error: "Job not found." }, { status: 404 }) };
  return { job, uid, level: who.level };
}

/** GET -> the job and every episode's status. Also tidies up episodes whose worker went quiet.
 *  GET ?proof=ep_7 -> { image } the subtitle proof sheet of that episode (upscale + SRT). */
export async function GET(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  const r = await load(request, params);
  if ("error" in r) return r.error;
  const proofOf = request.nextUrl.searchParams.get("proof");
  if (proofOf !== null) {
    if (!EPISODE_ID_RE.test(proofOf)) return NextResponse.json({ error: "Invalid episode." }, { status: 400 });
    const image = await getProof(db(), r.job.id, proofOf);
    return image ? NextResponse.json({ image }, { headers: { "Cache-Control": "private, max-age=300" } }) : NextResponse.json({ error: "No proof sheet." }, { status: 404 });
  }
  await reconcile(db(), r.job.id).catch(() => undefined);
  const [job, episodes] = await Promise.all([getJob(db(), r.job.id), listEpisodes(db(), r.job.id)]);
  return NextResponse.json({ job, episodes }, { headers: { "Cache-Control": "no-store" } });
}

/** POST { action: "cancel" } */
export async function POST(request: NextRequest, { params }: { params: Promise<{ jobId: string }> }) {
  const r = await load(request, params);
  if ("error" in r) return r.error;
  const body = (await request.json().catch(() => ({}))) as { action?: string };
  if (body.action !== "cancel") return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  if (r.level !== "manager" && r.job.createdBy.uid !== r.uid) return NextResponse.json({ error: "You can cancel only your own jobs." }, { status: 403 });
  return NextResponse.json({ job: await cancelJob(db(), r.job.id) });
}
