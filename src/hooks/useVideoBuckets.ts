"use client";

import { useMemo } from "react";
import { useFiles } from "@/hooks/useFiles";
import { useAssetOptions } from "@/hooks/useAssetOptions";
import { useUnreadFileComments } from "@/hooks/useNotifications";
import { assetKeyOf } from "@/lib/taskFlow";
import { groupAssetVersions, type AssetGroup } from "@/lib/utils/assetVersions";
import type { AssetStatusOption } from "@/types/settings.types";
import type { ProjectFile } from "@/types/file.types";

export type VideoBucket = "comments" | "changes" | "review" | "progress" | "approved";
export const VIDEO_BUCKETS: VideoBucket[] = ["comments", "changes", "review", "progress", "approved"];

/** Where a file stands: its workflow Status (the review screen's dropdown) first; if that was never set, the outcome of its review. */
export function bucketOf(file: ProjectFile, statuses: AssetStatusOption[]): Exclude<VideoBucket, "comments"> | null {
  switch (assetKeyOf(statuses, file.statusId)) {
    case "needs_changes": return "changes";
    case "needs_review":
    case "reviewing": return "review";
    case "in_progress": return "progress";
    case "approved": return "approved";
    default:
      if (file.reviewStatus === "changes_requested") return "changes";
      if (file.reviewStatus === "pending_review") return "review";
      if (file.reviewStatus === "approved") return "approved";
      return null;
  }
}

/** The dashboard's single view of "where does every video stand" — one subscription, shared by the banner, the status cards, the list and the chart. */
export function useVideoBuckets() {
  const { files, isLoading } = useFiles();
  const { options } = useAssetOptions();
  const unread = useUnreadFileComments();

  const data = useMemo(() => {
    const buckets: Record<VideoBucket, AssetGroup[]> = { comments: [], changes: [], review: [], progress: [], approved: [] };
    const newComments = new Map<string, number>();
    const groups = groupAssetVersions(files).filter((g) => g.latest.reviewStatus !== "archived");
    for (const group of groups) {
      const fresh = group.versions.reduce((n, v) => n + (unread.get(v.id) ?? 0), 0);
      if (fresh > 0) {
        buckets.comments.push(group);
        newComments.set(group.groupId, fresh);
      }
      const bucket = bucketOf(group.latest, options.statuses);
      if (bucket) buckets[bucket].push(group);
    }
    const needAttention = new Set([...buckets.comments, ...buckets.changes, ...buckets.review].map((g) => g.groupId)).size;
    return { buckets, newComments, groups, needAttention };
  }, [files, unread, options]);

  return { ...data, isLoading };
}
