"use client";

import Link from "next/link";
import { Card, CardHeader, CardTitle } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { NewCommentMark } from "@/components/creative/AssetWorkflowChip";
import { BUCKET_META } from "./StatusTiles";
import { VideoThumb } from "./VideoThumb";
import { useProjects } from "@/hooks/useProjects";
import { fileReviewRoute, ROUTES } from "@/lib/constants/routes";
import { timeAgo } from "@/lib/utils/date";
import type { VideoBucket } from "@/hooks/useVideoBuckets";
import type { AssetGroup } from "@/lib/utils/assetVersions";

const SHOWN = 6;

/** The videos in the chosen status; one tap opens a video where comments and approval live. */
export function VideoAttention({ bucket, list, newComments, isLoading }: { bucket: VideoBucket; list: AssetGroup[]; newComments: Map<string, number>; isLoading: boolean }) {
  const { allProjectsForCounts } = useProjects();
  const projectName = (id: string) => allProjectsForCounts.find((p) => p.id === id)?.name ?? "";

  return (
    <Card>
      <CardHeader>
        <CardTitle>What needs attention · {BUCKET_META[bucket].label}</CardTitle>
        {list.length > SHOWN && (
          <Link href={bucket === "review" ? ROUTES.reviews : ROUTES.files} className="text-xs font-medium text-primary hover:underline">
            View all {list.length}
          </Link>
        )}
      </CardHeader>

      {isLoading ? (
        <div className="space-y-2">
          {Array.from({ length: 3 }).map((_, i) => <div key={i} className="h-12 w-full animate-pulse rounded-theme bg-surface-muted" />)}
        </div>
      ) : list.length === 0 ? (
        <EmptyState title="All clear" description={BUCKET_META[bucket].empty} />
      ) : (
        <div className="flex flex-col gap-1">
          {list.slice(0, SHOWN).map((group) => {
            const f = group.latest;
            return (
              <Link key={group.groupId} href={fileReviewRoute(f.projectId, f.stageId ?? "none", f.id)} className="flex items-center gap-3 rounded-theme p-2 transition-transform hover:bg-surface-muted motion-safe:hover:translate-x-1">
                <VideoThumb file={f} className="h-14 w-24 shadow-[3px_4px_0_rgb(var(--color-border))]" />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-foreground">{f.fileName}</span>
                  <span className="block truncate text-xs text-foreground-muted">{projectName(f.projectId)}{projectName(f.projectId) ? " · " : ""}{timeAgo(f.createdAt)}</span>
                </span>
                <NewCommentMark count={newComments.get(group.groupId) ?? 0} className="shrink-0" />
              </Link>
            );
          })}
        </div>
      )}
    </Card>
  );
}
