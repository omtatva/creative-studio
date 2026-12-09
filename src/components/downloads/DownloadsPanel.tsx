"use client";

import { Download } from "lucide-react";
import { EmptyState } from "@/components/ui/EmptyState";
import { FileRow } from "@/components/files/FileRow";
import { useFiles } from "@/hooks/useFiles";
import { useAssetOptions } from "@/hooks/useAssetOptions";
import { bucketOf } from "@/hooks/useVideoBuckets";

/**
 * Approved deliverables: a file appears here once it is Approved — either by a review, or by setting its Status to "Approved" in the review screen
 * (the same rule the dashboard and project cards use, so all of them agree). A file later marked "Needs Changes" drops out again.
 */
export function DownloadsPanel() {
  const { files, isLoading } = useFiles();
  const { options } = useAssetOptions();
  const approved = files.filter((f) => f.reviewStatus !== "archived" && bucketOf(f, options.statuses) === "approved");

  if (!isLoading && approved.length === 0) {
    return <EmptyState icon={<Download className="h-8 w-8" />} title="No approved deliverables yet" description="A file shows up here once it is approved — by a review, or by setting its Status to Approved." />;
  }

  return (
    <div className="flex flex-col gap-2">
      {isLoading
        ? Array.from({ length: 3 }).map((_, i) => <div key={i} className="h-14 w-full animate-pulse rounded-theme bg-surface-muted" />)
        : approved.map((file) => <FileRow key={file.id} file={file} showProjectLink />)}
    </div>
  );
}
