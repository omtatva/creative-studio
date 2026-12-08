"use client";

import { useMemo } from "react";
import { useFiles } from "./useFiles";
import { useTasks } from "./useTasks";
import { useReviews } from "./useReviews";
import { isPendingRoundStatus } from "@/lib/reviewRounds";
import { useAssetOptions } from "./useAssetOptions";
import { useUnreadFileComments } from "./useNotifications";
import { bucketOf } from "./useVideoBuckets";
import type { ProjectFile } from "@/types/file.types";

export interface ProjectMetrics {
  fileCount: number;
  taskCount: number;
  pendingReviewCount: number;
  /** For the project card's picture: the newest video (else the newest image with a thumbnail). */
  cover: ProjectFile | null;
  videoCount: number;
  approvedCount: number;
  /** Unread "new comment" alerts about this project's files, for the signed-in person. */
  newCommentCount: number;
}

const EMPTY_METRICS: ProjectMetrics = { fileCount: 0, taskCount: 0, pendingReviewCount: 0, cover: null, videoCount: 0, approvedCount: 0, newCommentCount: 0 };

/**
 * Real, workspace-wide counts per project — for the Projects grid's
 * file/task/pending-review counts. Reuses the same realtime hooks
 * Files/Tasks/Reviews already use (one subscription each, regardless
 * of project count) rather than firing a query per card, then
 * aggregates client-side. No counter fields are added to the Project
 * doc — nothing here is fabricated, every number traces back to a
 * real Firestore doc already fetched elsewhere in the app.
 */
export function useProjectMetrics() {
  const { files, isLoading: filesLoading } = useFiles();
  const { allTasksForCounts, isLoading: tasksLoading } = useTasks();
  const { reviews, isLoading: reviewsLoading } = useReviews();
  const { options } = useAssetOptions();
  const unread = useUnreadFileComments();

  const metricsByProject = useMemo(() => {
    const map = new Map<string, ProjectMetrics>();

    files // newest first
      .filter((f) => f.isLatestVersion)
      .forEach((file) => {
        const existing = map.get(file.projectId) ?? { ...EMPTY_METRICS };
        existing.fileCount += 1;
        if (file.assetType === "video") existing.videoCount += 1;
        if (bucketOf(file, options.statuses) === "approved") existing.approvedCount += 1;
        if (file.assetType === "video" && existing.cover?.assetType !== "video") existing.cover = file;
        else if (!existing.cover && file.assetType === "image" && file.thumbnailUrl) existing.cover = file;
        map.set(file.projectId, existing);
      });

    // comments can be on any version of a file
    files.forEach((file) => {
      const fresh = unread.get(file.id) ?? 0;
      const existing = map.get(file.projectId);
      if (fresh && existing) existing.newCommentCount += fresh;
    });

    allTasksForCounts.forEach((task) => {
      const existing = map.get(task.projectId) ?? { ...EMPTY_METRICS };
      existing.taskCount += 1;
      map.set(task.projectId, existing);
    });

    reviews
      .filter((r) => isPendingRoundStatus(r.status))
      .forEach((review) => {
        const existing = map.get(review.projectId) ?? { ...EMPTY_METRICS };
        existing.pendingReviewCount += 1;
        map.set(review.projectId, existing);
      });

    return map;
  }, [files, allTasksForCounts, reviews, options, unread]);

  return {
    metricsByProject,
    isLoading: filesLoading || tasksLoading || reviewsLoading,
    getMetrics: (projectId: string): ProjectMetrics => metricsByProject.get(projectId) ?? EMPTY_METRICS,
  };
}
