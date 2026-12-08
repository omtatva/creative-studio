"use client";

import Link from "next/link";
import { FolderPlus, Play, Upload } from "lucide-react";
import { useAuthContext } from "@/contexts/AuthContext";
import { useProjects } from "@/hooks/useProjects";
import { useFeatureAccess } from "@/hooks/useFeatureAccess";
import { projectRoute, ROUTES } from "@/lib/constants/routes";
import { cn } from "@/lib/utils/cn";
import { VideoFrame } from "@/components/creative/VideoFrame";
import type { AssetGroup } from "@/lib/utils/assetVersions";

/** Placeholder pictures for the stacked frames when there are no video pictures yet. */
const FALLBACK = ["linear-gradient(135deg,#0f3b57,#38a3c9)", "linear-gradient(135deg,#7c4a2d,#d9a066)", "linear-gradient(135deg,#1e293b,#475569)"];
const FRAME_PLACE = ["left-1.5 top-9 [animation-delay:0s]", "left-10 top-[18px] [animation-delay:-1.3s]", "left-[72px] top-0 [animation-delay:-2.6s]"];

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}

/** The top banner: what needs you today, the two things you do most, and a 3D stack of your latest video pictures. */
export function DashboardHero({ needAttention, isLoading, groups, showActions }: { needAttention: number; isLoading: boolean; groups: AssetGroup[]; showActions: boolean }) {
  const { profile } = useAuthContext();
  const { allProjectsForCounts } = useProjects();
  const { can } = useFeatureAccess();
  const firstName = profile?.displayName?.split(" ")[0] ?? "there";
  const recentProject = [...allProjectsForCounts].filter((p) => !p.isArchived).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))[0];
  // The three newest videos (or pictures) — a video without a stored thumbnail shows its first frame.
  const shown = groups.map((g) => g.latest).filter((f) => f.thumbnailUrl || f.assetType === "video").slice(0, 3);

  return (
    <div className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-primary via-primary/90 to-primary/60 p-6 text-white shadow-[0_8px_0_rgb(var(--color-primary)/0.45),0_22px_30px_-16px_rgb(var(--color-primary)/0.7)]">
      <div className="relative z-10 max-w-md">
        <p className="text-sm text-white/80">{greeting()}, {firstName}</p>
        <h1 className="mt-1 text-2xl font-semibold leading-snug">
          {isLoading ? "Checking your videos…" : needAttention > 0 ? `${needAttention} video${needAttention === 1 ? " needs" : "s need"} your attention today` : "You're all caught up"}
        </h1>
        {showActions && (
          <div className="mt-4 flex flex-wrap gap-3">
            {recentProject && can("files.upload") && (
              <Link href={projectRoute(recentProject.id)} title={`Upload to "${recentProject.name}"`} className="flex items-center gap-2 rounded-theme bg-white px-4 py-2 text-sm font-semibold text-primary shadow-[0_4px_0_rgba(255,255,255,0.45)] transition-transform hover:-translate-y-0.5">
                <Upload className="h-4 w-4" /> Upload video
              </Link>
            )}
            {can("projects.create") && (
              <Link href={`${ROUTES.projects}?new=1`} className="flex items-center gap-2 rounded-theme border border-white/55 px-4 py-2 text-sm font-medium transition-colors hover:bg-white/10">
                <FolderPlus className="h-4 w-4" /> New project
              </Link>
            )}
          </div>
        )}
      </div>

      <div aria-hidden className="pointer-events-none absolute right-8 top-1/2 hidden h-[120px] w-[210px] -translate-y-1/2 [perspective:600px] md:block">
        <div className="relative h-full w-full [transform-style:preserve-3d] [transform:rotateY(-26deg)_rotateX(10deg)]">
          {[2, 1, 0].map((i) => (
            <div
              key={i}
              className={cn("absolute flex h-[70px] w-[122px] items-center justify-center rounded-lg border-2 border-white/75 bg-cover bg-center shadow-[-10px_14px_20px_-8px_rgba(8,30,70,0.55)] motion-safe:animate-[feedo-bob_4s_ease-in-out_infinite]", FRAME_PLACE[i])}
              style={{ backgroundImage: shown[i]?.thumbnailUrl ? `url("${shown[i]!.thumbnailUrl}")` : FALLBACK[i] }}
            >
              {shown[i] && !shown[i]!.thumbnailUrl && (
                <span className="absolute inset-0 overflow-hidden rounded-md">
                  <VideoFrame file={shown[i]!} />
                </span>
              )}
              {i === 0 && (
                <span className="relative flex h-7 w-7 items-center justify-center rounded-full bg-white/90 text-primary">
                  <Play className="h-3.5 w-3.5" fill="currentColor" />
                </span>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
