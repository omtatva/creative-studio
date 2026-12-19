import { NextRequest, NextResponse } from "next/server";
import { verifyRequestAuth, AuthVerificationError } from "@/lib/server/firebaseAdmin";
import { enforceRateLimit, RateLimitExceededError } from "@/lib/server/rateLimit";
import { subtitleUserOf } from "@/lib/server/subtitleAccess";
import { db } from "@/lib/server/subtitleJobs";
import { episodesCol, jobsCol } from "@/lib/server/subtitleJobsCore";
import { buildSubtitleReport, type ReportJob } from "@/lib/utils/subtitleReport";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET ?workspaceId= -> the episode list of all this workspace's jobs, show by show. Reads only. */
export async function GET(request: NextRequest) {
  let uid: string;
  try {
    uid = (await verifyRequestAuth(request)).uid;
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Authentication failed." }, { status: err instanceof AuthVerificationError ? err.status : 401 });
  }
  const workspaceId = request.nextUrl.searchParams.get("workspaceId") ?? "";
  if (!workspaceId) return NextResponse.json({ error: "workspaceId is required." }, { status: 400 });
  if (!(await subtitleUserOf(uid, workspaceId)).ok) return NextResponse.json({ error: "You don't have access to Subtitles. Ask your administrator." }, { status: 403 });
  try {
    await enforceRateLimit(`subtitle-report:${uid}`, 120, 3600);   // it reads every episode of every job
  } catch (err) {
    if (err instanceof RateLimitExceededError) return NextResponse.json({ error: err.message }, { status: 429 });
    throw err;
  }
  const jobs = await jobsCol(db()).where("workspaceId", "==", workspaceId).get();
  const all = await Promise.all(jobs.docs.map(async (d) => {
    const job = d.data() as Omit<ReportJob, "episodes">;
    const episodes = await episodesCol(db(), d.id).select("episode", "status", "reasons", "seconds", "updatedAt").get();
    return { showName: job.showName, status: job.status, createdAt: job.createdAt, episodes: episodes.docs.map((e) => e.data() as ReportJob["episodes"][number]) };
  }));
  return NextResponse.json(buildSubtitleReport(all), { headers: { "Cache-Control": "no-store" } });
}
